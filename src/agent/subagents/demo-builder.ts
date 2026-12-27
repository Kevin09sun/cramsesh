import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { serverExecute } from "../tool-execute.ts";
import type { PiEngine } from "../models.ts";
import { runSubagent } from "./pi-run.ts";
import type { DemoResult } from "../../core/contracts.ts";
import { getHeadless, type DemoRunResult, type HeadlessApi } from "./headless.ts";
import { healToolRecord } from "../tools/heal.ts";
import { applyExactEdits } from "./exact-edits.ts";

/**
 * The demo-builder sub-agent (vision §2 interactive demos + §2.5 "sub-agents
 * verify; they never one-shot"): given a brief it writes a self-contained
 * single-file HTML/JS demo that is TESTED HEADLESSLY on every write, and
 * fixes it until clean — before anything reaches the lesson. A test is part
 * of the write itself, fixes are exact replacements, and the run ends on the
 * first clean test: model round trips and rewrites are what a build's time
 * goes on, never the browser.
 *
 * Shape: a tool loop with two executable tools (write_demo / edit_demo) —
 * the engine is injectable (tests use a scripted faux engine) and the headless
 * API is injectable (tests use a fake; production uses the app's own
 * Chromium browser service, system Chrome as fallback).
 *
 * Failure semantics (decided in the W6 brief): `tested: true` means "the
 * verify loop ran"; on failure the result is { title, html: "", tested: true,
 * notes: "FAILED: <reason>" } — the card renders the failure note, no iframe.
 * The job wrapper treats html === "" as failure and marks the job error.
 */

export interface DemoBuilderInput {
	title: string;
	brief: string;
}

export interface DemoBuilderOptions {
	/** Test seam: scripted engine; production uses the demoBuilder role. */
	engine?: PiEngine;
	headless?: HeadlessApi;
	/** Max agent steps (each is one write or fix, tested). Default 10. */
	maxSteps?: number;
	/** Live activity-line callback (updates the job record). */
	onActivity?: (line: string) => void;
	/** Kills the run mid-model-call (2026-09 real-kill abort semantics). */
	abortSignal?: AbortSignal;
	/** Money channel: one call per agent step, folded into JobRecord.usage. */
	onUsage?: (usage: Usage) => void;
	/** Debug: raw provider-event recording key (LH_PROVIDER_EVENTS=1). */
	chatId?: string;
}

const INSTRUCTIONS = `You are a demo builder — a specialist sub-agent inside a learning application. You
receive a brief for ONE interactive teaching instrument and deliver a single self-contained HTML document
that runs it. You never see the lesson; the brief is everything you know.

Runtime contract (the document runs in a sandboxed iframe, sandbox="allow-scripts", opaque origin):
- Single file. Vanilla JS + Canvas 2D or SVG. CDN imports (e.g. a plotting or math library) are allowed
  when they genuinely help — but prefer dependency-free; you own the failure if a CDN import fails.
- NO localStorage, sessionStorage, or document.cookie — the sandbox makes them throw.
- The parent sizes the iframe to the document height automatically; just build normal flowing layout.
  Make the demo fill the width and size its own height sensibly.

Build quality:
- The demo must directly serve the brief: every control named in the brief must exist and do the thing.
- Controls need labels; sliders/inputs need current-value readouts. A learner should operate it unguided.
- Smooth enough interaction; requestAnimationFrame for animation, not setInterval when it matters.
- Dark-mode neutral: pick a clean light background for the demo area so it reads on any card.

THE HOUSE RULE — never deliver untested. Both tools test the document as part of the call: it is loaded in a
headless browser for ~2s, and console errors, uncaught errors, failed requests and your probe are reported back.
1. Call write_demo with the complete HTML document, a probe, and your notes for the teacher.
   The probe is ONE JS expression that is exactly true only when the demo does what the brief says: drive the
   controls (set a slider's value and dispatch its input event, click a button), then compare the readouts with
   values you worked out from the brief. Put every check into that one expression.
2. If the test reports a problem, fix it with edit_demo — all fixes in one call. Use write_demo again only when
   most of the document must change.
3. A clean test with a true probe delivers the demo and ends your work.

The notes are 1-3 finished sentences for the TEACHER (what the demo shows, its controls, what to try) — never the HTML.`;

