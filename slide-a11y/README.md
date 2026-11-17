# Scripts for Slide Accessibility

## Files and setup

| File | Purpose |
|---|---|
| `shared.js` | Gemini, slide, image and title helpers. Every project needs it. |
| `unique-titles.js` | Duplicate-title fixes, plus the **Slide Tools** menu for a single deck |
| `alt-text.js` | Alt text generation for images and charts |
| `review.js` | Review spreadsheet menus and deck/folder lookup |
| `alt-text-review.js` | Batch alt text across many decks (**Alt Text Review** tab) |
| `title-review.js` | Batch duplicate-title fixes across many decks (**Unique Slide Title Review** tab) |

There are two ways to set these up, as separate Apps Script projects:

**Review spreadsheet (many decks, recommended).** Create a Google Sheet, go to **Extensions → Apps Script**, and add `shared.js`, `alt-text.js`, `review.js`, `alt-text-review.js` and `title-review.js`. The sheet gets two menus, **Alt Text Review** and **Slide Title Review**. Don't add `unique-titles.js` to this project: its `onOpen` builds a Slides menu and conflicts with the sheet's menus.

**Single deck.** Open the deck, go to **Extensions → Apps Script**, and add `shared.js`, `unique-titles.js` and `alt-text.js`. You get a **Slide Tools** menu that edits the deck directly, with no review step.

Both setups need:
- **Script Property `GEMINI_API_KEY`** (Project Settings → Script Properties). If it's missing, the script asks for the key each time it runs.
- **Google Slides API advanced service** (recommended): in the editor, click **Services (+)**, choose **Google Slides API**, then **Add**. This lets Gemini see a picture of the whole slide, so it understands arrows, callouts, and how each image relates to the rest of the slide. Without it, the scripts still run, using only each image plus the slide text.

Batch runs stop before a 30-minute execution limit. If your account has the standard 6-minute limit, change `EXECUTION_TIME_BUDGET_MS` in `shared.js` from 27 to 5 minutes.

The first run asks for Slides, Sheets (for linked charts) and Drive (for folders, in the review setup) permissions.

## Unique Slide Titles

Finds slides in the same deck that share a title, and gives each one a distinct title, either with Gemini or by numbering them ("Part 1, 2…"). The single-deck tools ignore slides with no title. The review sheet lists them for a person to fill in.

### Single deck (Slide Tools menu)

**Fix Duplicate Titles** (numbering) or **Smart Rename Duplicates** (Gemini). These write directly into the deck.

### Many decks (Slide Title Review menu)

1. **Find duplicate titles…**: paste a deck or folder ID or URL, then choose Gemini (**Yes**) or numbering (**No**). Each slide in a duplicate group gets a row in the **Unique Slide Title Review** tab. Click **Continue last run** if the run stops early.
2. **Review**: edit **New title (edit this)** to change a suggestion. Uncheck **Approve** to leave that slide's title unchanged.
   - Rows marked "Manual: empty title box" are slides with no title. Write one, then check Approve.
   - Rows marked "Manual: no title box" are slides whose layout has no title placeholder. Apps Script can't add one, so fix these in Slides (**Slide → Apply layout** and pick one with a title).
3. **Apply edits to decks**: writes approved rows that aren't already applied, and shrinks the font if a new title is longer. The summary lists any deck that still has duplicate titles afterward, for example if two edited titles ended up the same. To re-apply a row, clear its Status cell.

## Alt Text

Gemini writes alt text for images and linked Sheets charts, including ones inside groups. It uses the slide's title, text, speaker notes and (with the advanced service) a picture of the whole slide as context. Images Gemini judges decorative get empty alt text.

### Single deck (Slide Tools menu)

- **Generate Missing Alt Text**: fills in only images that have no alt text yet.
- **Regenerate All Alt Text**: overwrites alt text on every image, after asking you to confirm.

These write directly into the deck. If a run stops early near the Apps Script time limit, run it again to continue.

### Many decks (Alt Text Review menu)

1. **Generate suggestions…**: paste a deck ID or URL, or a Drive folder ID or URL. Only decks directly in the folder are included; subfolders are not searched. Choose whether to also re-check images that already have alt text. Suggestions go into the **Alt Text Review** tab. Long batches stop before the time limit; click **Continue last run** to resume. Images already in the sheet are never duplicated.
2. **Review** the sheet:
   - Edit the **Alt text (edit this)** cell to change a suggestion.
   - Clear the cell to mark the image decorative.
   - **Approve** boxes start checked. Uncheck one to leave that image unchanged in the deck.
   - Rows marked "Manual" are images too large or unreadable to send to Gemini. They start unchecked. Write their alt text yourself, then check Approve.
3. **Apply edits to decks**: writes every row that is approved and not already applied, and stamps the Status column. To re-apply a row you edited after applying it, clear its Status cell.

### Not covered yet

Videos and shapes (arrows, connectors, callouts) don't get alt text yet. See the comment at the top of `alt-text.js` for why.

## Reading Order

TODO. No information about animation is available via API. Must rely on spatial positioning and Z-order.
