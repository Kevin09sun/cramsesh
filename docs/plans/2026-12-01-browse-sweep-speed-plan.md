# Browse + sweep speed, round 2 — plan and wording

Owner decision (2026-12-01): build fixes 1–3 from the philosophy-run diagnosis
(browse 13.5 min, sweep 17.7 min, two make-a-copy worksheets never saved).
Fix 4 (replaying a confirmed class map with no model) is a later, separate design.

## 1. Browsing

- **Saves skip Google editors.** When a link or an item page lands on a Google
  Doc/Slides/Sheet, save its export straight away:
  - `save_file` on a Schoology/Canvas item that redirects to a Google editor;
  - hidden item-page reads (`save_folder`) stop as soon as the page's address
    is a Google file, instead of waiting up to 19 s for the editor to load.
- **More Google address forms count as files:** `/u/N/` account paths (export
  kept under the same account), `/copy`, `/template/preview`, `/view`,
  `/a/<domain>/` paths, and `drive.google.com/open?id=`.
- **`open` on a Google editor stops waiting at 2 s after its content is in,**
  not the 10 s cap (those pages never go quiet).
- **`save_file` with several numbers saves 3 at a time,** like `save_folder`.
- **Step log:** every action, its outcome line and its seconds go into the job
  record (`result.log`), so a failed save can be read afterwards.
- **The tutor gets the app's own list of saved files,** so a file the agent
  only claims to have saved can't pass as saved.

### Wording (for approval)

Agent step 5, replacing the current one:

> 5. When you find material the goal asks for, save it. If the goal wants a
> unit, chapter or topic and the class keeps it in a folder, save that folder
> with one save_folder instead of its files one by one. Use save_file for
> single files and save_problems for problems. Save a document from its link;
> you never need to open it first. Save only what serves the goal.

Added to the agent's finish paragraph:

> List as saved only files a save action confirmed.

Added to the tutor's browse delivery, after the report:

> Files the app saved (this list is complete; trust it over the report if
> they differ):
> - <name> — <path>
> …
> (or: "No files were saved.")

## 2. Sweep

- **Tests mode reads files as they're saved:** each file the browser saves into
  a test's folder is transcribed into that test's sweep cache during the run
  (same reader, same cache), so the sweep afterwards starts at extraction. A
  sweep that starts while a file is still being read waits for that read
  instead of starting a second one.
- **Files transcribe several at a time** (pages already do).
- **Extraction runs up to 12 chunks at once** (now 4).
- Thinking levels: owner chose "measure first". On the 17 already-read
  philosophy files with this branch's parallel extraction and the current
  levels (extraction DeepSeek high, merge Opus high): 746 s in all —
  extraction 128 s for 22 chunks (was ~4 at a time), merge 618 s. The merge
  is now the slow step. Extraction low + merge medium: 458 s (extraction
  65 s, merge 393 s), 20 points on the same topics, 15 left out vs 78.
  Owner decision: keep high — the sweep's thinking levels stay as set in
  Settings.
  Replaced on 2026-12-16 (two-minute plan goal): reading and finding run
  with thinking off, the plan writer at medium and the browser at low, set
  per job rather than from the Settings model slots.

## 3. Reading during browsing

- **Tests mode:** no separate reading during the run (fix 2 already reads
  every file for the sweep).
- **Teach / Practice / AP:** reading stays; its question changes from "What in
  this file serves this goal: <browse goal>" to:

> Summarize this file for a tutor who will teach from it: what it covers, its
> key ideas and terms, and any problems or questions in it, with page numbers.

## Checks

Full suite against a `main` baseline; unit tests for the address forms, the
item-page short-circuit, the cache handoff (a sweep after a prefetch makes no
reader calls) and the saved-files list. Live: the owner re-runs the Unit 3+4
request; compare `timing` and the sweep's duration with this run.
