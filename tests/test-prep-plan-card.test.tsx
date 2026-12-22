/**
 * PlanReviewCard (test prep, 2026-11-10): the propose_plan artifact. It
 * renders the LATEST saved record (not the tool call's arguments), shows each
 * point's source so coverage is auditable, and confirming does exactly two
 * things: one PUT with the edited sections + confirm:true, then one learner
 * message "I've approved the plan." through the session's normal send path
 * (ChatActionsContext — the demo card's seam).
 *
 * tsx uses the CLASSIC JSX transform: React must be a resolvable global
 * before this module's JSX runs (the render-cards shim), and linkedom gives
 * createRoot a document (the chatgpt-ui shim).
 */

import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ChatActionsContext } from "../components/chat.tsx";
import { JobsContext } from "../components/jobs-context.ts";
import { PlanReviewCard } from "../components/test-prep/plan-review-card.tsx";
import { SweepMaterialsJobCard } from "../components/artifacts/dispatch-card.tsx";
import { SubagentSteerCard } from "../components/artifacts/steer-card.tsx";
import { buildSubagentSteer } from "../src/core/contracts.ts";
import { projectView } from "../src/core/view.ts";
import type { JobRecord, JobStatus, LhViewMessage, TestRecord } from "../src/core/index.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent,
	// Radix's Collapsible content (the Left out list) asks the browser for
	// computed styles and animation frames; linkedom has neither.
	getComputedStyle: () => ({ getPropertyValue: () => "" }),
	requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(Date.now()), 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	IS_REACT_ACT_ENVIRONMENT: true,
});

const originalFetch = globalThis.fetch;
let root: Root | undefined;
let host: HTMLDivElement | undefined;

async function unmount() {
	await act(async () => root?.unmount());
	host?.remove();
	root = undefined;
	host = undefined;
}

afterEach(async () => {
	await unmount();
	globalThis.fetch = originalFetch;
});

/** The view messages a mounted proposal card sees (the chat context). */
function proposalMessages(
	toolCallIds: string[],
	state: string = "output-available",
): LhViewMessage[] {
	return toolCallIds.map((toolCallId, index) => ({
		id: `message_${index + 1}`,
		role: "assistant",
		parts: [{ type: "tool-propose_plan", toolCallId, state }],
	}));
}

function record(overrides: Partial<TestRecord> = {}): TestRecord {
	return {
		id: "test_1",
		title: "Algebra",
		createdAt: "2026-11-10T12:00:00.000Z",
		updatedAt: "2026-11-10T12:00:00.000Z",
		planConfirmed: false,
		version: 1,
		sections: [
			{
				id: "section_1",
				title: "Section A",
				points: [
					{
						id: "point_1",
						text: "Point one",
						source: "outline.md",
						items: [{ id: "point_1-1", text: "Fact one", status: "unchecked", history: [] }],
						status: "unchecked",
						history: [],
					},
					{
						id: "point_2",
						text: "Point two",
						source: "slides 4-6",
						items: [{ id: "point_2-1", text: "Fact two", status: "unchecked", history: [] }],
						status: "unchecked",
						history: [],
					},
				],
			},
		],
		...overrides,
	};
}

/** Mounts the card against a mock API, returning the requests it saw. */
async function mount(
	initial: TestRecord,
	options: { toolCallId?: string; messages?: LhViewMessage[] } = {},
) {
	const toolCallId = options.toolCallId ?? "call_1";
	const messages = options.messages ?? proposalMessages([toolCallId]);
	const puts: Array<{ method: string; body: unknown }> = [];
	const sent: string[] = [];
	let planGets = 0;
	let current = initial;
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url === "/api/chats/chat_1?messages=none") return Response.json({ id: "chat_1", testId: initial.id });
		if (url === `/api/tests/${initial.id}/plan` && (init?.method ?? "GET") === "GET") {
			planGets++;
			return Response.json(current);
		}
		if (url === `/api/tests/${initial.id}/plan` && init?.method === "PUT") {
			const body = JSON.parse(String(init.body)) as {
				sections: TestRecord["sections"];
				confirm: boolean;
				leftOut?: TestRecord["leftOut"];
			};
			puts.push({ method: init.method, body });
			current = {
				...current,
				planConfirmed: body.confirm ? true : current.planConfirmed,
				sections: body.sections,
				...(body.leftOut === undefined ? {} : { leftOut: body.leftOut }),
			};
			return Response.json(current);
		}
		throw new Error(`unexpected request ${url}`);
	}) as typeof fetch;

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(
			<ChatActionsContext.Provider
				value={{
					chatId: "chat_1",
					messages,
					syncFromServer: async () => {},
					sendText: (text: string) => {
						sent.push(text);
					},
					openSetup: () => {},
				}}
			>
				<PlanReviewCard
					part={{
						type: "tool-propose_plan",
						state: "output-available",
						toolCallId,
						// Deliberately different from the record: the card must
						// render the saved plan, never the call arguments.
						input: {
							sections: [{ title: "From the call", points: [{ text: "Call text", source: "call.md", items: [{ text: "Call fact" }] }] }],
						},
					}}
				/>
			</ChatActionsContext.Provider>,
		);
	});
	return { puts, sent, planGets: () => planGets };
}

