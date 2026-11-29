# Browser agent — e-book picture readers (wording approved by the owner 2026-11-29)

Why: the Nelson Physics 12U eBook is a page-picture flipbook; its chapter list and
page arrows are drawn, and jumping to a page needs typing a page number.

## New tools

- `click_at(x, y)` — "Click a spot in the latest page picture, given as fractions
  of its width and height (0 to 1). Use it only for controls drawn in the
  picture, like an e-book's page arrows; whatever is under that spot must pass
  the same checks as click."
- `type_in(ref, text)` — "Type into a page-number or search box from the latest
  snapshot, then press Enter. Only page-number and search boxes are allowed;
  anything else is refused."

## Agent instruction edits

- "… save files and save problems." → "… save files and save problems, click
  controls drawn in a page picture, and type a page number or a search."
- "You cannot type, submit, answer, …" → "You cannot type anything except a page
  number or a search, and you cannot submit, answer, post or start an attempt …"
- New step: "For an e-book shown as page pictures, use click_at on its drawn
  controls and type_in on its page box, and read each page from its picture."