interface BuilderState {
	html: string | null;
	probe: string;
	notes: string;
	/** The html that the last test ran on (null = never tested). */
	testedHtml: string | null;
	lastResult: DemoRunResult | null;
}

const writeDemoInput = Type.Object({
	html: Type.String({ description: "The complete HTML document: <!doctype html>…</html>, all JS inline." }),
	probe: Type.String({
		description: "One JS expression, exactly true only when the demo behaves as the brief says. Evaluated in the page after it settles.",
	}),
	notes: Type.String({ description: "1-3 finished sentences for the teacher: what the demo shows, its controls, what to try." }),
});

const editDemoInput = Type.Object({
	edits: Type.Array(
		Type.Object({
			old_text: Type.String({ description: "The exact text to replace — must appear exactly once in the current document." }),
			new_text: Type.String({ description: "The replacement text." }),
		}),
		{ description: "Every fix, applied in order. Empty when only the probe was wrong." },
	),
	probe: Type.Optional(Type.String({ description: "A corrected probe, when the probe itself was wrong." })),
	notes: Type.Optional(Type.String({ description: "Corrected notes, when the fix changes what they say." })),
});

/** The demo is deliverable as it stands: this exact html ran clean and its
 *  probe held. */
function passed(state: BuilderState): boolean {
	return state.testedHtml !== null && state.testedHtml === state.html && state.lastResult?.ok === true && state.lastResult.probeResult === true;
}

export function createDemoBuilderTools(
	state: BuilderState,
	headless: HeadlessApi,
	onActivity?: (line: string) => void,
): Record<string, AgentTool<any>> {
	const test = async (): Promise<string> => {
		onActivity?.("testing");
		const html = state.html!;
		let result: DemoRunResult;
		try {
			result = await headless.runDemo(html, { probe: state.probe });
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			onActivity?.("test: browser error");
			return `HEADLESS ERROR (calling again may help): ${msg}`;
		}
		state.testedHtml = html;
		state.lastResult = result;
		onActivity?.(!result.ok ? `test: ${summarizeCounts(result)}` : passed(state) ? "test: clean" : "test: probe not true");
		return formatRunResult(result);
	};
	return healToolRecord({
		write_demo: {
			name: "write_demo",
			label: "write_demo",
			description: "Write the complete self-contained HTML document for the demo (overwrites any previous version) and test it.",
			parameters: writeDemoInput,
			executionMode: "sequential", // both tools change and test the one document
			execute: serverExecute("write_demo", writeDemoInput, async ({ html, probe, notes }) => {
				if (!html || html.trim().length === 0) return "ERROR: empty document — write the full HTML.";
				state.html = html;
				state.probe = probe;
				state.notes = notes;
				onActivity?.(`write_demo: ${(html.length / 1024).toFixed(1)} KB`);
				return test();
			}),
		},
		edit_demo: {
			name: "edit_demo",
			label: "edit_demo",
			description: "Apply exact replacements to the current document (or correct the probe) and test it again.",
			parameters: editDemoInput,
			executionMode: "sequential",
			execute: serverExecute("edit_demo", editDemoInput, async ({ edits, probe, notes }) => {
				if (!state.html) return "ERROR: nothing to edit — call write_demo first.";
				const edited = applyExactEdits(state.html, edits);
				if (!edited.ok) return `ERROR: ${edited.error}`;
				state.html = edited.text;
				if (probe !== undefined) state.probe = probe;
				if (notes !== undefined) state.notes = notes;
				onActivity?.("edit_demo: applied");
				return test();
			}),
		},
	});
}

function summarizeCounts(result: DemoRunResult): string {
	const counts = [
		result.consoleErrors.length > 0 ? `${result.consoleErrors.length} console error${result.consoleErrors.length === 1 ? "" : "s"}` : null,
		result.pageErrors.length > 0 ? `${result.pageErrors.length} page error${result.pageErrors.length === 1 ? "" : "s"}` : null,
		result.failedRequests.length > 0 ? `${result.failedRequests.length} failed request${result.failedRequests.length === 1 ? "" : "s"}` : null,
	].filter(Boolean);
	return counts.length > 0 ? counts.join(", ") : "ok";
}