test("renders each saved point with its source, not the call arguments", async () => {
	await mount(record());

	const pointOne = document.querySelector<HTMLInputElement>('input[aria-label="Section 1, point 1"]');
	const pointTwo = document.querySelector<HTMLInputElement>('input[aria-label="Section 1, point 2"]');
	assert.equal(pointOne?.value, "Point one");
	assert.equal(pointTwo?.value, "Point two");
	const sources = [...document.querySelectorAll('[data-testid="plan-source"]')].map((node) => node.textContent);
	assert.deepEqual(sources, ["outline.md", "slides 4-6"], "every point's source is shown");
	assert.ok(
		document.querySelector('[data-testid="plan-source"]')?.classList.contains("text-muted-foreground"),
		"the source is provenance, in the muted register",
	);
	assert.doesNotMatch(document.body.textContent ?? "", /Call text/, "the tool call's stale draft never wins over the saved record");
	assert.notEqual(pointOne?.value, "Call text");
});

test("a point's questions stay folded behind their count", async () => {
	const base = record();
	const [first, second] = base.sections[0]!.points;
	const many = {
		...first!,
		items: Array.from({ length: 12 }, (_, index) => ({
			id: `point_1-${index + 1}`,
			text: `Fact ${index + 1}`,
			status: "unchecked" as const,
			history: [],
		})),
	};
	await mount({ ...base, sections: [{ ...base.sections[0]!, points: [many, second!] }] });

	const panels = document.querySelectorAll<HTMLDetailsElement>('details[data-testid="plan-items"]');
	assert.equal(panels.length, 2, "every point folds its checklist");
	assert.equal(panels[0]!.querySelector("summary")?.textContent?.trim(), "12 questions");
	assert.equal(panels[0]!.hasAttribute("open"), false, "the questions are folded by default");
	assert.equal(panels[1]!.querySelector("summary")?.textContent?.trim(), "1 question");
	assert.ok(
		![...document.querySelectorAll("button")].some((button) => button.textContent === "Add section"),
		"the plan is locked to its one section",
	);
});

test("the card's Approve sends one PUT with confirm:true carrying the ids, then one learner message", async () => {
	const { puts, sent } = await mount(record());

	const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
		button.textContent?.includes("Approve plan"),
	);
	assert.ok(confirm, "the card offers Approve plan");

	await act(async () => confirm!.click());

	assert.equal(puts.length, 1, "exactly one PUT");
	assert.equal(puts[0]!.method, "PUT");
	const body = puts[0]!.body as {
		confirm: boolean;
		sections: Array<{ id?: string; points: Array<{ id?: string }> }>;
	};
	assert.equal(body.confirm, true);
	assert.equal(body.sections[0]?.id, "section_1", "the editor carries the section id through");
	assert.deepEqual(
		body.sections[0]?.points.map((point) => point.id),
		["point_1", "point_2"],
		"the editor carries every point id through, so mergePlan keeps statuses",
	);
	assert.deepEqual(sent, ["I've approved the plan."], "exactly one learner message, after the PUT");
});

