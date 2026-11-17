/**
 * Batch duplicate-slide-title fixes with a human review step, for many decks at once.
 *
 * Part of the review spreadsheet project (see review.js for setup). Writes to the
 * "Unique Slide Title Review" tab.
 *
 * Workflow (menu: "Slide Title Review"):
 *   1. Find duplicate titles: paste a deck ID/URL or a Drive folder ID/URL, then choose Gemini
 *      (descriptive titles) or numbering (" - Part 1", " - Part 2"). Every slide whose title is
 *      shared with another slide in the same deck gets a row with a suggested new title.
 *      Slides with no title also get a row (unapproved, no suggestion) for a person to fill in.
 *      Long batches stop before the time limit; use "Continue last run" to pick up.
 *   2. Review: edit the "New title" column directly. Approve boxes start checked; uncheck one
 *      to leave that slide's title unchanged.
 *   3. Apply edits to decks: writes every approved, not-yet-applied row into its deck, shrinking
 *      the font if the new title is longer. To re-apply a row, clear its Status cell.
 */

const TITLE_SHEET_NAME = 'Unique Slide Title Review';
const TITLE_HEADERS = [
  'Deck', 'Slide', 'Link', 'Current title', 'New title (edit this)',
  'Approve', 'Status', 'Deck ID', 'Slide ID'
];
// 1-based column numbers
const TITLE_COL = {
  DECK: 1, SLIDE: 2, LINK: 3, CURRENT: 4, NEW: 5,
  APPROVE: 6, STATUS: 7, DECK_ID: 8, SLIDE_ID: 9
};

/** Menu: prompt for a deck or folder and method, then write suggestions to the sheet. */
function titleReviewGenerateSuggestions() {
  const ui = SpreadsheetApp.getUi();

  const sourceId = promptForDeckSource(ui, 'Find Duplicate Slide Titles');
  if (!sourceId) return;

  const useGemini = ui.alert(
    'Use Gemini?',
    'Yes: Gemini looks at each slide and suggests a distinct, descriptive title.\n' +
    'No: number them instead ("Title - Part 1", "Title - Part 2", ...).',
    ui.ButtonSet.YES_NO
  ) === ui.Button.YES;

  PropertiesService.getDocumentProperties().setProperties({
    titleLastSourceId: sourceId,
    titleLastUseGemini: String(useGemini)
  });

  runTitleReviewGeneration(sourceId, useGemini);
}

/** Menu: re-run the last deck/folder without prompting; slides already in the sheet are skipped. */
function titleReviewContinueLastRun() {
  const ui = SpreadsheetApp.getUi();
  const props = PropertiesService.getDocumentProperties();
  const sourceId = props.getProperty('titleLastSourceId');
  if (!sourceId) {
    ui.alert('Nothing to Continue', 'Run "Find duplicate titles…" first.', ui.ButtonSet.OK);
    return;
  }
  runTitleReviewGeneration(sourceId, props.getProperty('titleLastUseGemini') === 'true');
}

/**
 * Finds duplicate-title groups in every deck in `sourceId` and appends suggested titles,
 * one group at a time so progress survives a timeout or error.
 * Groups with any slide already in the sheet are skipped, so this is safe to re-run.
 */
