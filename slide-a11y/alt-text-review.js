/**
 * Batch alt text with a human review step, for many decks at once.
 *
 * Part of the review spreadsheet project (see review.js for setup). Writes to the
 * "Alt Text Review" tab.
 *
 * Workflow (menu: "Alt Text Review"):
 *   1. Generate suggestions: paste a deck ID/URL or a Drive folder ID/URL. Gemini's suggestions
 *      for every image/chart go into the "Alt Text Review" tab. Long batches stop before the
 *      execution time limit (see EXECUTION_TIME_BUDGET_MS in shared.js); use
 *      "Continue last run" to pick up where it stopped.
 *   2. Review: edit the "Alt text" column directly. Clear it to mark an image decorative
 *      (empty alt text). Approve boxes start checked; uncheck one to leave that image untouched.
 *   3. Apply edits to decks: writes every approved, not-yet-applied row into its deck.
 *      To re-apply a row you edited after applying, clear its Status cell.
 */

const ALT_SHEET_NAME = 'Alt Text Review';
const ALT_HEADERS = [
  'Deck', 'Slide', 'Link', 'Type', 'Current alt text',
  'Alt text (edit this)', 'Approve', 'Status', 'Deck ID', 'Element ID'
];
// 1-based column numbers
const ALT_COL = {
  DECK: 1, SLIDE: 2, LINK: 3, TYPE: 4, CURRENT: 5,
  ALT: 6, APPROVE: 7, STATUS: 8, DECK_ID: 9, ELEMENT_ID: 10
};

/** Menu: prompt for a deck or folder, then generate suggestions into the review sheet. */
function reviewGenerateSuggestions() {
  const ui = SpreadsheetApp.getUi();

  const sourceId = promptForDeckSource(ui, 'Generate Alt Text Suggestions');
  if (!sourceId) return;

  const includeExisting = ui.alert(
    'Include Existing Alt Text?',
    'Also suggest new alt text for images that ALREADY have alt text?\n\n' +
    'Yes: review everything (current alt text is shown next to each suggestion).\n' +
    'No: only images/charts that are missing alt text.',
    ui.ButtonSet.YES_NO
  ) === ui.Button.YES;

  PropertiesService.getDocumentProperties().setProperties({
    lastSourceId: sourceId,
    lastIncludeExisting: String(includeExisting)
  });

  runReviewGeneration(sourceId, includeExisting);
}

/** Menu: re-run the last deck/folder without prompting; already-listed images are skipped. */
function reviewContinueLastRun() {
  const ui = SpreadsheetApp.getUi();
  const props = PropertiesService.getDocumentProperties();
  const sourceId = props.getProperty('lastSourceId');
  if (!sourceId) {
    ui.alert('Nothing to Continue', 'Run "Generate suggestions…" first.', ui.ButtonSet.OK);
    return;
  }
  runReviewGeneration(sourceId, props.getProperty('lastIncludeExisting') === 'true');
}

/**
 * Generates suggestions for every deck in `sourceId` (deck or folder) and appends them to
 * the review sheet, one slide at a time so progress survives a timeout or error.
 * Images already in the sheet are skipped, so this is safe to re-run.
 */