const scrolled: Element[] = [];
// linkedom has no layout: record what the card asks to bring into view.
(dom.window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = function (this: Element) {
	scrolled.push(this);
};

const approvalDialog = () => document.querySelector('[data-testid="plan-approval-dialog"]');

test("a plan waiting for approval opens the pop-up; Approve saves it and sends the one learner message", async () => {
	const { puts, sent } = await mount(record());

	const dialog = approvalDialog();
	assert.ok(dialog, "the pop-up opens over the chat");
	assert.match(dialog!.textContent ?? "", /Your plan is ready/);
	assert.match(dialog!.textContent ?? "", /Algebra/);
	assert.match(dialog!.textContent ?? "", /1 section · 2 points · 2 questions/);
	const rows = [...document.querySelectorAll('[data-testid="plan-approval-rows"] li')].map((row) => row.textContent);
	assert.deepEqual(rows, ["Point one1 question", "Point two1 question"], "each kind of question with its count");

	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="plan-approval-approve"]')!.click());

	assert.equal(puts.length, 1, "exactly one PUT");
	const body = puts[0]!.body as { confirm: boolean; sections: Array<{ points: Array<{ id?: string }> }> };
	assert.equal(body.confirm, true);
	assert.deepEqual(body.sections[0]?.points.map((point) => point.id), ["point_1", "point_2"], "ids carried through");
	assert.deepEqual(sent, ["I've approved the plan."]);
	assert.equal(approvalDialog(), null, "the pop-up closes once approved");
	assert.ok(document.querySelector('[data-testid="plan-confirmed"]'), "the card collapses to its approved summary");
});

test("Edit first closes the pop-up and brings the editable card into view, saving nothing", async () => {
	scrolled.length = 0;
	const { puts, sent } = await mount(record());

	await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="plan-approval-edit"]')!.click());

	assert.equal(approvalDialog(), null, "the pop-up is closed");
	assert.ok(document.querySelector('[data-testid="plan-editor"]'), "the plan stays editable on the card");
	assert.deepEqual(scrolled, [document.querySelector('[data-testid="plan-review-card"]')], "the card is scrolled into view");
	assert.equal(puts.length, 0);
	assert.deepEqual(sent, []);
});

test("Esc closes the pop-up and is claimed before the chat's Esc-to-stop", async () => {
	await mount(record());
	let reachedWindow = false;
	const onWindowKey = () => {
		reachedWindow = true;
	};
	window.addEventListener("keydown", onWindowKey);
	try {
		const escape = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(escape, "key", { value: "Escape" });
		await act(async () => {
			document.body.dispatchEvent(escape);
		});
	} finally {
		window.removeEventListener("keydown", onWindowKey);
	}
	assert.equal(approvalDialog(), null, "Esc closes it");
	assert.equal(reachedWindow, false, "the window-level Esc chain never sees it");
});

test("no pop-up for an approved plan or a superseded proposal", async () => {
	await mount(record({ planConfirmed: true }));
	assert.equal(approvalDialog(), null, "an approved plan asks for nothing");
	await unmount();

	await mount(record(), { toolCallId: "call_old", messages: proposalMessages(["call_old", "call_new"]) });
	assert.equal(approvalDialog(), null, "only the latest proposal can be approved");
	await unmount();

	await mount(
		record({ sweep: { status: "running", startedAt: "2026-11-10T12:00:00.000Z", fileHashes: {} } }),
	);
	assert.equal(approvalDialog(), null, "a re-sweep about to change the plan asks nothing yet");
	assert.ok(document.querySelector('[data-testid="plan-editor"]'), "the waiting plan stays on its card");
});

test("a confirmed plan collapses to a summary linking to the readiness page", async () => {
	await mount(record({ planConfirmed: true }));

	assert.ok(document.querySelector('[data-testid="plan-confirmed"]'), "confirmed summary renders");
	const link = document.querySelector<HTMLAnchorElement>('a[href="/tests/test_1"]');
	assert.ok(link, "the summary links to the readiness page");
	assert.match(document.body.textContent ?? "", /Plan approved/);
});

test("a confirmed plan also links to its cheat sheet", async () => {
	await mount(record({ planConfirmed: true }));

	const sheet = document.querySelector<HTMLAnchorElement>('[data-testid="plan-cheat-sheet-link"]');
	assert.ok(sheet, "the confirmed summary offers the sheet");
	assert.equal(sheet!.getAttribute("href"), "/tests/test_1/cheat-sheet");
	assert.match(sheet!.textContent ?? "", /Cheat sheet/);
});

test("only the latest propose_plan card offers the editor; an earlier proposal collapses", async () => {
	const messages = proposalMessages(["call_old", "call_new"]);

	await mount(record(), { toolCallId: "call_old", messages });
	assert.ok(document.querySelector('[data-testid="plan-superseded"]'), "the superseded part collapses");
	assert.equal(document.querySelector('[data-testid="plan-editor"]'), null, "no stale editor");
	assert.ok(
		![...document.querySelectorAll("button")].some((button) => button.textContent?.includes("Approve plan")),
		"a superseded proposal offers no Approve",
	);

	await unmount();

	await mount(record(), { toolCallId: "call_new", messages });
	assert.ok(document.querySelector('[data-testid="plan-editor"]'), "the latest part owns the editor");
	assert.equal(document.querySelector('[data-testid="plan-superseded"]'), null);
});

