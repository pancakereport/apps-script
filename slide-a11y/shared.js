/**
 * Shared helpers for the slide-a11y scripts. Every Apps Script project that uses
 * unique-titles.js, alt-text.js, or alt-text-review.js needs this file too.
 */

/**
 * Safely flattens all page elements on a slide, recursively unwrapping grouped elements.
 */
function getAllPageElements(container) {
  let elements = [];
  const children = container.getPageElements ? container.getPageElements() : container.getChildren();

  children.forEach((el) => {
    if (el.getPageElementType() === SlidesApp.PageElementType.GROUP) {
      elements = elements.concat(getAllPageElements(el.asGroup()));
    } else {
      elements.push(el);
    }
  });

  return elements;
}

/**
 * Safely locates the primary title shape of a slide without type exceptions.
 */
function getTitleShape(slide) {
  const elements = getAllPageElements(slide);
  for (const el of elements) {
    if (el.getPageElementType() === SlidesApp.PageElementType.SHAPE) {
      const shape = el.asShape();
      const type = shape.getPlaceholderType();
      if (type === SlidesApp.PlaceholderType.TITLE || type === SlidesApp.PlaceholderType.CENTERED_TITLE) {
        return shape;
      }
    }
  }
  return null;
}

/**
 * Collects all text on a slide (shapes, tables, speaker notes) as one string.
 * Returns an empty string if the slide has no text.
 */
function getSlideText(slide, elements) {
  elements = elements || getAllPageElements(slide);
  const textParts = [];

  elements.forEach((el) => {
    const type = el.getPageElementType();

    if (type === SlidesApp.PageElementType.SHAPE) {
      const shape = el.asShape();
      if (shape.getText()) {
        const txt = shape.getText().asString().trim();
        if (txt) textParts.push(txt);
      }
    } else if (type === SlidesApp.PageElementType.TABLE) {
      const table = el.asTable();
      for (let r = 0; r < table.getNumRows(); r++) {
        for (let c = 0; c < table.getNumColumns(); c++) {
          const txt = table.getCell(r, c).getText().asString().trim();
          if (txt) textParts.push(txt);
        }
      }
    }
  });

  try {
    const notes = slide.getNotesPage().getSpeakerNotes().getText().asString().trim();
    if (notes) textParts.push(`[Speaker Notes: ${notes}]`);
  } catch (e) {}

  return textParts.join('\n');
}

/**
 * Encodes a Slides Image as a Gemini inline_data part.
 * Returns null if the image can't be read or exceeds the size cap.
 */
function imageToInlinePart(image) {
  try {
    return blobToInlinePart(image.getBlob(), image.getObjectId());
  } catch (e) {
    Logger.log(`Failed to process slide image: ${e.message}`);
    return null;
  }
}

/**
 * Encodes an image Blob as a Gemini inline_data part.
 * Returns null if it exceeds the size cap. `label` is only used for logging.
 */
function blobToInlinePart(blob, label) {
  let mimeType = blob.getContentType();

  if (!mimeType || !mimeType.startsWith('image/')) {
    mimeType = 'image/png';
  }

  const base64Data = Utilities.base64Encode(blob.getBytes());

  // Cap per-image base64 size (~2.5MB) to keep payload within UrlFetch limits
  if (base64Data.length >= 2.5 * 1024 * 1024) {
    Logger.log(`Skipping ${label}: too large to send to Gemini`);
    return null;
  }

  return {
    inline_data: {
      mime_type: mimeType,
      data: base64Data
    }
  };
}

/**
 * Returns the Gemini API key from Script Properties, or prompts the user for one.
 * Returns null if the user cancels or enters nothing.
 */
function getGeminiApiKey(ui) {
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (apiKey) return apiKey;

  const response = ui.prompt(
    'Gemini API Key Required',
    'Please enter your Gemini / GCP API Key (or save it in Project Settings > Script Properties as GEMINI_API_KEY):',
    ui.ButtonSet.OK_CANCEL
  );
  if (response.getSelectedButton() !== ui.Button.OK) return null;

  const entered = response.getResponseText().trim();
  if (!entered) {
    ui.alert('Error', 'API Key is required to run this function.', ui.ButtonSet.OK);
    return null;
  }
  return entered;
}

const GEMINI_MODEL = 'gemini-3.8-flash';