function runTitleReviewGeneration(sourceId, useGemini) {
  const ui = SpreadsheetApp.getUi();

  let apiKey = null;
  if (useGemini) {
    apiKey = getGeminiApiKey(ui);
    if (!apiKey) return;
  }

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
  const sheet = getOrCreateTitleSheet();
  const listed = getListedSlideKeys(sheet);

  let suggested = 0;
  let untitled = 0;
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

    // Slides with no title: list them for a person to write one (no Gemini call, so it's quick).
    const untitledRows = findUntitledSlideRows(deck, slides)
      .filter((row) => !listed.has(elementKey(deck.id, row[TITLE_COL.SLIDE_ID - 1])));
    if (untitledRows.length) {
      appendTitleRows(sheet, untitledRows);
      untitledRows.forEach((row) => listed.add(elementKey(deck.id, row[TITLE_COL.SLIDE_ID - 1])));
      untitled += untitledRows.length;
    }

    const groups = findDuplicateTitleGroups(slides);
    for (const group of groups) {
      if (Date.now() - startTime > EXECUTION_TIME_BUDGET_MS) {
        timedOut = true;
        break deckLoop;
      }
      if (group.items.some((item) => listed.has(elementKey(deck.id, item.slide.getObjectId())))) continue;

      let newTitles;
      try {
        newTitles = useGemini
          ? generateUniqueTitlesWithGemini(group.title, group.items, apiKey)
          : group.items.map((item, i) => `${group.title} - Part ${i + 1}`);
      } catch (err) {
        // Not written to the sheet, so the next run retries this group.
        errors.push(`${deck.name}, "${group.title}": ${err.message}`);
        Logger.log(`Title suggestion failed for ${deck.name} "${group.title}": ${err.message}`);
        continue;
      }

      // Already numbered from an earlier run (e.g. "Intro - Part 1", "Intro - Part 2"): nothing to do.
      if (group.items.every((item, i) => item.currentTitle === String(newTitles[i] || '').trim())) continue;

      const rows = group.items.map((item, i) => [
        deck.name,
        item.slideIndex + 1,
        slideLinkFormula(deck.id, item.slide.getObjectId()),
        item.currentTitle,
        String(newTitles[i] || '').trim(),
        true, // pre-approved; reviewers uncheck to reject
        'Suggested',
        deck.id,
        item.slide.getObjectId()
      ]);

      appendTitleRows(sheet, rows);
      rows.forEach((r) => listed.add(elementKey(deck.id, r[TITLE_COL.SLIDE_ID - 1])));
      suggested += rows.length;
    }
    decksDone++;
  }

  const lines = [`Checked ${decksDone} of ${decks.length} deck(s).`, `Added ${suggested} title suggestion(s) to review.`];
  if (untitled) lines.push(`${untitled} slide(s) have no title and need one written (rows marked "Manual").`);
  if (timedOut) lines.push(`\nStopped early to avoid the Apps Script time limit. Use "Continue last run" to keep going.`);
  if (errors.length) lines.push(formatErrors(errors, 'Errors (these will be retried on the next run):'));
  if (!timedOut && !errors.length) {
    lines.push(suggested
      ? '\nAll done. Review the sheet, then use "Apply edits to decks".'
      : untitled ? '\nNo new duplicate titles found.' : '\nNo new duplicate or missing titles found.');
  }

  ui.alert('Slide Title Suggestions', lines.join('\n'), ui.ButtonSet.OK);
}

/** Menu: writes every approved, not-yet-applied row's new title into its deck. */
function titleReviewApplyToDecks() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SpreadsheetApp.getActive().getSheetByName(TITLE_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) {
    ui.alert('Nothing to Apply', 'The title review sheet is empty. Run "Find duplicate titles…" first.', ui.ButtonSet.OK);
    return;
  }

  const numRows = sheet.getLastRow() - 1;
  const data = sheet.getRange(2, 1, numRows, TITLE_HEADERS.length).getValues();
  const statuses = data.map((row) => [row[TITLE_COL.STATUS - 1]]);

  const byDeck = {};
  let pending = 0;
  data.forEach((row, i) => {
    const approved = row[TITLE_COL.APPROVE - 1] === true;
    const status = String(row[TITLE_COL.STATUS - 1] || '');
    if (!approved || status.startsWith('Applied')) return;
    const deckId = row[TITLE_COL.DECK_ID - 1];
    (byDeck[deckId] = byDeck[deckId] || []).push(i);
    pending++;
  });

  if (pending === 0) {
    ui.alert('Nothing to Apply', 'No rows are both approved and not yet applied.', ui.ButtonSet.OK);
    return;
  }

  const confirm = ui.alert(
    'Apply Slide Titles?',
    `Change ${pending} slide title(s) across ${Object.keys(byDeck).length} deck(s)?`,
    ui.ButtonSet.YES_NO
  );
  if (confirm !== ui.Button.YES) return;

  const startTime = Date.now();
  const statusRange = sheet.getRange(2, TITLE_COL.STATUS, numRows, 1);
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm');
  let applied = 0;
  let failed = 0;
  let timedOut = false;
  const stillDuplicated = [];

  for (const [deckId, rowIndexes] of Object.entries(byDeck)) {
    if (Date.now() - startTime > EXECUTION_TIME_BUDGET_MS) {
      timedOut = true;
      break;
    }

    let presentation;
    try {
      presentation = SlidesApp.openById(deckId);
    } catch (e) {
      rowIndexes.forEach((i) => { statuses[i] = [`Error: couldn't open deck (${e.message})`]; failed++; });
      continue;
    }

    rowIndexes.forEach((i) => {
      const newTitle = String(data[i][TITLE_COL.NEW - 1] || '').trim();
      if (!newTitle) {
        statuses[i] = ['Error: new title is empty'];
        failed++;
        return;
      }
      const slide = presentation.getSlideById(data[i][TITLE_COL.SLIDE_ID - 1]);
      if (!slide) {
        statuses[i] = ['Error: slide not found (deleted from deck?)'];
        failed++;
        return;
      }
      const titleShape = getTitleShape(slide);
      if (!titleShape) {
        statuses[i] = ['Error: slide has no title box. Fix in Slides (pick a layout with a title).'];
        failed++;
        return;
      }
      setTitleWithAutoscale(titleShape, newTitle);
      statuses[i] = [`Applied ${stamp}`];
      applied++;
    });

    const dupes = listExactDuplicateTitles(presentation.getSlides());
    if (dupes.length) stillDuplicated.push(`${data[rowIndexes[0]][TITLE_COL.DECK - 1]}: ${dupes.join('; ')}`);

    // Save progress after each deck in case a later one fails or times out.
    statusRange.setValues(statuses);
  }
  statusRange.setValues(statuses);

  const lines = [`Changed ${applied} slide title(s).`];
  if (failed) lines.push(`${failed} row(s) failed; see the Status column.`);
  if (stillDuplicated.length) {
    lines.push(formatErrors(stillDuplicated,
      'These decks still have duplicate titles (edited titles may match each other, or rows were unapproved). ' +
      'Run "Find duplicate titles…" on them again:'));
  }
  if (timedOut) lines.push(`\nStopped early to avoid the Apps Script time limit. Run "Apply edits to decks" again to finish.`);
  ui.alert('Apply Slide Titles', lines.join('\n'), ui.ButtonSet.OK);
}

