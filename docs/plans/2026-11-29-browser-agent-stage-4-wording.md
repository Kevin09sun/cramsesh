# Browser agent — stage 4 wording (approved by the owner 2026-11-29)

Stage 4 lets the browsing agent save files and problems and record where each
class lives. Teach/Practice chats save into a private per-chat folder on this
computer (outside the synced data folder, deleted with the chat); Tests and AP
destinations arrive in stages 5 and 6.

## New agent tools

- `save_file(ref)` — "Save a file from the latest snapshot (a PDF, worksheet,
  slides or document) for the learner's studying. Google Docs, Slides and
  Sheets are saved as PDF or PowerPoint. Save only files the goal needs."
- `save_problems(problems)` — "Save problems from the current page, copied
  exactly, each with its number or label. For any picture a problem needs, give
  its number from the latest snapshot. Save only the problems, not the rest of
  the page."
- `propose_map(class, entries)` — "Record where this class's materials live —
  the site, the Google account, and the pages that matter — so later runs can
  go straight there. The learner confirms or fixes it."

## Agent instruction edits (to the stage 3 text)

- "You can only look: open pages, click links, tabs and next/previous buttons,
  scroll, go back and switch tabs." → "You can only look and save: open pages,
  click links, tabs and next/previous buttons, scroll, go back, switch tabs,
  save files and save problems." (The cannot-list is unchanged.)
- Step 1 → "Start from the class's known pages listed below if there are any,
  otherwise the learner's starting places, unless the goal names a page."
- New step: "When you find material the goal asks for, save it: files with
  save_file, problems with save_problems. Save only what serves the goal."
- New step: "The first time you find a class, or when its pages have moved,
  call propose_map with where its materials live."
- The done report adds "what you saved".
- Fact block: "Known classes (confirmed by the learner):" followed by each
  class and its pages.

## Tutor edits

- `browse` description: "It only looks: it never types, submits, answers,
  posts or starts a quiz." → "It only looks and saves files and problems for
  studying: it never types, submits, answers, posts or starts a quiz."
- "The learner's browser" section adds: "Its report lists what it saved and
  where; you can open saved files with your file tools."
