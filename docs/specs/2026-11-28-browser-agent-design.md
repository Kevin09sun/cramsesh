# Browser agent — design

Date: 2026-11-28 · Status: draft for owner approval

## Intent

The learner says "go grab all the relevant stuff for my chemistry unit 4 test" and
Cramsesh opens its own Chrome, knows where that class lives (Canvas, Schoology,
Nelson, Google Classroom/Drive …), clicks through, and saves the unit's files and
problems where the right mode uses them — Tests turn them into archetypes, AP uses
them as a style guide, Teach/Practice use them in the chat. The learner watches it
live inside Cramsesh and can take over at any time.

## Owner decisions (settled 2026-11-28)

| Decision | Choice |
|---|---|
| Who clicks | **Both.** The agent navigates on its own; the owner can take over (log in, captcha) and hand back. |
| Browser | **Cramsesh's own Chrome** (system Chrome, own persistent profile). Never the everyday Chrome. |
| Shape | **A real browser agent**: given a goal, it finds where to go and what to click. |
| Finding things | **Explore, then remember.** Starts from places the owner names once; builds a per-class map (site, Google account, pages); owner confirms/fixes it; later runs go straight there. |
| Accounts | One profile may be signed in to **several Google accounts** (and other sites); the map records which account each class uses. |
| What is saved | **Relevant files** (PDFs, worksheets, study guides, slides; Google Docs/Slides exported as PDF/PowerPoint) **and problems picked out of pages** — not whole pages. Files are fetched by the agent; the owner never adds them by hand. |
| Limits | **Look, never submit.** Open pages, click links/tabs/next, scroll, download. Never type, press Submit/Check answer, or start an attempt/timed quiz — stop and ask instead. |
| Typing | **Not in v1.** A later step (e.g. site search boxes). |
| Off-limits | **Mail and account pages blocked** for the agent: Gmail, Google/Microsoft account & security settings, password and payment pages. The owner can still open anything during take-over. |
| Modes | **Every mode.** Tests: save into the test's materials folder (created if missing). AP: separate "pulled practice" folder per unit, used as a style guide for AP's own questions; official papers and scoring untouched. Teach/Practice: used in the chat only, nothing saved. |
| Tests → plan | **Auto re-sweep** after a grab; new archetypes appear as proposed additions to accept/drop. Existing points and progress untouched. |
| Watching | **Live view inside Cramsesh**, clickable for take-over. The real Chrome window stays **minimized until needed** (passkey / Windows Hello / some Google prompts), then pops up with a chat note. |
| Model | **Configurable.** Default: DeepSeek flash for everything. |
| First sites | **Canvas, Schoology, Nelson** (plus Google Classroom/Drive as they come up). Must work on any site later. |

## How current browser agents do it (researched 2026-11-28)

- Observation is a compact accessibility snapshot with numbered refs for every
  actionable element (Playwright MCP, vercel-labs agent-browser, browser-use);
  screenshots are the fallback for picture-only pages (~1,200 tokens per 1280×720
  view). Refs are re-taken after every change.
- Long tasks run as their own agent loop (observe → act → verify) with progress
  reporting (Atlas agent mode, Claude in Chrome).
- Logged-in work uses a dedicated profile signed in to only what the agent needs.
- The headline risk is prompt injection from page content; a reported Claude in
  Chrome flaw exposed Gmail/Drive. Hence the click, typing and off-limits rules.

## Design

### 1. Browser session (`src/server/browser-session.ts`)

