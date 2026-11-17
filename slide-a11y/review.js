/**
 * Review spreadsheet: menus and helpers shared by the alt text and slide title reviews.
 *
 * Set up as an Apps Script project BOUND TO A GOOGLE SHEET (Extensions > Apps Script),
 * containing: shared.js, alt-text.js, review.js, alt-text-review.js, title-review.js.
 * Do NOT add unique-titles.js here; its onOpen builds a Slides menu and conflicts with this one.
 */

function onOpen() {
  const ui = SpreadsheetApp.getUi();
  ui.createMenu('Alt Text Review')
    .addItem('Generate suggestions…', 'reviewGenerateSuggestions')
    .addItem('Continue last run', 'reviewContinueLastRun')
    .addSeparator()
    .addItem('Apply edits to decks', 'reviewApplyToDecks')
    .addToUi();
  ui.createMenu('Slide Title Review')
    .addItem('Find duplicate titles…', 'titleReviewGenerateSuggestions')
    .addItem('Continue last run', 'titleReviewContinueLastRun')
    .addSeparator()
    .addItem('Apply edits to decks', 'titleReviewApplyToDecks')
    .addToUi();
}

/** Prompts for a deck or folder ID/URL. Returns the parsed ID, or null if cancelled/empty. */
function promptForDeckSource(ui, title) {
  const input = ui.prompt(
    title,
    'Paste a Google Slides deck ID/URL, or a Google Drive folder ID/URL containing decks:',
    ui.ButtonSet.OK_CANCEL
  );
  if (input.getSelectedButton() !== ui.Button.OK) return null;
  const sourceId = parseDriveId(input.getResponseText());
  if (!sourceId) {
    ui.alert('Error', 'No ID or URL was entered.', ui.ButtonSet.OK);
    return null;
  }
  return sourceId;
}

/** Link to a specific slide, as a sheet formula. */
function slideLinkFormula(deckId, slideObjectId) {
  return `=HYPERLINK("https://docs.google.com/presentation/d/${deckId}/edit#slide=id.${slideObjectId}", "Open slide")`;
}

/** Key identifying a slide or element across decks, for de-duplicating review rows. */
function elementKey(deckId, objectId) {
  return `${deckId}|${objectId}`;
}

/** Summarizes up to 5 error messages for a pop-up. */
function formatErrors(errors, heading) {
  if (!errors.length) return '';
  const more = errors.length > 5 ? `\n...and ${errors.length - 5} more (see Executions log)` : '';
  return `\n${heading}\n${errors.slice(0, 5).join('\n')}${more}`;
}

/** Pulls a Drive file/folder ID out of a URL, or returns the trimmed input if it's already an ID. */
function parseDriveId(input) {
  const text = String(input || '').trim();
  const match = text.match(/\/(?:d|folders)\/([a-zA-Z0-9_-]+)/) || text.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return match ? match[1] : text;
}

/**
 * Returns [{ id, name }] for a single deck ID, or for every Slides deck directly inside a
 * folder ID (not subfolders), sorted by name.
 */
function resolveDecks(id) {
  let file = null;
  try {
    file = DriveApp.getFileById(id);
  } catch (e) {}

  if (file && file.getMimeType() === MimeType.GOOGLE_SLIDES) {
    return [{ id: id, name: file.getName() }];
  }

  let folder = null;
  try {
    folder = DriveApp.getFolderById(id);
    folder.getName(); // force the lookup so a bad ID throws here
  } catch (e) {
    folder = null;
  }

  if (folder) {
    const decks = [];
    const files = folder.getFilesByType(MimeType.GOOGLE_SLIDES);
    while (files.hasNext()) {
      const f = files.next();
      decks.push({ id: f.getId(), name: f.getName() });
    }
    return decks.sort((a, b) => a.name.localeCompare(b.name));
  }

  if (file) {
    throw new Error(`"${file.getName()}" is not a Google Slides deck or a folder. (PowerPoint files must be converted to Google Slides first.)`);
  }
  throw new Error(`Couldn't find a deck or folder with ID "${id}", or you don't have access to it.`);
}
