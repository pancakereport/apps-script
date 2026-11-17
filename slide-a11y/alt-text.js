/**
 * Generates alt text for images and charts using Gemini (multimodal).
 *
 * Requires shared.js in the same Apps Script project. Optionally uses the Advanced Slides
 * service (Services > Google Slides API) to send Gemini a render of the whole slide for
 * layout context; without it, Gemini only sees each image plus the slide's text.
 *
 * Two ways to use it:
 *   - Bound to a single deck (with unique-titles.js): the "Slide Tools" menu writes alt text
 *     straight into the open deck.
 *   - Bound to a review spreadsheet (with alt-text-review.js): suggestions for many decks go
 *     into a sheet for human review before being applied.
 *
 * Covered element types:
 *   - IMAGE: uploaded images, screenshots, unlinked/pasted charts
 *   - SHEETS_CHART: charts linked to a Google Sheet (the default from Insert > Chart)
 *
 * Intentionally NOT covered:
 *   - VIDEO: skipped for now. Gemini can't see a YouTube/Drive video from Apps Script without
 *     extra work (downloading or using the video thumbnail), so video alt text is left to
 *     the author.
 *   - SHAPE / LINE (arrows, connectors, callouts, boxes): these usually only mean something
 *     relative to the content around them (e.g. "arrow from step 1 to step 2"), so alt text
 *     on each shape alone isn't useful. Undecided how to handle; options include describing
 *     the whole diagram on its group, or relying on reading order + slide text instead.
 *     (The slide thumbnail does let Gemini use shapes as context for image/chart alt text.)
 */

/** Menu entry: only fills in images that have no alt text yet. */
function generateAltTextWithGemini() {
  runAltTextGeneration(false);
}

/** Menu entry: replaces alt text on every image, after confirmation. */
function regenerateAllAltTextWithGemini() {
  const ui = SlidesApp.getUi();
  const confirm = ui.alert(
    'Overwrite Alt Text?',
    'This will replace the existing alt text on EVERY image in the presentation. Continue?',
    ui.ButtonSet.YES_NO
  );
  if (confirm !== ui.Button.YES) return;
  runAltTextGeneration(true);
}

/**
 * Single-deck mode: walks every slide of the open deck and writes Gemini's alt text
 * directly to each image/chart.
 */
function runAltTextGeneration(overwriteExisting) {
  const ui = SlidesApp.getUi();
  const apiKey = getGeminiApiKey(ui);
  if (!apiKey) return;

  const startTime = Date.now();
  const presentation = SlidesApp.getActivePresentation();
  const slides = presentation.getSlides();

  let described = 0;
  let decorative = 0;
  let skipped = 0;
  let timedOut = false;
  const errors = [];

  for (let s = 0; s < slides.length; s++) {
    if (Date.now() - startTime > EXECUTION_TIME_BUDGET_MS) {
      timedOut = true;
      break;
    }

    const slide = slides[s];
    const elements = getAllPageElements(slide);
    const collected = collectAltTextTargets(elements, overwriteExisting);
    skipped += collected.skipped.length;
    if (collected.targets.length === 0) continue;

    try {
      const thumbnail = getSlideThumbnailPart(presentation.getId(), slide);
      const results = generateAltTextForSlide(slide, elements, collected.targets, apiKey, thumbnail);
      results.forEach((result, i) => {
        const el = collected.targets[i].element;
        if (result.decorative) {
          // Slides has no "decorative" flag; empty alt text is the closest equivalent.
          el.setDescription('');
          decorative++;
        } else {
          el.setDescription(result.altText);
          described++;
        }
      });
    } catch (err) {
      errors.push(`Slide ${s + 1}: ${err.message}`);
      Logger.log(`Alt text failed on slide ${s + 1}: ${err.message}`);
    }
  }

  const lines = [`Added alt text to ${described} image(s)/chart(s).`];
  if (decorative) lines.push(`${decorative} image(s) judged decorative and left with empty alt text.`);
  if (skipped) lines.push(`${skipped} image(s)/chart(s) skipped (too large, unreadable, or linked to a spreadsheet you can't access). Add alt text manually.`);
  if (timedOut) lines.push(`\nStopped early to avoid the Apps Script time limit. Run "Generate Missing Alt Text" again to continue.`);
  if (errors.length) lines.push(`\nErrors:\n${errors.slice(0, 5).join('\n')}${errors.length > 5 ? `\n...and ${errors.length - 5} more (see Executions log)` : ''}`);
  if (!described && !decorative && !skipped && !errors.length && !timedOut) {
    lines[0] = overwriteExisting ? 'No images or charts were found.' : 'All images and charts already have alt text.';
  }

  ui.alert('Alt Text', lines.join('\n'), ui.ButtonSet.OK);
}