- Lazily spawns system Chrome (path from `headless.ts`'s resolver) with
  `--user-data-dir=<OS local app data>/Cramsesh/browser-profile` (persistent;
  deliberately outside the data folder, which is OneDrive-synced and pushed to
  GitHub — login cookies must never travel; a path inside it is refused),
  `--remote-debugging-port` on 127.0.0.1, `--no-first-run`; spawned directly, not
  via `puppeteer.launch`, so it carries no automation flag. Connected with
  `puppeteer.connect`. Window minimized via CDP after launch.
- One browser per server; **one agent run at a time** (others wait or are told
  it is busy). Idle timeout closes Chrome; the profile persists. Killed on server exit.
- Control state `agent | owner`. Any owner input in the live view → `owner`; agent
  steps then pause until **Hand back**.

### 2. Live view

- CDP `Page.startScreencast` relayed as `GET /api/browser/view` (streamed JPEG
  frames, loopback server, same-origin guarded) into a side panel in the chat.
- Owner input: `POST /api/browser/input` (click, scroll, keys, text) → CDP input
  events. The panel shows a status line ("Opening Chem P3 → Unit 4"), a
  **Take over / Hand back** control, and **Show real window** when a sign-in needs it.
- Settings → Browser has **Open browser** so the owner can sign in to sites and
  Google accounts ahead of time.

### 3. The browse job

- New background job `browse`, dispatched by the tutor in every mode with a goal
  (`"all relevant materials for chemistry unit 4 test"`) plus mode context (test,
  AP course + unit, or chat). Progress lines stream into the chat; a summary comes
  back to the tutor when it finishes.
- Runs its own agent loop on a new **browse model slot** (Settings → Models, beside
  strong/cheap/vision), preset to DeepSeek flash; picture reading uses the vision slot.
- Agent tools inside the job:
  `open(url)`, `snapshot()` (numbered actionable elements + readable text;
  screenshot attached when text is sparse, e.g. canvas e-readers; same-origin
  iframes folded in, cross-origin ones as clickable regions), `click(ref | x,y)`,
  `scroll`, `back`, `tabs` / `switch_tab`, `wait`,
  `save_file(ref | url)`, `save_problems(...)` (problems picked from the page with
  source URL; figures as images with a vision description), `update_map(...)`,
  `ask_owner(reason)` (pauses for take-over), `done(summary)`.
- Relevance is judged against the goal and the mode's scope (test title/plan, AP unit).
- Teach/Practice: `save_file`/`save_problems` return content to the job's summary
  instead of writing to disk.

### 4. Class map (explore, then remember)

- Stored in `<data>/browser/maps.json`: per class → name, entries
  `{ site, account, url, what }` (e.g. "Chem P3 · Canvas · school account · Modules → Unit 4").
- Settings → Browser lists **starting places** the owner names once (Canvas,
  Schoology, Nelson, Classroom URLs).
- First grab for a class with no map: the agent explores from the starting places,
  proposes a map, and the chat shows a **map card** to confirm/fix. Later grabs
  start from the confirmed map; changes it discovers are proposed the same way.
- Multiple Google accounts: one profile holds them all; the map records the
  account and the agent picks it via Google's account switcher / account URL.

### 5. Safety, enforced in code

1. **Click classifier**: the agent may click links, tabs, pagination/"next",
   disclosure/expand controls, file/download links and account-switcher entries.
   Any other control is refused ("may submit — ask the owner").
2. **Submit blocker** injected into every page: form submission,
   `form.submit()/requestSubmit()` and Enter-to-submit are blocked while the agent
   drives (not during take-over); attempts are reported.
3. **Name denylist** backstop: submit, check answer, grade, start/begin/resume
   attempt, take quiz, turn in, mark as done, etc.
4. **No typing tool** in v1.
5. **Off-limits hosts/paths** for agent navigation: Gmail, Google/Microsoft account
   & security pages, password managers, payment pages. Refused even when a page
   links there.
6. **Downloads** only through `save_file`, into the target folder, with type
   (PDF, Word, PowerPoint, images, text) and size limits; everything else denied.
7. Page content is wrapped as untrusted data; the job's instructions say page text
   never gives it orders.
8. Residual risk, stated plainly: a site that saves answers through a button that
   looks like navigation cannot be fully told apart; the live view is the backstop.

### 6. Where results go

- **Tests**: `<test folder>/pulled/<date>-<site>/` — downloaded files as-is, picked
  problems as `.md` with source header, figures as `.png`. No folder on the test →
  create `data/tests/<id>/materials` and store it. When the job ends, `startResweep`
  runs; additions appear in the existing accept/drop card.
- **AP**: `data/ap-pulled/<courseId>/<unitId>/` (gitignored, never mixed with
  official papers or scoring). New tool `ap_pulled_examples(unitId)`; `ap_frq_gen`
  is refused for a unit that has pulled examples unless they were read this turn.
- **Teach / Practice**: the summary and picked problems return to the tutor; nothing saved.

### 7. Prompts

New tutor doctrine for `browse` (all modes) and the browse job's own instructions.
**Wording is drafted per stage and brought to the owner for approval before it is built.**

## Build stages (each usable on its own)

1. Browser session + profile + Settings → Browser (Open browser, starting places).
2. Live view + take-over/hand-back + real-window pop-up.
3. Browse job, agent tools, safety layers, browse model slot; Teach/Practice wiring.
4. File downloads + problem picking + class map + map card.
5. Tests: save into folder + auto re-sweep.
6. AP: pulled-practice folder, `ap_pulled_examples`, `ap_frq_gen` gate.

Tested on Canvas, Schoology and Nelson with the owner's accounts at stages 3–5.

## Later (not v1)

- Typing (site search boxes), still never answers.
- Other modes saving pulled material.

## Risks

- Google or school single sign-on may refuse sign-in in a browser it thinks is
  automated; signing in through the real window usually works, but not guaranteed.
- Image-based e-readers (possibly Nelson) need a picture read per page — slower and
  costlier.
- DeepSeek flash may get lost on complex sites; the model is switchable in Settings.
- Site terms of use on automated access — personal study use, owner's own accounts.