async function openLeftOut(): Promise<void> {
	const trigger = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
		button.textContent?.includes("Left out ("),
	);
	assert.ok(trigger, "the Left out header is a button");
	await act(async () => trigger!.click());
}

const LEFT_OUT: NonNullable<TestRecord["leftOut"]> = [
	{
		id: "lo_1",
		text: "Glossary of terms",
		reason: "reference, not tested",
		source: "ch1.pdf",
		suggestedSection: "Section A",
	},
	{
		id: "lo_2",
		text: "Extra practice",
		reason: "duplicate",
		source: "ch2.pdf",
	},
];

test("shows the sweep's coverage line above the editor", async () => {
	await mount(
		record({
			sweep: {
				status: "done",
				startedAt: "2026-11-10T12:00:00.000Z",
				fileHashes: {},
				coverage: {
					files: 3,
					pages: 120,
					visionPages: 4,
					unsupported: [],
					unreadable: [],
					empty: [],
					removed: [],
				},
			},
		}),
	);

	const line = document.querySelector('[data-testid="coverage-line"]');
	assert.ok(line, "the coverage line renders");
	assert.match(
		line!.textContent ?? "",
		/Read 3 files · 120 pages \(4 looked at by vision\)/,
		"it uses the shared coverageLine wording",
	);
});

test("a file the sweep could not read gets the plain warning in the chat card too", async () => {
	await mount(
		record({
			sweep: {
				status: "done",
				startedAt: "2026-11-10T12:00:00.000Z",
				fileHashes: {},
				coverage: {
					files: 3,
					pages: 120,
					visionPages: 4,
					unsupported: ["pulled/2026-12-16/SBI4U 4.0 Photosynthesis Notes.doc"],
					unreadable: [],
					empty: [],
					removed: [],
				},
			},
		}),
	);

	const warning = document.querySelector('[data-testid="coverage-warning"]');
	assert.ok(warning, "the card warns about the unread file");
	assert.match(warning!.textContent ?? "", /1 file wasn't read: SBI4U 4\.0 Photosynthesis Notes\.doc/);
	assert.match(warning!.textContent ?? "", /\.docx or PDF/);
	assert.ok(
		!(document.querySelector('[data-testid="coverage-line"]')?.textContent ?? "").includes("SBI4U"),
		"the grey audit line does not repeat the warning",
	);
});

test("Left out is collapsed with its count", async () => {
	await mount(record({ leftOut: LEFT_OUT }));

	assert.match(document.body.textContent ?? "", /Left out \(2\)/, "the header carries the count");
	assert.equal(
		document.querySelector('[data-testid="promote-left-out"]'),
		null,
		"collapsed by default — no rows yet",
	);
	assert.doesNotMatch(document.body.textContent ?? "", /Glossary of terms/);

	await openLeftOut();

	const text = document.body.textContent ?? "";
	assert.match(text, /Glossary of terms/);
	assert.match(text, /reference, not tested/, "each row shows its reason");
	assert.match(text, /ch1\.pdf/, "each row shows its source");
	assert.equal(
		document.querySelectorAll('[data-testid="promote-left-out"]').length,
		2,
		"every row offers Promote",
	);
});

test("promote moves the item into its suggested section in the editor", async () => {
	await mount(record({ leftOut: LEFT_OUT }));
	await openLeftOut();

	const promote = document.querySelector<HTMLButtonElement>('[data-testid="promote-left-out"]');
	assert.ok(promote);
	await act(async () => promote!.click());

	const values = [...document.querySelectorAll<HTMLInputElement>("input")].map((input) => input.value);
	assert.ok(values.includes("Glossary of terms"), "the item became a point in the editor");
	const sources = [...document.querySelectorAll('[data-testid="plan-source"]')].map((node) => node.textContent);
	assert.ok(sources.includes("ch1.pdf"), "its source came along");
	assert.match(document.body.textContent ?? "", /Left out \(1\)/, "the promoted item leaves the list");
});

test("approving sends leftOut without promoted items", async () => {
	const { puts } = await mount(record({ leftOut: LEFT_OUT }));
	await openLeftOut();

	const promote = document.querySelector<HTMLButtonElement>('[data-testid="promote-left-out"]');
	assert.ok(promote);
	await act(async () => promote!.click());

	const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
		button.textContent?.includes("Approve plan"),
	);
	assert.ok(confirm);
	await act(async () => confirm!.click());

	assert.equal(puts.length, 1);
	const body = puts[0]!.body as { leftOut?: Array<{ id: string }> };
	assert.deepEqual(
		body.leftOut?.map((item) => item.id),
		["lo_2"],
		"the promoted item is no longer left out",
	);
});