function runReviewGeneration(sourceId, includeExisting) {
  const ui = SpreadsheetApp.getUi();
  const apiKey = getGeminiApiKey(ui);
  if (!apiKey) return;

  let decks;
  try {
    decks = resolveDecks(sourceId);
  } catch (e) {
    ui.alert('Error', e.message, ui.ButtonSet.OK);
    return;
  }
  if (decks.length === 0) {
    ui.alert('No Decks', 'That folder has no Google Slides decks in it (subfolders are not searched).', ui.ButtonSet.OK);
    return;
  }

  const startTime = Date.now();
  const sheet = getOrCreateAltSheet();
  const listed = getListedElementKeys(sheet);

  let suggested = 0;
  let manual = 0;
  let decksDone = 0;
  let timedOut = false;
  const errors = [];

  deckLoop:
  for (const deck of decks) {
    let presentation;
    try {
      presentation = SlidesApp.openById(deck.id);
    } catch (e) {
      errors.push(`${deck.name}: couldn't open (${e.message})`);
      continue;
    }

    const slides = presentation.getSlides();
    for (let s = 0; s < slides.length; s++) {
      if (Date.now() - startTime > EXECUTION_TIME_BUDGET_MS) {
        timedOut = true;
        break deckLoop;
      }

      const slide = slides[s];
      const elements = getAllPageElements(slide);
      const collected = collectAltTextTargets(
        elements,
        includeExisting,
        (el) => listed.has(elementKey(deck.id, el.getObjectId()))
      );
      if (collected.targets.length === 0 && collected.skipped.length === 0) continue;

      const rowBase = (item) => [
        deck.name,
        s + 1,
        slideLinkFormula(deck.id, slide.getObjectId()),
        item.kind === 'chart' ? 'Chart' : 'Image',
        item.existing
      ];
      const rows = [];

      // Elements Gemini can't see: list them so a person writes the alt text.
      collected.skipped.forEach((item) => {
        rows.push(rowBase(item).concat([
          '', false, 'Manual: too large or unreadable. Write alt text, then check Approve.',
          deck.id, item.element.getObjectId()
        ]));
        manual++;
      });

      if (collected.targets.length > 0) {
        try {
          const thumbnail = getSlideThumbnailPart(deck.id, slide);
          const results = generateAltTextForSlide(slide, elements, collected.targets, apiKey, thumbnail);
          results.forEach((result, i) => {
            const item = collected.targets[i];
            rows.push(rowBase(item).concat([
              result.decorative ? '' : result.altText,
              true, // pre-approved; reviewers uncheck to reject
              result.decorative ? 'Suggested (decorative)' : 'Suggested',
              deck.id, item.element.getObjectId()
            ]));
            suggested++;
          });
        } catch (err) {
          // Not written to the sheet, so the next run retries this slide.
          errors.push(`${deck.name}, slide ${s + 1}: ${err.message}`);
          Logger.log(`Suggestion failed for ${deck.name} slide ${s + 1}: ${err.message}`);
        }
      }

      if (rows.length > 0) {
        appendAltRows(sheet, rows);
        rows.forEach((r) => listed.add(elementKey(r[ALT_COL.DECK_ID - 1], r[ALT_COL.ELEMENT_ID - 1])));
      }
    }
    decksDone++;
  }

  const lines = [`Checked ${decksDone} of ${decks.length} deck(s).`, `Added ${suggested} suggestion(s) to review.`];
  if (manual) lines.push(`${manual} image(s)/chart(s) need manual alt text (left unapproved until you fill them in).`);
  if (timedOut) lines.push(`\nStopped early to avoid the Apps Script time limit. Use "Continue last run" to keep going.`);
  if (errors.length) lines.push(formatErrors(errors, 'Errors (these will be retried on the next run):'));
  if (!timedOut && !errors.length) lines.push('\nAll done. Review the sheet, then use "Apply edits to decks".');

  ui.alert('Alt Text Suggestions', lines.join('\n'), ui.ButtonSet.OK);
}

