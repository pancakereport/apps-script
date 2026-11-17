/**
 * Slide title tools, plus the "Slide Tools" menu for a single deck.
 * Bind to a Slides deck (Extensions > Apps Script) together with shared.js and alt-text.js.
 * (For many decks with a review step, use title-review.js in the review spreadsheet instead.)
 */

/**
 * Scans the presentation for duplicate slide titles,
 * appends " - Part 1", " - Part 2", etc., and dynamically
 * scales font sizes down to prevent text from being cut off.
 */
function fixDuplicateSlideTitles() {
  const presentation = SlidesApp.getActivePresentation();
  const slides = presentation.getSlides();
  
  const titleCounts = {};
  const slideTitleInfo = [];

  // Pass 1: Gather clean titles (removing previous " - Part X" if re-running)
  slides.forEach((slide) => {
    const titleShape = slide.getShapes().find(shape => {
      const type = shape.getPlaceholderType();
      return type === SlidesApp.PlaceholderType.TITLE ||
             type === SlidesApp.PlaceholderType.CENTERED_TITLE;
    });

    if (titleShape && titleShape.getText()) {
      const rawTitle = titleShape.getText().asString().trim();
      
      // Strip any existing " - Part X" pattern if user is re-running the script
      const cleanTitle = rawTitle.replace(/\s*-\s*Part\s*\d+$/i, '');
      
      if (cleanTitle.length > 0) {
        titleCounts[cleanTitle] = (titleCounts[cleanTitle] || 0) + 1;
        
        let fontSize = null;
        try {
          fontSize = titleShape.getText().getTextStyle().getFontSize();
        } catch (e) {
          // Fallback if mixed font sizes exist
        }

        slideTitleInfo.push({
          slide: slide,
          titleShape: titleShape,
          cleanTitle: cleanTitle,
          originalFontSize: fontSize
        });
      }
    }
  });

  const currentPartTracker = {};

  // Pass 2: Append part numbers and auto-scale font size
  let updatedCount = 0;
  slideTitleInfo.forEach((info) => {
    const title = info.cleanTitle;
    
    if (titleCounts[title] > 1) {
      currentPartTracker[title] = (currentPartTracker[title] || 0) + 1;
      const partNumber = currentPartTracker[title];
      
      const newTitle = `${title} - Part ${partNumber}`;
      const textRange = info.titleShape.getText();
      
      // Set new text
      textRange.setText(newTitle);
      
      // Auto-scale font size to prevent overflow / cut off
      if (info.originalFontSize) {
        const lengthRatio = info.cleanTitle.length / newTitle.length;
        // Calculate scaling factor (capped at minimum 70% scale and 12pt font)
        const scaleFactor = Math.min(1, Math.max(0.7, lengthRatio));
        const newFontSize = Math.max(12, Math.floor(info.originalFontSize * scaleFactor));
        
        textRange.getTextStyle().setFontSize(newFontSize);
      }
      
      updatedCount++;
    }
  });

  const ui = SlidesApp.getUi();
  if (updatedCount > 0) {
    ui.alert('Complete', `Successfully updated ${updatedCount} slide title(s) and adjusted font sizes.`, ui.ButtonSet.OK);
  } else {
    ui.alert('No Duplicates', 'No duplicate slide titles were found.', ui.ButtonSet.OK);
  }
}

/**
 * Uses Gemini (Multimodal) to analyze slide images, text, and notes
 * to generate distinct, context-aware titles.
 */
function disambiguateDuplicateTitlesWithGemini() {
  const ui = SlidesApp.getUi();
  const apiKey = getGeminiApiKey(ui);
  if (!apiKey) return;

  const presentation = SlidesApp.getActivePresentation();
  const slides = presentation.getSlides();

  // Group duplicate slides by clean title
  const titleGroups = {};

  slides.forEach((slide) => {
    const titleShape = getTitleShape(slide);

    if (titleShape && titleShape.getText()) {
      const rawTitle = titleShape.getText().asString().trim();
      const cleanTitle = rawTitle.replace(/\s*-\s*Part\s*\d+$/i, '');

      if (cleanTitle.length > 0) {
        let fontSize = null;
        try {
          fontSize = titleShape.getText().getTextStyle().getFontSize();
        } catch (e) {}

        if (!titleGroups[cleanTitle]) {
          titleGroups[cleanTitle] = [];
        }

        titleGroups[cleanTitle].push({
          slide: slide,
          titleShape: titleShape,
          originalTitle: cleanTitle,
          originalFontSize: fontSize
        });
      }
    }
  });

  let totalUpdated = 0;

  for (const [title, group] of Object.entries(titleGroups)) {
    if (group.length > 1) {
      try {
        const newTitles = generateUniqueTitlesWithGemini(title, group, apiKey);

        group.forEach((item, index) => {
          const proposedTitle = newTitles[index];
          const textRange = item.titleShape.getText();
          
          textRange.setText(proposedTitle);

          // Auto-scale font size
          if (item.originalFontSize) {
            const lengthRatio = item.originalTitle.length / proposedTitle.length;
            const scaleFactor = Math.min(1, Math.max(0.7, lengthRatio));
            const newFontSize = Math.max(12, Math.floor(item.originalFontSize * scaleFactor));
            textRange.getTextStyle().setFontSize(newFontSize);
          }

          totalUpdated++;
        });
      } catch (err) {
        ui.alert('Gemini Error', `Failed to rename slides for "${title}":\n\n${err.message}`, ui.ButtonSet.OK);
        return;
      }
    }
  }

  if (totalUpdated > 0) {
    ui.alert('Complete', `Gemini visually analyzed duplicates and updated ${totalUpdated} slide title(s).`, ui.ButtonSet.OK);
  } else {
    ui.alert('No Duplicates', 'No duplicate slide titles were found.', ui.ButtonSet.OK);
  }
}

/**
 * Adds custom menu items to Google Slides menu bar.
 */
function onOpen() {
  const ui = SlidesApp.getUi();
  ui.createMenu('Slide Tools')
    .addItem('Fix Duplicate Titles (Part 1, 2...)', 'fixDuplicateSlideTitles')
    .addItem('Smart Rename Duplicates (Gemini AI)', 'disambiguateDuplicateTitlesWithGemini')
    .addSeparator()
    .addItem('Generate Missing Alt Text (Gemini AI)', 'generateAltTextWithGemini')
    .addItem('Regenerate All Alt Text (Gemini AI)', 'regenerateAllAltTextWithGemini')
    .addToUi();
}