test("a promoted item deleted before save stays in leftOut (T10)", async () => {
	const { puts } = await mount(record({ leftOut: LEFT_OUT }));
	await openLeftOut();

	const promote = document.querySelector<HTMLButtonElement>('[data-testid="promote-left-out"]');
	assert.ok(promote);
	await act(async () => promote!.click());

	// The promoted item became point 3 of Section A; delete it again.
	const remove = document.querySelector<HTMLButtonElement>('[aria-label="Remove section 1, point 3"]');
	assert.ok(remove, "the promoted point can be removed");
	await act(async () => remove!.click());

	const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
		button.textContent?.includes("Approve plan"),
	);
	assert.ok(confirm);
	await act(async () => confirm!.click());

	assert.equal(puts.length, 1);
	const body = puts[0]!.body as { leftOut?: Array<{ id: string }> };
	assert.deepEqual(
		body.leftOut?.map((item) => item.id),
		["lo_1", "lo_2"],
		"the item stays recoverable because its point never reached the saved draft",
	);
});

test("a running sweep with no sections shows its activity", async () => {
	await mount(
		record({
			sections: [],
			sweep: {
				status: "running",
				activity: "Reading ch4.pdf — page 88/312",
				startedAt: "2026-11-10T12:00:00.000Z",
				fileHashes: {},
			},
		}),
	);

	assert.match(document.body.textContent ?? "", /Reading ch4\.pdf — page 88\/312/);
	assert.equal(document.querySelector('[data-testid="plan-editor"]'), null, "no editor while sweeping");
});

test("a failed later proposal does not supersede the saved plan", async () => {
	// The failed call never saved a revision, so the record still belongs to
	// the settled call — rendering "revised below" there would hide the only
	// editable card.
	const messages: LhViewMessage[] = [
		...proposalMessages(["call_ok"]),
		...proposalMessages(["call_failed"], "output-error"),
	];

	await mount(record(), { toolCallId: "call_ok", messages });
	assert.ok(document.querySelector('[data-testid="plan-editor"]'), "the settled proposal keeps the editor");
	assert.equal(document.querySelector('[data-testid="plan-superseded"]'), null);
});

test("a running re-sweep over an existing plan does not poll over in-progress edits (T10)", async () => {
	const { planGets } = await mount(
		record({
			sweep: {
				status: "running",
				startedAt: "2026-11-10T12:00:00.000Z",
				fileHashes: {},
			},
		}),
	);

	assert.ok(document.querySelector('[data-testid="plan-editor"]'), "an existing plan stays editable while re-sweeping");
	assert.ok(!document.querySelector('[data-testid="plan-superseded"]'));
	// The poll is 2s; with sections present it must never be armed.
	await new Promise((resolve) => setTimeout(resolve, 2200));
	await act(async () => {});
	assert.equal(planGets(), 1, "only the initial load — no poll wiped the draft");
});

// ─── C1 — the swept plan is reviewable in the chat ──────────────────────────

const SWEEP_COVERAGE = {
	files: 3,
	pages: 120,
	visionPages: 4,
	unsupported: [],
	unreadable: [],
	empty: [],
	removed: [],
};

/** A finished (or failed) sweep's result message, as the chat view projects it. */
function sweepSteerMessage(toolCallId: string, ok = true): LhViewMessage {
	const steer = buildSubagentSteer(
		{ id: "job_sweep", kind: "sweep", toolCallId },
		{ ok, mode: "initial", points: 2, leftOut: 2, coverage: SWEEP_COVERAGE, ...(ok ? {} : { error: "could not list the folder" }) },
	);
	return projectView([steer])[0] as LhViewMessage;
}

/** Mounts a chat's sweep against a mock plan API: the tool part's dispatch
 *  box when the tutor started the sweep, and the sweep's result message once
 *  it finished. A sweep started by browsing has no tool part. */
