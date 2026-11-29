# Browser agent — speed-ups (wording approved by the owner 2026-11-29)

Why: grabs took about 4–6 s per step, and about a third of the steps were the
agent asking to see the page again after each action. Ideas taken from a
friend's browser agent (crazyAgent): actions return the page, short settle
waits, batched work, and dropping old pictures.

## Agent instruction and tool edits

- Step 2 "After every action, take a snapshot and check you got what you
  expected before going on." → "Each action shows you the page after it; check
  you got what you expected before going on."
- snapshot: "… Take one after every action." → "… Actions already show the page
  after them; use this only to look again."
- save_file: "Save one or more files from the latest snapshot (up to 10 at
  once): PDFs, worksheets, slides or documents, for the learner's studying.
  Google Docs, Slides and Sheets are saved as PDF or PowerPoint. Save only files
  the goal needs." Input: a list of the file links' numbers.

## No wording

- Pages settle when they stop changing (0.3 s quiet, no pending page requests),
  capped at 1.5 s; navigations end once the content is in (not the load event),
  capped at 10 s.
- Only the latest two page pictures stay in the agent's transcript.
- Each grab records where its time went (browser per tool vs model).