/**
 * Finds the images/charts on a slide that need alt text and encodes them for Gemini.
 * Returns { targets: [{ element, kind, part, existing }], skipped: [{ element, kind, existing }] }
 * where `skipped` are elements that couldn't be sent to Gemini (too large / unreadable).
 * `skipFn(element)` optionally excludes elements (e.g. ones already in the review sheet).
 */
function collectAltTextTargets(elements, includeExisting, skipFn) {
  const targets = [];
  const skipped = [];

  elements.forEach((el) => {
    const type = el.getPageElementType();
    let kind;
    if (type === SlidesApp.PageElementType.IMAGE) kind = 'image';
    else if (type === SlidesApp.PageElementType.SHEETS_CHART) kind = 'chart';
    else return; // see header comment for why videos and shapes are skipped

    const existing = (el.getDescription() || '').trim();
    if (!includeExisting && existing) return;
    if (skipFn && skipFn(el)) return;

    const part = kind === 'chart'
      ? sheetsChartToInlinePart(el.asSheetsChart())
      : imageToInlinePart(el.asImage());
    if (part) {
      targets.push({ element: el, kind: kind, part: part, existing: existing });
    } else {
      skipped.push({ element: el, kind: kind, existing: existing });
    }
  });

  return { targets: targets, skipped: skipped };
}

/**
 * Asks Gemini for alt text for each target image on one slide.
 * `thumbnailPart` (optional) is a render of the whole slide, used only as context.
 * Returns an array (same order as targets) of { altText: string, decorative: boolean }.
 */
function generateAltTextForSlide(slide, elements, targets, apiKey, thumbnailPart) {
  const titleShape = getTitleShape(slide);
  const slideTitle = titleShape ? titleShape.getText().asString().trim() : '';
  const slideText = getSlideText(slide, elements);

  const promptText = `You are an accessibility specialist writing alt text for images in a presentation, following WCAG guidance.

For each of the ${targets.length} numbered image(s) below, write alt text that conveys the image's PURPOSE in the context of the slide:
- Be concise: usually one sentence, at most ~150 characters. For charts, diagrams, or images containing important text, you may go up to ~300 characters to convey the key data, relationships, or text.
- Do not start with "Image of", "Picture of", or "Graphic of".
- Do not repeat information already stated in the slide text unless needed for the image to make sense.
- If the image contains meaningful text, include that text.
- For images labeled CHART: state the chart type and subject, then the key takeaway (trend, comparison, or notable values) rather than describing colors or layout. Mention the most important numbers.
- If the image is purely decorative (e.g. a background, border, divider, stock flourish, or logo repeated on every slide) and adds no information, mark it decorative.
${thumbnailPart ? `- A render of the WHOLE SLIDE is provided first, for context only. Use it to understand how each image relates to the rest of the slide (arrows, callouts, labels, what it sits next to). Do NOT write alt text for the whole-slide render itself.\n` : ''}
Return ONLY a valid JSON object with exactly ${targets.length} entries, in the same order as the numbered images:
{
  "images": [
    { "decorative": false, "altText": "Bar chart showing enrollment rising from 200 in 2020 to 450 in 2024" },
    { "decorative": true, "altText": "" }
  ]
}`;

  const contentsParts = [{ text: promptText }];

  contentsParts.push({
    text: `\n=== SLIDE CONTEXT ===\nTitle: ${slideTitle || '(none)'}\n${slideText ? `Slide Text:\n${slideText}` : '(No other text on slide)'}`
  });

  if (thumbnailPart) {
    contentsParts.push({ text: `\n=== WHOLE SLIDE (context only, no alt text needed) ===` });
    contentsParts.push(thumbnailPart);
  }

  targets.forEach((target, idx) => {
    const label = target.kind === 'chart' ? ' (CHART)' : '';
    contentsParts.push({ text: `\n=== IMAGE ${idx + 1}${label} ===` });
    contentsParts.push(target.part);
  });

  const parsed = callGeminiJson(contentsParts, apiKey);

  if (!Array.isArray(parsed.images) || parsed.images.length !== targets.length) {
    throw new Error(`Gemini returned an invalid image count. Expected ${targets.length}, got: ${JSON.stringify(parsed)}`);
  }

  return parsed.images.map((img) => {
    const altText = String(img.altText || '').trim();
    // Treat an empty description as decorative rather than writing nothing silently.
    return { decorative: Boolean(img.decorative) || !altText, altText: altText };
  });
}