async function mountSweep(
	initial: TestRecord,
	options: { jobStatus?: JobStatus; toolPart?: boolean; later?: LhViewMessage[] } = {},
) {
	const toolCallId = "call_sweep";
	const running = options.jobStatus === "running";
	const toolPart = options.toolPart ?? true;
	const steer = sweepSteerMessage(toolCallId);
	const messages: LhViewMessage[] = [
		...(toolPart
			? [{ id: "message_sweep", role: "assistant" as const, parts: [{ type: "tool-sweep_materials", toolCallId, state: "output-available" }] }]
			: []),
		...(running ? [] : [steer]),
		...(options.later ?? []),
	];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url === "/api/chats/chat_1?messages=none") return Response.json({ id: "chat_1", testId: initial.id });
		if (url === `/api/tests/${initial.id}/plan` && (init?.method ?? "GET") === "GET") {
			return Response.json(initial);
		}
		throw new Error(`unexpected request ${url}`);
	}) as typeof fetch;

	const job: JobRecord = {
		id: "job_sweep",
		kind: "sweep",
		chatId: "chat_1",
		toolCallId,
		status: options.jobStatus ?? "done",
		activity: "Reading a.pdf",
		createdAt: "2026-11-10T12:00:00.000Z",
		updatedAt: "2026-11-10T12:00:00.000Z",
	};

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(
			<JobsContext.Provider value={[job]}>
				<ChatActionsContext.Provider
					value={{
						chatId: "chat_1",
						messages,
						syncFromServer: async () => {},
						sendText: () => {},
						openSetup: () => {},
					}}
				>
					{toolPart && (
						<SweepMaterialsJobCard
							part={{ type: "tool-sweep_materials", state: "output-available", toolCallId }}
						/>
					)}
					{!running && <SubagentSteerCard message={steer} />}
				</ChatActionsContext.Provider>
			</JobsContext.Provider>,
		);
	});
}

const SWEPT = {
	leftOut: LEFT_OUT,
	sweep: {
		status: "done" as const,
		startedAt: "2026-11-10T12:00:00.000Z",
		finishedAt: "2026-11-10T12:01:00.000Z",
		fileHashes: {},
		coverage: SWEEP_COVERAGE,
	},
};

test("a finished sweep's result renders the reviewable plan once: coverage line, editor and Left out (C1)", async () => {
	await mountSweep(record(SWEPT));

	assert.equal(document.querySelectorAll('[data-testid="plan-editor"]').length, 1, "one editable plan in the chat");
	assert.ok(document.querySelector('[data-testid="dispatch-settled"]'), "the tool part keeps only its quiet status line");
	assert.match(
		document.querySelector('[data-testid="coverage-line"]')?.textContent ?? "",
		/Read 3 files · 120 pages \(4 looked at by vision\)/,
	);
	assert.match(document.body.textContent ?? "", /Left out \(2\)/);
	assert.ok(approvalDialog(), "the finished plan asks for approval");
});

test("a sweep started by browsing, with no tool call, still brings the plan and the approval pop-up", async () => {
	await mountSweep(record(SWEPT), { toolPart: false });

	assert.ok(document.querySelector('[data-testid="plan-editor"]'), "the plan is editable in the chat");
	assert.ok(approvalDialog(), "and the pop-up asks for approval");
});

test("a revision after the sweep supersedes the swept plan's card", async () => {
	await mountSweep(record(SWEPT), { toolPart: false, later: proposalMessages(["call_revision"]) });

	assert.ok(document.querySelector('[data-testid="plan-superseded"]'), "the swept card collapses under the revision");
	assert.equal(approvalDialog(), null, "only the revision asks for approval");
});

test("a failed sweep keeps its error and proposes nothing", async () => {
	const failed = sweepSteerMessage("call_failed", false);
	globalThis.fetch = (async () => {
		throw new Error("a failed sweep loads no plan");
	}) as typeof fetch;
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(
			<ChatActionsContext.Provider
				value={{ chatId: "chat_1", messages: [failed], syncFromServer: async () => {}, sendText: () => {}, openSetup: () => {} }}
			>
				<SubagentSteerCard message={failed} />
			</ChatActionsContext.Provider>,
		);
	});

	assert.match(document.body.textContent ?? "", /Sweep failed/);
	assert.match(document.body.textContent ?? "", /could not list the folder/);
	assert.equal(document.querySelector('[data-testid="plan-review-card"]'), null);
});

test("a running sweep part shows the dispatch card, not a half-built editor", async () => {
	await mountSweep(record({ sections: [] }), { jobStatus: "running" });

	assert.ok(document.querySelector('[data-testid="dispatch-card"]'), "live activity while the sweep runs");
	assert.equal(document.querySelector('[data-testid="plan-editor"]'), null);
});