function formatRunResult(result: DemoRunResult): string {
	if (result.ok) {
		if (result.probeResult === true) return "PASSED: no errors, and the probe is true.";
		return `The page ran without errors, but the probe returned ${JSON.stringify(result.probeResult) ?? "undefined"}, not true. ` +
			"Work out whether the demo or the probe is wrong and fix that with edit_demo.";
	}
	const sections: string[] = [`FAILED: ${summarizeCounts(result)}.`];
	if (result.consoleErrors.length > 0)
		sections.push(`Console errors:\n${result.consoleErrors.slice(0, 10).map((e) => `- ${e}`).join("\n")}`);
	if (result.pageErrors.length > 0)
		sections.push(`Uncaught errors:\n${result.pageErrors.slice(0, 10).map((e) => `- ${e}`).join("\n")}`);
	if (result.failedRequests.length > 0)
		sections.push(`Failed requests:\n${result.failedRequests.slice(0, 10).map((r) => `- ${r}`).join("\n")}`);
	sections.push("Fix these with edit_demo.");
	return sections.join("\n");
}

/** Short summary of a run for failure notes. */
function failureSummary(result: DemoRunResult | null): string {
	if (!result) return "never tested";
	const details = [...result.consoleErrors, ...result.pageErrors, ...result.failedRequests].slice(0, 5);
	return details.length > 0 ? `${summarizeCounts(result)} — ${details.join(" | ")}` : summarizeCounts(result);
}

export async function runDemoBuilder(input: DemoBuilderInput, opts: DemoBuilderOptions = {}): Promise<DemoResult> {
	const headless = opts.headless ?? getHeadless();
	const title = input.title.trim() || "Interactive demo";
	const brief = input.brief.trim() || "(no brief)";
	const notes = (text: string) => (text.trim() ? text.trim() : undefined);

	const reason = headless.unavailableReason();
	if (reason) {
		return { title, html: "", tested: true, notes: `FAILED: ${reason}` };
	}

	const state: BuilderState = { html: null, probe: "", notes: "", testedHtml: null, lastResult: null };

	const prompt = [
		`Demo title: ${title}`,
		`Brief (all you know about the lesson — this comes from the teacher, verbatim):`,
		brief,
		"",
		"Build the demo.",
	].join("\n");

	let finalText = "";
	try {
		const result = await runSubagent(Object.values(createDemoBuilderTools(state, headless, opts.onActivity)), {
			role: "demoBuilder",
			engine: opts.engine,
			systemPrompt: INSTRUCTIONS,
			prompt,
			maxTurns: opts.maxSteps ?? 10,
			shouldStop: () => passed(state),
			abortSignal: opts.abortSignal,
			onUsage: (usage) => opts.onUsage?.(usage),
			onToolStart: (toolName) => opts.onActivity?.(toolName),
			chatId: opts.chatId,
		});
		finalText = result.text;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { title, html: "", tested: true, notes: `FAILED: the builder crashed — ${msg}` };
	}

	// The model produced nothing.
	if (!state.html) {
		return {
			title,
			html: "",
			tested: true,
			notes: `FAILED: the builder never wrote a demo.${finalText ? ` (${finalText.slice(0, 300)})` : ""}`,
		};
	}

	// The verify gate: the delivered html must have a clean headless run —
	// even when the model claims success after a failed or crashed test.
	if (state.testedHtml !== state.html || !state.lastResult?.ok) {
		opts.onActivity?.("final verification");
		let verify: DemoRunResult;
		try {
			// Without the probe: a probe that throws must not sink a page that runs.
			verify = await headless.runDemo(state.html);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return { title, html: "", tested: true, notes: `FAILED: final verification crashed — ${msg}` };
		}
		state.lastResult = verify;
		if (!verify.ok) {
			return {
				title,
				html: "",
				tested: true,
				notes: `FAILED: the demo never passed headless verification (${failureSummary(verify)}).`,
			};
		}
	}

	// A page without errors is delivered even when its probe never held (the
	// probe may be the wrong one), but the teacher must know.
	const unproven = state.lastResult?.probeResult === true ? "" : " The builder's own check of the behaviour did not pass: try it before relying on it.";
	return { title, html: state.html, tested: true, notes: notes(`${state.notes}${unproven}`) };
}
