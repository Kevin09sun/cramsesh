# Browser agent — stage 1: own Chrome, sign-in, browser settings

Design: `docs/specs/2026-11-28-browser-agent-design.md` (approved 2026-11-28).

## Goal

The owner opens Cramsesh's own Chrome from Settings → Browser, signs in to class
sites and Google accounts, closes it, opens it again later and is still signed in.
They can list their starting places (Canvas, Schoology, Nelson …) and open each
one from Settings. No agent yet.

## Decisions taken in this stage (builder calls)

- **Profile outside the data folder.** `data/` sits in OneDrive and is pushed to
  a GitHub repo; a Chrome profile holds login cookies. The profile lives in the
  OS's local app-data folder (`%LOCALAPPDATA%\Cramsesh\browser-profile` on
  Windows, `~/Library/Application Support/Cramsesh/browser-profile` on macOS,
  `$XDG_DATA_HOME/cramsesh/browser-profile` or `~/.local/share/...` elsewhere),
  overridable by `LH_BROWSER_PROFILE_DIR`. A path inside the data folder is
  refused in code.
- **Spawned, not `puppeteer.launch`**: system Chrome with `--user-data-dir`,
  `--remote-debugging-port=0` (Chrome writes the port to `DevToolsActivePort`
  in the profile), `--no-first-run`, `--no-default-browser-check`; connected with
  `puppeteer.connect`. No automation flag.
- **Survives server restarts**: if a Chrome from an earlier server run still
  holds the profile, its `DevToolsActivePort` endpoint is reused instead of
  starting a second one.
- Stage 1 shows the real window normally (the live view and minimized mode come
  in stage 2). The server never closes Chrome on exit: the window is the
  owner's, and the next server run reuses it.

## Changes

1. `src/server/browser-session.ts` — profile dir, Chrome args, port file parse,
   `browserDriver()` with `status()`, `open(url?)`, `close()`;
   `setBrowserDriverForTests` seam. Exported from `src/server/index.ts`.
2. Settings `browser` section: `{ startingPlaces?: { name, url }[] }`
   (≤ 20 places; name 1–60 chars; http/https URL without credentials, ≤ 2048).
   `src/core/settings.ts` (type + sanitizer), `src/server/settings-body.ts`
   (parser + `SETTINGS_SECTIONS`), `components/settings-signal.ts`.
3. Routes: `GET /api/browser` (status), `POST /api/browser/open` (`{ url? }`),
   `POST /api/browser/close`; mutations same-origin guarded.
4. UI: Settings dialog gains **Browser** (after Agent): status + Open/Close
   browser, starting places list (open, remove, add).
5. `.gitignore` unaffected (profile is outside the repo and data folder).

## Done when

- Typecheck and lint clean; new tests pass (profile path rules, args, port
  parse, settings parse/sanitize, routes: same-origin refusal, bad URL 400,
  open/close via the launcher seam).
- Hand check on this PC: open from Settings, sign in to a site, close, reopen
  → still signed in; open a starting place; restart the server while Chrome is
  open → status still shows it open and Open reuses it; both themes, narrow width.