// Batch jobs stop starting new slides/decks once this much time has passed, so the run finishes cleanly before
// Apps Script's execution limit. Set for a 30-minute limit, leaving ~3 minutes of margin
// because one slide can take up to a minute when Gemini/thumbnail retries kick in.
// If your account has the standard 6-minute limit, change 27 to 5.
// Re-running picks up where it left off.
const EXECUTION_TIME_BUDGET_MS = 27 * 60 * 1000;

/**
 * Sends a multimodal parts array to Gemini and returns the parsed JSON response body
 * (the model is asked for application/json output).
 */
function callGeminiJson(contentsParts, apiKey) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`;

  const payload = {
    contents: [{ parts: contentsParts }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json"
    }
  };

  const options = {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };

  // Retry rate limits (429) and transient server errors (500/503) with backoff,
  // which matters when processing many decks in one run.
  let response, responseCode, responseText;
  for (let attempt = 0; attempt < 4; attempt++) {
    response = UrlFetchApp.fetch(endpoint, options);
    responseCode = response.getResponseCode();
    responseText = response.getContentText();
    if (![429, 500, 503].includes(responseCode)) break;
    Utilities.sleep(2000 * Math.pow(2, attempt)); // 2s, 4s, 8s, 16s
  }

  if (responseCode !== 200) {
    throw new Error(`HTTP ${responseCode}: ${responseText}`);
  }

  const json = JSON.parse(responseText);

  if (json.error) {
    throw new Error(`Gemini API Error: ${json.error.message || JSON.stringify(json.error)}`);
  }

  if (json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts[0].text) {
    return JSON.parse(json.candidates[0].content.parts[0].text);
  }

  throw new Error(`Unexpected Gemini response format: ${responseText}`);
}

/**
 * Gets a linked Sheets chart's rendered image as a Gemini inline_data part.
 * First tries the image Slides already has embedded; if that fails, exports the chart
 * from its source spreadsheet (requires the user to have access to that spreadsheet).
 * Returns null if neither works.
 */
function sheetsChartToInlinePart(sheetsChart) {
  const label = `chart ${sheetsChart.getObjectId()}`;

  try {
    const embedded = sheetsChart.asImage();
    if (embedded) return blobToInlinePart(embedded.getBlob(), label);
  } catch (e) {
    Logger.log(`Could not read embedded image for ${label}: ${e.message}`);
  }

  try {
    const chartId = sheetsChart.getChartId();
    const spreadsheet = SpreadsheetApp.openById(sheetsChart.getSpreadsheetId());
    for (const sheet of spreadsheet.getSheets()) {
      const match = sheet.getCharts().find((c) => c.getChartId() === chartId);
      if (match) return blobToInlinePart(match.getAs('image/png'), label);
    }
    Logger.log(`Chart ${chartId} not found in source spreadsheet for ${label}`);
  } catch (e) {
    Logger.log(`Could not export ${label} from its spreadsheet: ${e.message}`);
  }

  return null;
}

/**
 * Renders a whole slide as an image (via the Advanced Slides service) so Gemini can see
 * layout context: arrows, callouts, what an image sits next to, etc.
 * Requires Services > Google Slides API to be added to the Apps Script project.
 * Returns null (and logs why) if the service isn't enabled or the request fails, so
 * callers can carry on without context.
 */
function getSlideThumbnailPart(presentationId, slide) {
  if (typeof Slides === 'undefined') {
    Logger.log('Advanced Slides service not enabled; continuing without slide thumbnails.');
    return null;
  }

  const pageId = slide.getObjectId();
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const thumb = Slides.Presentations.Pages.getThumbnail(presentationId, pageId, {
        'thumbnailProperties.thumbnailSize': 'LARGE'
      });
      const blob = UrlFetchApp.fetch(thumb.contentUrl).getBlob();
      return blobToInlinePart(blob, `thumbnail of slide ${pageId}`);
    } catch (e) {
      // Thumbnails have a lower per-minute quota than other reads; back off and retry.
      const rateLimited = /429|quota|rate/i.test(e.message);
      if (!rateLimited || attempt === 3) {
        Logger.log(`Could not get thumbnail for slide ${pageId}: ${e.message}`);
        return null;
      }
      Utilities.sleep(5000 * Math.pow(2, attempt)); // 5s, 10s, 20s
    }
  }
  return null;
}

// ---------- slide titles ----------

/**
 * Extracts slide text AND encodes embedded images as base64 parts with correct REST fields.
 */
function extractSlideParts(slide) {
  const parts = [];
  const elements = getAllPageElements(slide);

  // 1. Gather text content (shapes, tables, notes)
  const slideText = getSlideText(slide, elements);
  if (slideText) {
    parts.push({ text: `Slide Text:\n${slideText}` });
  }

  // 2. Gather slide images with correct REST field names (inline_data and mime_type)
  let imgIdx = 1;
  elements.forEach((el) => {
    if (el.getPageElementType() === SlidesApp.PageElementType.IMAGE) {
      const imagePart = imageToInlinePart(el.asImage());
      if (imagePart) {
        parts.push({ text: `[Slide Image ${imgIdx}:]` });
        parts.push(imagePart);
        imgIdx++;
      }
    }
  });

  return parts;
}

/**
 * Asks Gemini for distinct titles for a group of slides sharing one title.
 */
function generateUniqueTitlesWithGemini(originalTitle, group, apiKey) {
  const promptText = `You are a professional presentation editor.