/** Menu: writes every approved, not-yet-applied row's alt text into its deck. */
function reviewApplyToDecks() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SpreadsheetApp.getActive().getSheetByName(ALT_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) {
    ui.alert('Nothing to Apply', 'The review sheet is empty. Run "Generate suggestions…" first.', ui.ButtonSet.OK);
    return;
  }

  const numRows = sheet.getLastRow() - 1;
  const data = sheet.getRange(2, 1, numRows, ALT_HEADERS.length).getValues();
  const statuses = data.map((row) => [row[ALT_COL.STATUS - 1]]);

  // Group pending rows by deck so each deck is opened once.
  const byDeck = {};
  let pending = 0;
  data.forEach((row, i) => {
    const approved = row[ALT_COL.APPROVE - 1] === true;
    const status = String(row[ALT_COL.STATUS - 1] || '');
    if (!approved || status.startsWith('Applied')) return;
    const deckId = row[ALT_COL.DECK_ID - 1];
    (byDeck[deckId] = byDeck[deckId] || []).push(i);
    pending++;
  });

  if (pending === 0) {
    ui.alert('Nothing to Apply', 'No rows are both approved and not yet applied.', ui.ButtonSet.OK);
    return;
  }

  const confirm = ui.alert(
    'Apply Alt Text?',
    `Write alt text for ${pending} image(s)/chart(s) across ${Object.keys(byDeck).length} deck(s)?\n` +
    'Rows with an empty "Alt text" cell will get empty (decorative) alt text.',
    ui.ButtonSet.YES_NO
  );
  if (confirm !== ui.Button.YES) return;

  const startTime = Date.now();
  const statusRange = sheet.getRange(2, ALT_COL.STATUS, numRows, 1);
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm');
  let applied = 0;
  let failed = 0;
  let timedOut = false;

  for (const [deckId, rowIndexes] of Object.entries(byDeck)) {
    if (Date.now() - startTime > EXECUTION_TIME_BUDGET_MS) {
      timedOut = true;
      break;
    }

    let elementsById;
    try {
      elementsById = mapDeckElementsById(SlidesApp.openById(deckId));
    } catch (e) {
      rowIndexes.forEach((i) => { statuses[i] = [`Error: couldn't open deck (${e.message})`]; failed++; });
      continue;
    }

    rowIndexes.forEach((i) => {
      const el = elementsById[data[i][ALT_COL.ELEMENT_ID - 1]];
      if (!el) {
        statuses[i] = ['Error: element not found (deleted from deck?)'];
        failed++;
        return;
      }
      el.setDescription(String(data[i][ALT_COL.ALT - 1] || '').trim());
      statuses[i] = [`Applied ${stamp}`];
      applied++;
    });

    // Save progress after each deck in case a later one fails or times out.
    statusRange.setValues(statuses);
  }
  statusRange.setValues(statuses);

  const lines = [`Applied alt text to ${applied} image(s)/chart(s).`];
  if (failed) lines.push(`${failed} row(s) failed; see the Status column.`);
  if (timedOut) lines.push(`\nStopped early to avoid the Apps Script time limit. Run "Apply edits to decks" again to finish.`);
  ui.alert('Apply Alt Text', lines.join('\n'), ui.ButtonSet.OK);
}

// ---------- helpers ----------

function getOrCreateAltSheet() {
  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(ALT_SHEET_NAME);
  if (sheet) return sheet;

  sheet = ss.insertSheet(ALT_SHEET_NAME);
  sheet.getRange(1, 1, 1, ALT_HEADERS.length).setValues([ALT_HEADERS]).setFontWeight('bold');
  sheet.setFrozenRows(1);
  sheet.setColumnWidth(ALT_COL.DECK, 180);
  sheet.setColumnWidth(ALT_COL.SLIDE, 50);
  sheet.setColumnWidth(ALT_COL.LINK, 90);
  sheet.setColumnWidth(ALT_COL.TYPE, 60);
  sheet.setColumnWidth(ALT_COL.CURRENT, 250);
  sheet.setColumnWidth(ALT_COL.ALT, 400);
  sheet.setColumnWidth(ALT_COL.APPROVE, 65);
  sheet.setColumnWidth(ALT_COL.STATUS, 200);
  sheet.getRange(1, ALT_COL.ALT).setBackground('#fff2cc'); // highlight the column people edit
  sheet.hideColumns(ALT_COL.DECK_ID, 2); // IDs are needed for Apply but just clutter for reviewers
  return sheet;
}

function appendAltRows(sheet, rows) {
  const start = sheet.getLastRow() + 1;
  sheet.getRange(start, ALT_COL.APPROVE, rows.length, 1).insertCheckboxes();
  sheet.getRange(start, 1, rows.length, ALT_HEADERS.length).setValues(rows);
  sheet.getRange(start, ALT_COL.CURRENT, rows.length, 2).setWrap(true).setVerticalAlignment('top');
}

/** Set of deck|element keys already in the review sheet, so re-runs don't duplicate rows. */
function getListedElementKeys(sheet) {
  const keys = new Set();
  if (sheet.getLastRow() < 2) return keys;
  sheet.getRange(2, ALT_COL.DECK_ID, sheet.getLastRow() - 1, 2).getValues()
    .forEach(([deckId, elementId]) => keys.add(elementKey(deckId, elementId)));
  return keys;
}

/** Maps object ID -> PageElement for every element in a deck, including inside groups. */
function mapDeckElementsById(presentation) {
  const map = {};
  presentation.getSlides().forEach((slide) => {
    getAllPageElements(slide).forEach((el) => { map[el.getObjectId()] = el; });
  });
  return map;
}
