/**
 * THE CORE PUBLIC API — the only module the shell (app/, components/) may
 * import. Everything exported here is browser-safe: pure logic + types,
 * no node builtins, no fs, no network.
 *
 * Server-side surfaces (chat streaming, store reads) live behind
 * src/server's barrel instead — the import law (eslint.config.mjs):
 *
 *   components/**  →  "@/src/core"        (this barrel, ONLY)
 *   app/**         →  "@/src/core" + "@/src/server"
 *
 * Server-only core modules (core/graph.ts emission/derivation) are pure
 * but need storage ports passed in by a server caller, so they are
 * deliberately NOT re-exported here — the server imports them directly.
 * The storage PORT TYPES are types-only and browser-safe, hence re-exported.
 */

export * from "./contracts.ts";
export { embedLearnerImage } from "./learner-image-svg.ts";
export { svgImageSource } from "./svg-image-source.ts";
export * from "./ports.ts";
export * from "./chains.ts";
export * from "./source-organization.ts";
export * from "./source-selection.ts";
export * from "./source-label.ts";
export * from "./render-settings.ts";

export * from "./question-core.ts";
// The event bus (push architecture, 2026-10-02): vocabulary + emit/subscribe
// for every layer; the browser shell consumes the types + the runtime names
// through this barrel (shell law: pure core via @/src/core only).
export * from "./events.ts";
// clusters.ts (Louvain) is deliberately NOT re-exported: nothing in the
// shell runs community detection — the snapshot carries the partition
// from the server. Keeping it out keeps the heavy clustering deps out of the
// client bundle (verified 2026-09-13: chunks contained it while this
// line existed). Same logic as layout-settle.ts below.
export * from "./layout.ts";
export * from "./plan-tree.ts";
export * from "./phases.ts";
export * from "./pending.ts";
export * from "./prompt-segments.ts";
export * from "./math-delims.ts";
// Wave B (owner-approved 2026-09-26): the native record (LhMessage), the
// and the input-events contract — all
// pure logic, browser-safe.
export * from "./native-messages.ts";
export * from "./question-ahead.ts";
export * from "./compaction.ts";
export * from "./input-events.ts";
export * from "./side-chat.ts";
export { parseFilePaths, quoteFilePath, filePathLabel, isDirectoryReference, directoryReferencePath } from "./file-paths.ts";
export type { FilePathPart } from "./file-paths.ts";
// Wave D (owner-approved 2026-09-26): the client view model — the grouping
// canon (one continuous assistant document, step separators) ported from
// the deleted server projection to the client side. Pure, browser-safe.
export * from "./view.ts";
export * from "./client-record.ts";
export * from "./tool-parts.ts";
export * from "./answer-presentation.ts";
export * from "./prices.ts";
export * from "./session-tokens.ts";
export * from "./context-usage.ts";
export type { ChatGPTStatus, ChatGPTControlBridge } from "./contracts/chatgpt.ts";
export { NATIVE_SUBSCRIPTIONS } from "./contracts/subscriptions.ts";
export type { NativeSubscriptionProviderId, NativeSubscriptionLogicalId, NativeSubscriptionStatus, NativeSubscriptionSnapshot, NativeSubscriptionScope, NativeSubscriptionControlBridge, SubscriptionInteraction, SubscriptionPrompt } from "./contracts/subscriptions.ts";
export * from "./cost-summary.ts";
export * from "./free-tier.ts";
export { CLAUDE_CODE_PROVIDER, CLAUDE_CODE_MINIMUM_VERSION, type ClaudeCodeStatus } from "./contracts/claude-code.ts";
export type { PhoneAccessStatus } from "./contracts/phone-access.ts";
export type { SyncAction, SyncStatus } from "./contracts/sync.ts";
export * from "./fuzzy.ts";
// settings.ts + settings-resolution.ts (settings-storage wave, 2026-09-19):
// the user-settings record's shape/sanitizer (pure) and its fully-resolved
// view. Browser-safe — the Wave-4 panel imports these directly.
export * from "./settings.ts";
export * from "./browser.ts";
export * from "./file-access.ts";
export * from "./dictation.ts";
// graph-deletion.ts (wave 6): the whole module is PURE but storage-port
// driven — the deletion RUNS server-side only. The shell needs exactly one
// two type-only things from it: the ChatDeleteMode union (the delete
// dialog's two-option design + the DELETE query param) and the stats
// shape its success line describes, hence this type-only re-export.
export type { ChatDeleteMode, ChatDeletionStats } from "./graph-deletion.ts";
export * from "./settings-resolution.ts";
export * from "./search.ts"; // search port (search wave, 2026-09-20)
export * from "./session-find.ts";
export * from "./session-navigation.ts";
// study-sessions.ts (2026-11-17): whether a chat is a Test prep / AP session
// and which test/course box it belongs to (sidebar hiding, box session lists,
// graph grouping). Browser-safe.
export * from "./study-sessions.ts";
// study-time.ts (issue #16, 2026-11-27): the session clock's pure rules —
// day keys, chunk validation, the per-day merge, the tracker's calendar
// grid and its intensity steps. Browser-safe (the clock hook and the
// tracker page both code against these).
export * from "./study-time.ts";
// auth-keys.ts (auth-keys wave, 2026-09-19): the curated key catalog +
// shape rules + masking — pure, browser-safe (the auth page binds to the
// /api/keys routes built on it).
export * from "./auth-keys.ts";
// keyboard.ts: the shortcut registry + binding normalization (pure, browser-safe).
export * from "./keyboard.ts";
export * from "./coverage.ts";
// session-markdown.ts (2026-09-27 engine; first consumer 2026-10-06): the
// ONE session→markdown formatter — the extractor's view and the user-facing
// export share it. Pure, browser-safe.
export * from "./session-markdown.ts";
// test-prep.ts: the Test prep session type's pure core — statuses, readiness,
// question order and plan merging (browser-safe; the shell's readiness view
// binds to these types).
export * from "./test-prep.ts";
// The revision sheet derived from a confirmed plan (issue #15): types,
// assembly and the plan-only fallback — pure and browser-safe.
export * from "./cheat-sheet.ts";
// plan-timeline.ts: where the time from a test-prep prompt to its plan went
// (the speed-test pages and `npm run timing`) — pure.
export * from "./plan-timeline.ts";
// ap.ts: the AP session type's pure core — the course record's document
// manifest, a sitting's scope/kind and label, and the scoped queue built on
// test-prep's rules (browser-safe).
export * from "./ap.ts";
// session-topics.ts: a practice session's topics for the plan card
// (browser-safe).
export * from "./session-topics.ts";
// ap-frq.ts: the AP real free-response core — the synced question index and
// its structural check, scoring an attempt by rubric point, and which
// released questions a sitting may ask (browser-safe).
export * from "./ap-frq.ts";