The following ${group.length} slides currently share the exact same title: "${originalTitle}".

Analyze the provided slide images, diagrams, charts, and text content for each slide. 
Identify what visual content, subtopic, or focus sets each slide apart.
Generate ${group.length} unique, concise, descriptive titles (6-9 words max) that differentiate each slide based on its visual or text focus.

Return ONLY a valid JSON object formatted as:
{
  "titles": ["Title for Slide 1", "Title for Slide 2"]
}`;

  const contentsParts = [{ text: promptText }];

  group.forEach((item, idx) => {
    contentsParts.push({ text: `\n=== SLIDE ${idx + 1} ===` });
    const slideParts = extractSlideParts(item.slide);
    if (slideParts.length === 0) {
      contentsParts.push({ text: `(No text or images found on this slide)` });
    } else {
      contentsParts.push(...slideParts);
    }
  });

  const parsed = callGeminiJson(contentsParts, apiKey);
  if (Array.isArray(parsed.titles) && parsed.titles.length === group.length) {
    return parsed.titles;
  }
  throw new Error(`Gemini returned an invalid title count. Expected ${group.length}, got: ${JSON.stringify(parsed)}`);
}

/**
 * Removes a " - Part N" suffix (added by the numbering fix) so re-runs group slides correctly.
 */
function cleanSlideTitle(rawTitle) {
  return rawTitle.trim().replace(/\s*-\s*Part\s*\d+$/i, '');
}

/**
 * Groups a deck's slides by (cleaned) title and returns only titles used on 2+ slides,
 * in deck order: [{ title, items: [{ slide, slideIndex, currentTitle }] }].
 * Slides with no title placeholder or an empty title are ignored.
 */
function findDuplicateTitleGroups(slides) {
  const groups = {};
  const order = [];

  slides.forEach((slide, slideIndex) => {
    const titleShape = getTitleShape(slide);
    if (!titleShape || !titleShape.getText()) return;
    const currentTitle = titleShape.getText().asString().trim();
    const title = cleanSlideTitle(currentTitle);
    if (!title) return;

    if (!groups[title]) {
      groups[title] = [];
      order.push(title);
    }
    groups[title].push({ slide: slide, slideIndex: slideIndex, currentTitle: currentTitle });
  });

  return order
    .filter((title) => groups[title].length > 1)
    .map((title) => ({ title: title, items: groups[title] }));
}

/**
 * Replaces a title's text and shrinks the font if the new title is longer
 * (to at most 70% of the original size, never below 12pt), so it doesn't get cut off.
 */
function setTitleWithAutoscale(titleShape, newTitle) {
  const textRange = titleShape.getText();
  const oldLength = textRange.asString().trim().length;

  let fontSize = null;
  try {
    fontSize = textRange.getTextStyle().getFontSize();
  } catch (e) {} // mixed font sizes: leave size alone

  textRange.setText(newTitle);

  if (fontSize && oldLength && newTitle.length > oldLength) {
    const scaleFactor = Math.max(0.7, oldLength / newTitle.length);
    textRange.getTextStyle().setFontSize(Math.max(12, Math.floor(fontSize * scaleFactor)));
  }
}
