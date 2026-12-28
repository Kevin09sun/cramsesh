/**
 * THE SERVER-SIDE SURFACE — the only src module (besides the core barrel)
 * that app/ may import. Route handlers and server components come through
 * here; nothing under app/ touches src/store or src/agent directly.
 */

export * from "./chat-handler.ts";
export * from "./events-stream.ts";
export * from "./chats.ts";
export * from "./graph.ts";
export * from "./source-organization.ts";
export * from "./source-deletion.ts";
export { NotesImportError } from "../agent/subagents/extraction.ts";
export { convertPdf } from "../agent/subagents/pdf-ops.ts";
export { joinPages } from "../agent/subagents/pdf-markdown.ts";
export * from "./commit-positions.ts";
export * from "./jobs.ts";
export * from "./stores.ts";
// Test material sweep (2026-11-20): the settings-resolved reader/extractor/
// merger engines and the re-sweep launch seam behind the browser route.
export * from "./sweep-engines.ts";
// The revision sheet's background build (issue #15): launch, stale-build
// close and the model gate behind the cheat-sheet route.
export * from "./cheat-sheet.ts";
// The test-folder route reuses the sweep tool's folder validation verbatim.
export { resolveSweepFolder } from "../agent/tools/sweep-folder.ts";
// Official AP papers live outside the synced data repo (data/ap-papers/<courseId>/).
export * from "./ap-papers.ts";
// Page images are rendered once into the same local tree's pages/ folder.
export * from "./ap-pages.ts";
// A finished drawing job's SVG, served read-only as a figure PNG.
export * from "./ap-figures.ts";
export { readRenderSettings, writeRenderSettings } from "../store/render-settings.ts";
// The settings record + prompt overrides (settings-storage wave, 2026-09-19).
// The *Record aliases keep the app/api/settings routes explicit about which
// seam they touch (the raw record, not the chat-section convenience view).
export {
	readSettings as readSettingsRecord,
	writeSettings as writeSettingsRecord,
	settingsStore,
} from "../store/settings.ts";
export { promptOverrides } from "../store/prompt-overrides.ts";
export { isValidSegmentPath } from "../core/prompt-segments.ts";
// The canonical segment discovery/resolution lives in the agent layer
// (composition is an agent concern); the barrel re-exports it for the
// routes — server→agent is the lawful direction (chat-handler precedent).
export { effectivePromptSegments, allSegmentPaths, readPromptOverride } from "../agent/prompt-segments.ts";

// The auth/keys composition (auth-keys wave, 2026-09-19): the curated
// key catalog + the env-reflecting store behind GET/PUT/DELETE /api/keys.
// Importing this module runs the idempotent boot fill-gap — every consumer
// keeps its plain process.env reads (that seam is the point).
export * from "./keys.ts";
export * from "./search.ts";
export { authStore } from "../store/auth.ts";
export * from "./settings-body.ts";
export { fileAccessConfigurationError } from "./file-access.ts";
export * from "./turn-liveness.ts";
// Speed tests: timed prompt-to-plan runs of the test-prep flow.
export * from "./speed-tests.ts";
export * from "./turn-runs.ts";
export * from "./dismissal-park.ts";
export * from "./compaction.ts";
export { sideChats, createSideChatService, sideAnswerRunning, type SideChatService, type SideChatDeps, type SideStreamEvent } from "./side-chat.ts";
export { runPiTurn, piTurnResponse, type PiTurnHandle, type PiTurnSpec } from "./pi/ui-stream.ts";
export * from "./observability.ts";
export * from "./model-catalog.ts";
export { subscriptionControlsResponse, subscriptionBrowserResponse } from "./web-subscription-http.ts";
export { loopbackHostAuthorized, sameOriginAuthorized, sameOriginReadAuthorized } from "./same-origin.ts";
export { scratchPageResponse, uploadResponse } from "./uploads.ts";
export { startSync, syncAct, syncStatus } from "./sync.ts";
export { applyPhoneAccess, phoneAccessEnabled, phoneAccessStatus, type PhoneAccessStatus } from "./phone-access.ts";
export {
	BrowserUnavailableError,
	browserDriver,
	setBrowserDriverForTests,
	type BrowserDriver,
} from "./browser-session.ts";
// Where each class's materials live (browser agent stage 4): the store behind
// GET/POST/DELETE /api/browser/maps.
export * from "../store/browser-maps.ts";
export { sessionCost } from "./pricing.ts";
export { claudeCodeInstallationResponse } from "./claude-code.ts";
export { chatTokens } from "./session-tokens.ts";
export { nativePathPickerResponse } from "./native-path-picker.ts";
export { browseSavingInto } from "./browse-targets.ts";
export { moveRefusal, moveTestFiles } from "./test-folder.ts";
// The custom endpoint module (registers into piModels() + probes for models).
// No import side effects; the boot sync lives in stores.ts.
export * from "./custom-provider.ts";
export { customProviderGet, customProviderMutation } from "./custom-provider-http.ts";
