# Browser agent — stage 2: live view and take-over

Design: `docs/specs/2026-11-28-browser-agent-design.md` §2. Owner choice
(2026-11-28): the live view is a **side panel** on the right of any page,
opened from a new **Browser** door in the sidebar or from Settings → Browser.

## Goal

The owner sees Cramsesh's Chrome live inside the app and uses it there: click,
scroll, type, paste, switch/open/close tabs, back/forward/reload, type an
address, answer page dialogs. The real Chrome window stays out of sight and
comes forward only when asked ("Show real window") or when a passkey prompt
needs it.

## Decisions (builder calls, verified)

- **Parked off-screen, not minimized.** Measured on this PC: a minimized Chrome
  window produces 0 screencast frames; off-screen with
  `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding
  --disable-background-timer-throttling` gives ~10 fps.
- **Raw DevTools protocol, not puppeteer**, for the owner's browser: puppeteer's
  page objects send `Runtime.enable`, which sign-in pages can detect. A small
  CDP client (`src/server/cdp-client.ts`) talks to Chrome directly; nothing in
  this stage enables the Runtime domain.
- **Transport:** MJPEG over `GET /api/browser/view` into an `<img>`; actions via
  `POST /api/browser/act`; state changes ride the existing event bus
  (`browser-changed`) and the panel refetches `GET /api/browser`. The view is a
  same-origin read (Sec-Fetch-Site / desktop capability header).
- **Controller:** any owner input makes the owner the driver. The agent side
  (hand back) arrives with the agent in stage 3; the footer already shows who
  is driving.
- **Address field:** a full address is opened as is, a bare `name.tld` gets
  `https://`, anything else becomes a Google search (as in Chrome).

## Changes

1. `src/server/cdp-client.ts` (new), `src/server/browser-session.ts` (onto CDP;
   status with tabs/controller/window/dialog/needsWindow; frames; input; tabs;
   navigation; window show/hide; dialogs; passkey detection) — executor.
2. `src/core/browser.ts`: status fields, tab/dialog/input types, input parser.
   `src/core/events.ts`: `browser-changed`.
3. Routes: `app/api/browser/view`, `app/api/browser/act`;
   `sameOriginReadAuthorized` in `src/server/same-origin.ts`.
4. UI: `components/browser-panel.tsx` (provider, panel, door), wired in
   `components/sidebar.tsx` (AppShell + doors); Settings → Browser uses the
   shared status (no polling) and opens the panel.

## Done when

Typecheck, lint and tests pass; on this PC with real Chrome: open from the
door and from Settings, live picture moves, click/scroll/type work, tabs,
address bar, an `alert()` answered in the panel, show/hide real window,
close; light/dark; phone width (panel covers the screen).