// ---------- helpers ----------

/**
 * Review rows for slides with no title. A slide with an empty title box can be fixed by
 * applying the row; a slide with no title box at all can't be fixed from here (Apps Script
 * can't add a title placeholder), so its row says to fix it in Slides.
 */
function findUntitledSlideRows(deck, slides) {
  const rows = [];
  slides.forEach((slide, slideIndex) => {
    const titleShape = getTitleShape(slide);
    const hasText = titleShape && titleShape.getText() && titleShape.getText().asString().trim();
    if (hasText) return;

    rows.push([
      deck.name,
      slideIndex + 1,
      slideLinkFormula(deck.id, slide.getObjectId()),
      '(no title)',
      '',
      false, // nothing to approve until someone writes a title
      titleShape
        ? 'Manual: empty title box. Write a title, then check Approve.'
        : 'Manual: no title box. Fix in Slides (pick a layout with a title); can\'t be applied from here.',
      deck.id,
      slide.getObjectId()
    ]);
  });
  return rows;
}

/** Returns ['"Title" (3 slides)', ...] for titles used on more than one slide, exact match. */
function listExactDuplicateTitles(slides) {
  const counts = {};
  slides.forEach((slide) => {
    const shape = getTitleShape(slide);
    const title = shape && shape.getText() ? shape.getText().asString().trim() : '';
    if (title) counts[title] = (counts[title] || 0) + 1;
  });
  return Object.entries(counts)
    .filter(([, n]) => n > 1)
    .map(([title, n]) => `"${title}" (${n} slides)`);
}

function getOrCreateTitleSheet() {
  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(TITLE_SHEET_NAME);
  if (sheet) return sheet;

  sheet = ss.insertSheet(TITLE_SHEET_NAME);
  sheet.getRange(1, 1, 1, TITLE_HEADERS.length).setValues([TITLE_HEADERS]).setFontWeight('bold');
  sheet.setFrozenRows(1);
  sheet.setColumnWidth(TITLE_COL.DECK, 180);
  sheet.setColumnWidth(TITLE_COL.SLIDE, 50);
  sheet.setColumnWidth(TITLE_COL.LINK, 90);
  sheet.setColumnWidth(TITLE_COL.CURRENT, 250);
  sheet.setColumnWidth(TITLE_COL.NEW, 350);
  sheet.setColumnWidth(TITLE_COL.APPROVE, 65);
  sheet.setColumnWidth(TITLE_COL.STATUS, 200);
  sheet.getRange(1, TITLE_COL.NEW).setBackground('#fff2cc'); // highlight the column people edit
  sheet.hideColumns(TITLE_COL.DECK_ID, 2);
  return sheet;
}

function appendTitleRows(sheet, rows) {
  const start = sheet.getLastRow() + 1;
  sheet.getRange(start, TITLE_COL.APPROVE, rows.length, 1).insertCheckboxes();
  sheet.getRange(start, 1, rows.length, TITLE_HEADERS.length).setValues(rows);
  sheet.getRange(start, TITLE_COL.CURRENT, rows.length, 2).setWrap(true).setVerticalAlignment('top');
}

/** Set of deck|slide keys already in the title sheet, so re-runs don't duplicate rows. */
function getListedSlideKeys(sheet) {
  const keys = new Set();
  if (sheet.getLastRow() < 2) return keys;
  sheet.getRange(2, TITLE_COL.DECK_ID, sheet.getLastRow() - 1, 2).getValues()
    .forEach(([deckId, slideId]) => keys.add(elementKey(deckId, slideId)));
  return keys;
}
