/**
 * AP TOOLS (AP prep stage 1): the AP tutor's registry — ap_save_document,
 * the three pdf readers, propose_units, ap_progress, ap_mcq and
 * ap_record_result plus the read-only learner-filesystem set.
 *
 * The gates mirror Test prep's Review Focus 1/5 contract: nothing touches a
 * course record until the unit and topic list is confirmed and the topic id
 * is known, and the refusals are retryable tool errors (invalidInputResult)
 * that leave the fake untouched. ap_mcq poses a pending question exactly like
 * recall (questionResult: terminate) and never reveals its committed answer.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { asking } from "./helpers/ap-asking.ts";
import { createFauxCore } from "@earendil-works/pi-ai";

import { applyPointResult, mergePlan } from "../src/core/test-prep.ts";
import type { AnswerResult, PlanDraftSection } from "../src/core/test-prep.ts";
import type { ApCourseRecord, ApDocument, ApSitting } from "../src/core/ap.ts";
import type { JobRecord } from "../src/core/contracts.ts";
import type { JobStore } from "../src/core/ports.ts";
import { QUESTION_TOOLS, toolQuestionKind } from "../src/core/pending.ts";
import { createApAgent } from "../src/agent/teacher-agent.ts";
import { apTools, capPdfExtract, AP_PDF_EXTRACT_MAX_PAGES, type ApCourseStorePort, type ApIndexPort, type ApPapersPort, type ApToolContext } from "../src/agent/tools/ap.ts";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

// ── fixtures ─────────────────────────────────────────────────────────────────

const COURSE: ApCourseRecord = {
	id: "ap_course_1",
	title: "AP Calculus BC",
	createdAt: "2026-11-13T00:00:00.000Z",
	updatedAt: "2026-11-13T00:00:00.000Z",
	planConfirmed: true,
	documents: [],
	sections: [
		{
			id: "unit_limits",
			title: "Unit 1 Limits",
			points: [
				{
					id: "t_recheck",
					text: "1.1 Introducing Calculus",
					source: "p. 12",
					items: [
						{
							id: "t_recheck-1",
							text: "1.1 Introducing Calculus",
							status: "fixed-recheck",
							fixedIn: "chat_old",
							history: [],
						},
					],
					status: "fixed-recheck",
					history: [],
				},
				{
					id: "t_unchecked",
					text: "1.2 Defining Limits",
					source: "p. 14",
					items: [
						{
							id: "t_unchecked-1",
							text: "1.2 Defining Limits",
							status: "unchecked",
							history: [],
						},
					],
					status: "unchecked",
					history: [],
				},
				{
					id: "t_solid",
					text: "1.3 Estimating",
					source: "p. 16",
					items: [{ id: "t_solid-1", text: "1.3 Estimating", status: "solid", history: [] }],
					status: "solid",
					history: [],
				},
			],
		},
		{
			id: "unit_deriv",
			title: "Unit 2 Derivatives",
			points: [
				{
					id: "t_gap",
					text: "2.1 Definition",
					source: "p. 30",
					items: [{ id: "t_gap-1", text: "2.1 Definition", status: "gap", history: [] }],
					status: "gap",
					history: [],
				},
			],
		},
	],
	version: 1,
};

function courseOf(overrides: Partial<ApCourseRecord> = {}): ApCourseRecord {
	return { ...COURSE, ...overrides };
}

const CED: ApDocument = {
	id: "ced",
	kind: "ced",
	label: "Course and Exam Description",
	url: "https://apcentral.collegeboard.org/ced.pdf",
	file: "ced.pdf",
	pages: 3,
};

interface FakeCourseCalls {
	get: string[];
	savePlan: Array<{ id: string; draft: PlanDraftSection[]; confirm: boolean }>;
	recordResult: Array<{ id: string; topicId: string; result: string; chatId: string }>;
	putDocument: Array<{ id: string; doc: ApDocument }>;
}

/** An in-memory fake of the four course-store methods the tools consume.
 *  Every mutation is recorded so a refusal can assert the record never moved. */
function fakeCourses(initial: ApCourseRecord): {
	courses: ApCourseStorePort;
	calls: FakeCourseCalls;
	current: () => ApCourseRecord;
} {
	let current = initial;
	const calls: FakeCourseCalls = { get: [], savePlan: [], recordResult: [], putDocument: [] };
	const courses: ApCourseStorePort = {
		get: (id) => {
			calls.get.push(id);
			return current.id === id ? current : null;
		},
		savePlan: (id, draft, confirm) => {
			calls.savePlan.push({ id, draft, confirm });
			current = {
				...current,
				// Mirror the real store: merge the draft into the record's units
				// (progress survives by id), then record the confirmation state.
				sections: mergePlan(current.sections, draft, () => "generated_topic_id"),
				planConfirmed: confirm,
			};
			return current;
		},
		recordResult: (id, topicId, result, chatId) => {
			calls.recordResult.push({ id, topicId, result, chatId });
			current = {
				...current,
				sections: current.sections.map((section) => ({
					...section,
					points: section.points.map((point) =>
						point.id === topicId
							? applyPointResult(point, result, chatId, "2026-11-13T01:00:00.000Z")
							: point,
					),
				})),
			};
			return current;
		},
		putDocument: (id, doc) => {
			calls.putDocument.push({ id, doc });
			current = {
				...current,
				documents: [...current.documents.filter((document) => document.id !== doc.id), doc],
			};
			return current;
		},
	};
	return { courses, calls, current: () => current };
}

interface FakePaperCalls {
	dir: string[];
	present: Array<{ courseId: string; file: string }>;
	download: Array<{ courseId: string; url: string; file: string }>;
	importFile: Array<{ courseId: string; sourcePath: string; file: string }>;
}

/** An in-memory fake of the papers port. Downloads and imports write a real
 *  two-page PDF so ap_save_document's pdf_info page count is genuine; files
 *  listed as absent read absent from present(). */
function fakePapers(options: { absent?: string[]; downloadError?: string } = {}): {
	papers: ApPapersPort;
	calls: FakePaperCalls;
	dir: string;
} {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-tools-"));
	const calls: FakePaperCalls = { dir: [], present: [], download: [], importFile: [] };
	const twoPages = tinyPdf([
		{ runs: [{ text: "Page one", x: 72, y: 700 }] },
		{ runs: [{ text: "Page two", x: 72, y: 700 }] },
	]);
	const present = (file: string) => !(options.absent ?? []).includes(file);
	const papers: ApPapersPort = {
		dir: (courseId) => {
			calls.dir.push(courseId);
			return dir;
		},
		present: (courseId, file) => {
			calls.present.push({ courseId, file });
			return present(file);
		},
		download: async (courseId, url, file) => {
			calls.download.push({ courseId, url, file });
			if (options.downloadError) throw new Error(options.downloadError);
			fs.writeFileSync(path.join(dir, file), twoPages);
			return { file, bytes: twoPages.byteLength };
		},
		importFile: async (courseId, sourcePath, file) => {
			calls.importFile.push({ courseId, sourcePath, file });
			fs.writeFileSync(path.join(dir, file), twoPages);
			return { file, bytes: twoPages.byteLength };
		},
	};
	return { papers, calls, dir };
}

function ctxOf(
	courses: ApCourseStorePort,
	papers: ApPapersPort,
	sitting?: ApSitting,
	index?: ApIndexPort,
): ApToolContext {
	return {
		chatId: "chat_now",
		courseId: "ap_course_1",
		record: () => [],
		courses,
		papers,
		// Stage 2 seams: an empty index, no recorded attempts and no answers.
		// The free-response suite (ap-frq-tools.test.ts) exercises them.
		index: index ?? { get: () => null, retagPart: () => {}, forgetPaper: () => false },
		attempts: { record: (courseId) => courses.get(courseId)! },
		answeredFrq: () => "none",
		answeredFrqCount: () => 0,
		skippedFrq: () => false,
		// Stage 3 seam: no generated questions in this suite.
		generatedFrqs: [],
		// Stage 3 seams: no drawing states and nothing looked at yet. The
		// figure suite (ap-figure-tools.test.ts) exercises them.
		figures: { state: () => "unknown", png: async () => Buffer.alloc(0) },
		viewedFigures: new Set<string>(),
		...(sitting ? { sitting } : {}),
	};
}

interface FakeIndexCalls {
	forgetPaper: Array<{ courseId: string; paperId: string }>;
}

/** A standalone index port for ap_save_document's re-save tests: it records
 *  every forgetPaper call and returns the configured outcome. */
function fakeIndexPort(options: { removed?: boolean; error?: string } = {}): {
	port: ApIndexPort;
	calls: FakeIndexCalls;
} {
	const calls: FakeIndexCalls = { forgetPaper: [] };
	const port: ApIndexPort = {
		get: () => null,
		retagPart: () => {},
		forgetPaper: (courseId, paperId) => {
			if (options.error) throw new Error(options.error);
			calls.forgetPaper.push({ courseId, paperId });
			return options.removed ?? false;
		},
	};
	return { port, calls };
}

/** A scripted pi engine — the agent factories need one injected (BYOK). */
function fauxEngine() {
	const faux = createFauxCore({});
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

/** The job context fixture: both jobs available keylessly. */
const JOBS = { chatId: "chat_now", jobStore: null as never, spawn: (() => {}) as never, searchAvailable: () => false };

const MCQ_INPUT = {
	topicId: "t_unchecked",
	question: "What is the limit of (x² − 1)/(x − 1) as x approaches 1?",
	options: [
		{ label: "0", value: "a" },
		{ label: "2", value: "b" },
		{ label: "1", value: "c" },
		{ label: "Does not exist", value: "d" },
	],
	correctAnswer: "b",
	optionNotes: [
		"Substituting gives 0/0, not 0.",
		"Factor to (x + 1); the limit is 2.",
		"1 is the point approached, not the limit value.",
		"The two-sided limit exists and equals 2.",
	],
};

const WEAK: ApSitting = { scope: { type: "weak" }, kind: "mcq" };

const DRAFT: PlanDraftSection[] = [
	{
		id: "unit_limits",
		title: "Unit 1 Limits",
		points: [
		{
			id: "t_unchecked",
			text: "1.2 Defining Limits",
			source: "p. 14",
			items: [{ text: "1.2 Defining Limits" }],
		},
	],
	},
];

/** The fixture with a topic carrying exactly one prior attempt. */
function withLastAttempt(result: AnswerResult, chatId: string): ApCourseRecord {
	return courseOf({
		sections: COURSE.sections.map((section) => ({
			...section,
			points: section.points.map((point) =>
				point.id === "t_unchecked"
					? {
							...point,
							status: result === "correct" ? "solid" : "gap",
							items: point.items.map((item) => ({
								...item,
								status: result === "correct" ? "solid" : "gap",
								history: [{ at: "2026-11-13T01:00:00.000Z", chatId, result }],
							})),
							history: [{ at: "2026-11-13T01:00:00.000Z", chatId, result }],
						}
					: point,
			),
		})),
	});
}

// ── the registry ────────────────────────────────────────────────────────────

describe("apTools registry", () => {
	it("carries the AP tools in order plus the read-only learner-filesystem set", () => {
		const { papers } = fakePapers();
		const tools = apTools(ctxOf(fakeCourses(courseOf()).courses, papers));
		assert.deepEqual(Object.keys(tools), [
			"ap_save_document",
			"pdf_info",
			"pdf_extract",
			"pdf_search",
			"propose_units",
			"ap_progress",
			"ap_question",
			"ap_rubric",
			"ap_view_photo",
			"ap_view_figure",
			"ap_record_frq",
			"ap_record_gen",
			"ap_retag_part",
			"ap_record_result",
			"read",
			"ls",
			"find",
			"grep",
		]);
		// No acquire/render tool of its own and no pdf job; `demo` is never
		// registered. `visual` is absent here because this registry has no
		// jobs context, not because AP never carries it.
		for (const forbidden of ["web_fetch_pdf", "pdf", "demo"]) {
			assert.equal(tools[forbidden], undefined, `${forbidden} must never be registered`);
		}
		assert.equal(tools.visual, undefined, "no jobs context → no drawing tool");
	});

	it("wires research, the drawing tool, paper indexing and the direct web tools when their seams are passed", () => {
		const { papers } = fakePapers();
		const tools = apTools({ ...ctxOf(fakeCourses(courseOf()).courses, papers), jobs: JOBS, search: () => null });
		assert.ok(tools.research, "research present with a jobs context");
		assert.ok(tools.visual, "the drawing tool present with a jobs context");
		assert.ok(tools.ap_index_papers, "paper indexing present with a jobs context");
		assert.ok(tools.web_search && tools.web_fetch, "web tools present with a search seam");
	});

	it("no jobs or search seam → neither research, drawing, paper indexing nor web tools", () => {
		const { papers } = fakePapers();
		const tools = apTools(ctxOf(fakeCourses(courseOf()).courses, papers));
		assert.equal(tools.research, undefined);
		assert.equal(tools.visual, undefined);
		assert.equal(tools.ap_index_papers, undefined);
		assert.equal(tools.web_search, undefined);
		assert.equal(tools.web_fetch, undefined);
	});

	it("web:false removes only the web tools", () => {
		const { papers } = fakePapers();
		const base = { ...ctxOf(fakeCourses(courseOf()).courses, papers), jobs: JOBS, search: () => null };
		const off = apTools(base, { web: false, research: false, pdf: false });
		assert.equal(off.web_search, undefined);
		assert.equal(off.web_fetch, undefined);
		const withoutWeb = Object.keys(apTools(base)).filter(
			(name) => name !== "web_search" && name !== "web_fetch",
		);
		assert.deepEqual(Object.keys(off), withoutWeb);
	});

	it("ap_mcq is a question tool: it folds onto the quiz kind (the turn pauses)", () => {
		assert.ok((QUESTION_TOOLS as readonly string[]).includes("ap_mcq"));
		assert.equal(toolQuestionKind("ap_mcq"), "quiz");
	});
});

// ── ap_save_document ────────────────────────────────────────────────────────

describe("ap_save_document", () => {
	it("downloads a url to ced.pdf and stores a ced document with the real page count", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_save_document!;
		const result = await tool.execute("call_save", {
			kind: "ced",
			label: "Course and Exam Description (2026)",
			year: 2026,
			url: "https://apcentral.collegeboard.org/ced.pdf",
		} as never);

		assert.equal(result.isError, undefined);
		assert.deepEqual(papers.calls.download, [
			{ courseId: "ap_course_1", url: "https://apcentral.collegeboard.org/ced.pdf", file: "ced.pdf" },
		]);
		assert.equal(fake.calls.putDocument.length, 1);
		const stored = fake.calls.putDocument[0]!;
		assert.equal(stored.id, "ap_course_1");
		assert.equal(stored.doc.id, "ced");
		assert.equal(stored.doc.kind, "ced");
		assert.equal(stored.doc.file, "ced.pdf");
		assert.equal(stored.doc.label, "Course and Exam Description (2026)");
		assert.equal(stored.doc.year, 2026);
		assert.equal(stored.doc.url, "https://apcentral.collegeboard.org/ced.pdf");
		assert.equal(stored.doc.pages, 2, "the page count comes from the stored PDF");
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /ced\.pdf/);
		assert.match(text, /2 pages/);
		assert.match(text, /pdf_info/);
		assert.match(text, /pdf_extract/);
		assert.match(text, /pdf_search/);
	});

	it("imports a learner path to ced.pdf", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_save_document!;
		const result = await tool.execute("call_save", {
			kind: "ced",
			label: "Course and Exam Description",
			path: "C:/learner/ced.pdf",
		} as never);

		assert.equal(result.isError, undefined);
		assert.deepEqual(papers.calls.importFile, [
			{ courseId: "ap_course_1", sourcePath: "C:/learner/ced.pdf", file: "ced.pdf" },
		]);
		assert.equal(papers.calls.download.length, 0);
		assert.equal(fake.calls.putDocument[0]!.doc.url, "", "an imported file carries no source link");
	});

	it("REFUSES both url and path, and neither", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_save_document!;
		for (const input of [
			{ kind: "ced", label: "CED", url: "https://apcentral.collegeboard.org/ced.pdf", path: "C:/learner/ced.pdf" },
			{ kind: "ced", label: "CED" },
		]) {
			const result = await tool.execute("call_save", input as never);
			assert.equal(result.isError, true);
			assert.match((result.details as { problems: string[] }).problems[0]!, /one of url or path/i);
		}
		assert.equal(papers.calls.download.length, 0);
		assert.equal(papers.calls.importFile.length, 0);
	});

	it("surfaces a refused download as a retryable input problem, never a throw", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers({ downloadError: "Only College Board addresses are accepted" });
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_save_document!;
		const result = await tool.execute("call_save", {
			kind: "ced",
			label: "CED",
			url: "https://example.com/ced.pdf",
		} as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /Only College Board addresses are accepted/);
		assert.equal(fake.calls.putDocument.length, 0, "a refused download stores nothing");
	});

	it("downloads a released paper to frq-<year>.pdf and records the document", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_save_document!;
		const result = await tool.execute("call_save", {
			kind: "frq",
			label: "2023 FRQ",
			year: 2023,
			url: "https://apcentral.collegeboard.org/frq-2023.pdf",
		} as never);

		assert.equal(result.isError, undefined);
		assert.deepEqual(papers.calls.download, [
			{ courseId: "ap_course_1", url: "https://apcentral.collegeboard.org/frq-2023.pdf", file: "frq-2023.pdf" },
		]);
		assert.equal(fake.calls.putDocument.length, 1);
		const stored = fake.calls.putDocument[0]!;
		assert.equal(stored.doc.id, "frq-2023");
		assert.equal(stored.doc.kind, "frq");
		assert.equal(stored.doc.year, 2023);
		assert.equal(stored.doc.file, "frq-2023.pdf");
		assert.equal(stored.doc.pages, 2, "the page count comes from the stored PDF");
		assert.equal(
			(result.content[0] as { text: string }).text,
			"Saved 2023 FRQ as frq-2023.pdf (2 pages).",
		);
	});

	it("appends a set number to a released paper's file name and id", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_save_document!;
		const result = await tool.execute("call_save", {
			kind: "frq",
			label: "2023 Set 2 FRQ",
			year: 2023,
			set: 2,
			path: "C:/learner/frq.pdf",
		} as never);

		assert.equal(result.isError, undefined);
		assert.deepEqual(papers.calls.importFile, [
			{ courseId: "ap_course_1", sourcePath: "C:/learner/frq.pdf", file: "frq-2023-set2.pdf" },
		]);
		assert.equal(fake.calls.putDocument[0]!.doc.id, "frq-2023-set2");
		assert.equal(fake.calls.putDocument[0]!.doc.file, "frq-2023-set2.pdf");
		assert.equal(fake.calls.putDocument[0]!.doc.year, 2023);
	});

	it("downloads a scoring guideline to scoring-<year>.pdf", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_save_document!;
		const result = await tool.execute("call_save", {
			kind: "scoring",
			label: "2023 Scoring Guidelines",
			year: 2023,
			url: "https://apcentral.collegeboard.org/scoring-2023.pdf",
		} as never);

		assert.equal(result.isError, undefined);
		assert.deepEqual(papers.calls.download, [
			{
				courseId: "ap_course_1",
				url: "https://apcentral.collegeboard.org/scoring-2023.pdf",
				file: "scoring-2023.pdf",
			},
		]);
		const stored = fake.calls.putDocument[0]!;
		assert.equal(stored.doc.id, "scoring-2023");
		assert.equal(stored.doc.kind, "scoring");
		assert.equal(stored.doc.year, 2023);
		assert.equal(stored.doc.file, "scoring-2023.pdf");
		assert.equal(
			(result.content[0] as { text: string }).text,
			"Saved 2023 Scoring Guidelines as scoring-2023.pdf (2 pages).",
		);
	});

	it("REFUSES a released paper or scoring guideline without a year, touching no port", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_save_document!;
		for (const kind of ["frq", "scoring"] as const) {
			const result = await tool.execute("call_save", {
				kind,
				label: "Released",
				url: "https://apcentral.collegeboard.org/paper.pdf",
			} as never);
			assert.equal(result.isError, true);
			assert.equal(
				(result.details as { problems: string[] }).problems[0],
				"year is required for a released paper or scoring guideline",
			);
		}
		assert.equal(papers.calls.download.length, 0);
		assert.equal(papers.calls.importFile.length, 0);
		assert.equal(fake.calls.putDocument.length, 0);
	});

	it("REFUSES a year outside 1990–2100 and a set outside 1–9", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_save_document!;
		const cases: Array<{ input: Record<string, unknown>; problem: string }> = [
			{
				input: { kind: "frq", label: "FRQ", year: 1989, url: "https://apcentral.collegeboard.org/frq.pdf" },
				problem: "year is required for a released paper or scoring guideline",
			},
			{
				input: { kind: "frq", label: "FRQ", year: 2101, url: "https://apcentral.collegeboard.org/frq.pdf" },
				problem: "year is required for a released paper or scoring guideline",
			},
			{
				input: { kind: "frq", label: "FRQ", year: 2023, set: 0, url: "https://apcentral.collegeboard.org/frq.pdf" },
				problem: "set must be a whole number from 1 to 9",
			},
			{
				input: { kind: "scoring", label: "Scoring", year: 2023, set: 10, url: "https://apcentral.collegeboard.org/scoring.pdf" },
				problem: "set must be a whole number from 1 to 9",
			},
		];
		for (const { input, problem } of cases) {
			const result = await tool.execute("call_save", input as never);
			assert.equal(result.isError, true);
			assert.equal((result.details as { problems: string[] }).problems[0], problem);
		}
		assert.equal(papers.calls.download.length, 0);
		assert.equal(fake.calls.putDocument.length, 0);
	});

	it("saving the same year and set again replaces the document, not duplicates", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_save_document!;
		for (const label of ["2023 FRQ", "2023 FRQ (corrected)"]) {
			const result = await tool.execute("call_save", {
				kind: "frq",
				label,
				year: 2023,
				url: "https://apcentral.collegeboard.org/frq-2023.pdf",
			} as never);
			assert.equal(result.isError, undefined);
		}

		assert.equal(fake.calls.putDocument.length, 2, "the second save is a write, not a refusal");
		const documents = fake.current().documents;
		assert.equal(documents.length, 1, "the same id replaces the document");
		assert.equal(documents[0]!.id, "frq-2023");
		assert.equal(documents[0]!.label, "2023 FRQ (corrected)");
	});

	it("REFUSES an unknown document kind", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_save_document!;
		const result = await tool.execute("call_save", {
			kind: "syllabus",
			label: "Syllabus",
			url: "https://apcentral.collegeboard.org/syllabus.pdf",
		} as never);
		assert.equal(result.isError, true);
		assert.equal(
			(result.details as { problems: string[] }).problems[0],
			'kind "syllabus" is not a document kind — use "ced", "frq" or "scoring"',
		);
		assert.equal(papers.calls.download.length, 0);
		assert.equal(fake.calls.putDocument.length, 0);
	});

	it("REFUSES inside a practice sitting without touching a port or the record", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers, WEAK)).ap_save_document!;
		for (const input of [
			{ kind: "ced", label: "Course and Exam Description", url: "https://apcentral.collegeboard.org/ced.pdf" },
			{ kind: "ced", label: "Course and Exam Description", path: "C:/learner/ced.pdf" },
		]) {
			const result = await tool.execute("call_save", input as never);
			assert.equal(result.isError, true);
			assert.equal(
				(result.details as { problems: string[] }).problems[0],
				"The course description is saved only in the course's setup session, not during a sitting.",
			);
		}
		assert.equal(papers.calls.download.length, 0);
		assert.equal(papers.calls.importFile.length, 0);
		assert.equal(fake.calls.putDocument.length, 0);
	});

	it("REFUSES a released paper inside a sitting with its own message", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers, WEAK)).ap_save_document!;
		for (const kind of ["frq", "scoring"] as const) {
			const result = await tool.execute("call_save", {
				kind,
				label: "Released",
				year: 2023,
				url: "https://apcentral.collegeboard.org/paper.pdf",
			} as never);
			assert.equal(result.isError, true);
			assert.equal(
				(result.details as { problems: string[] }).problems[0],
				"Released papers are saved only in a setup or papers session, not during a sitting.",
			);
		}
		assert.equal(papers.calls.download.length, 0);
		assert.equal(papers.calls.importFile.length, 0);
		assert.equal(fake.calls.putDocument.length, 0);
	});
});

// ── ap_save_document clears the paper's old index ───────────────────────────

describe("ap_save_document — re-saving clears the paper's index", () => {
	it("forgets the re-saved frq paper and says its index entries were removed", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const index = fakeIndexPort({ removed: true });
		const tool = apTools(ctxOf(fake.courses, papers.papers, undefined, index.port)).ap_save_document!;
		const result = await tool.execute("call_save", {
			kind: "frq",
			label: "2023 FRQ",
			year: 2023,
			url: "https://apcentral.collegeboard.org/frq-2023.pdf",
		} as never);

		assert.equal(result.isError, undefined);
		assert.deepEqual(index.calls.forgetPaper, [{ courseId: "ap_course_1", paperId: "frq-2023" }]);
		assert.equal(
			(result.content[0] as { text: string }).text,
			"Saved 2023 FRQ as frq-2023.pdf (2 pages). Its earlier index entries were removed; run ap_index_papers to index it again.",
		);
	});

	it("forgets the paired paper when a scoring guideline is re-saved, including a set", async () => {
		const cases: Array<{ set?: number; paperId: string }> = [
			{ paperId: "frq-2023" },
			{ set: 2, paperId: "frq-2023-set2" },
		];
		for (const { set, paperId } of cases) {
			const fake = fakeCourses(courseOf());
			const papers = fakePapers();
			const index = fakeIndexPort({ removed: true });
			const tool = apTools(ctxOf(fake.courses, papers.papers, undefined, index.port)).ap_save_document!;
			const result = await tool.execute("call_save", {
				kind: "scoring",
				label: "2023 Scoring",
				year: 2023,
				...(set === undefined ? {} : { set }),
				url: "https://apcentral.collegeboard.org/scoring-2023.pdf",
			} as never);

			assert.equal(result.isError, undefined);
			assert.deepEqual(index.calls.forgetPaper, [{ courseId: "ap_course_1", paperId }]);
		}
	});

	it("never forgets on a ced save or a failed save", async () => {
		const fake = fakeCourses(courseOf());
		const index = fakeIndexPort({ removed: true });
		const cedTool = apTools(ctxOf(fake.courses, fakePapers().papers, undefined, index.port)).ap_save_document!;
		await cedTool.execute("call_save", {
			kind: "ced",
			label: "Course and Exam Description",
			url: "https://apcentral.collegeboard.org/ced.pdf",
		} as never);
		assert.equal(index.calls.forgetPaper.length, 0, "the course description has no paper index");

		const failing = fakePapers({ downloadError: "Only College Board addresses are accepted" });
		const failedTool = apTools(ctxOf(fake.courses, failing.papers, undefined, index.port)).ap_save_document!;
		const failed = await failedTool.execute("call_save", {
			kind: "frq",
			label: "2023 FRQ",
			year: 2023,
			url: "https://example.com/frq-2023.pdf",
		} as never);
		assert.equal(failed.isError, true);
		assert.equal(index.calls.forgetPaper.length, 0, "a failed save forgets nothing");
	});

	it("keeps today's text when nothing was removed", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const index = fakeIndexPort({ removed: false });
		const tool = apTools(ctxOf(fake.courses, papers.papers, undefined, index.port)).ap_save_document!;
		const result = await tool.execute("call_save", {
			kind: "frq",
			label: "2023 FRQ",
			year: 2023,
			url: "https://apcentral.collegeboard.org/frq-2023.pdf",
		} as never);

		assert.equal(result.isError, undefined);
		assert.deepEqual(index.calls.forgetPaper, [{ courseId: "ap_course_1", paperId: "frq-2023" }]);
		assert.equal((result.content[0] as { text: string }).text, "Saved 2023 FRQ as frq-2023.pdf (2 pages).");
	});

	it("still reports the save when clearing the index fails", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const index = fakeIndexPort({ error: "invalid question index" });
		const tool = apTools(ctxOf(fake.courses, papers.papers, undefined, index.port)).ap_save_document!;
		const result = await tool.execute("call_save", {
			kind: "frq",
			label: "2023 FRQ",
			year: 2023,
			url: "https://apcentral.collegeboard.org/frq-2023.pdf",
		} as never);

		assert.equal(result.isError, undefined, "a failed index clear never fails the save");
		assert.equal(
			(result.content[0] as { text: string }).text,
			"Saved 2023 FRQ as frq-2023.pdf (2 pages). The index for this paper could not be cleared; run ap_index_papers and check the result.",
		);
	});
});

// ── pdf_extract page cap ────────────────────────────────────────────────────

/** Write a readable PDF of `pageCount` pages into the fake papers folder and
 *  return its tool-facing path (bare file name under the scoped dir). */
function writePdf(dir: string, file: string, pageCount: number): void {
	const pages = Array.from({ length: pageCount }, (_, index) => ({
		runs: [{ text: `Page ${index + 1}`, x: 72, y: 700 }],
	}));
	fs.writeFileSync(path.join(dir, file), tinyPdf(pages));
}

describe("pdf_extract — at most 15 pages per call", () => {
	const REFUSAL = "Read at most 15 pages of the course description per call; ask for a specific page range.";

	it("exposes the cap as a named constant", () => {
		assert.equal(AP_PDF_EXTRACT_MAX_PAGES, 15);
	});

	it("REFUSES a request resolving to 16 pages before extracting anything", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		writePdf(papers.dir, "long.pdf", 16);
		const tool = apTools(ctxOf(fake.courses, papers.papers)).pdf_extract!;

		const result = await tool.execute("call_x", { path: "long.pdf", pages: "1-16" } as never);
		assert.equal(result.isError, true);
		assert.deepEqual((result.details as { problems: string[] }).problems, [REFUSAL]);
		const text = (result.content[0] as { text: string }).text;
		assert.doesNotMatch(text, /--- Page 1 ---/, "nothing was extracted");
	});

	it("allows exactly 15 pages", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		writePdf(papers.dir, "long.pdf", 16);
		const tool = apTools(ctxOf(fake.courses, papers.papers)).pdf_extract!;

		const result = await tool.execute("call_x", { path: "long.pdf", pages: "1-15" } as never);
		assert.equal(result.isError, undefined);
		assert.match((result.content[0] as { text: string }).text, /--- Page 15 ---/);
	});

	it("REFUSES `all` on a document longer than the cap", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		writePdf(papers.dir, "long.pdf", 200);
		const tool = apTools(ctxOf(fake.courses, papers.papers)).pdf_extract!;

		const result = await tool.execute("call_x", { path: "long.pdf", pages: "all" } as never);
		assert.equal(result.isError, true);
		assert.deepEqual((result.details as { problems: string[] }).problems, [REFUSAL]);
	});

	it("allows `all` on a document of 15 pages or fewer", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		writePdf(papers.dir, "short.pdf", 15);
		const tool = apTools(ctxOf(fake.courses, papers.papers)).pdf_extract!;

		const result = await tool.execute("call_x", { path: "short.pdf", pages: "all" } as never);
		assert.equal(result.isError, undefined);
		assert.match((result.content[0] as { text: string }).text, /--- Page 15 ---/);
	});

	it("does not call the underlying extract on a refusal", async () => {
		let extracted = false;
		const underlying = {
			name: "pdf_extract",
			label: "pdf_extract",
			description: "underlying",
			parameters: {} as never,
			execute: async () => {
				extracted = true;
				return { content: [{ type: "text" as const, text: "extracted" }], details: "extracted" };
			},
		};
		const papers = fakePapers();
		writePdf(papers.dir, "long.pdf", 16);
		const wrapped = capPdfExtract(underlying as never, papers.dir);

		const result = await wrapped.execute("call_x", { path: "long.pdf", pages: "all" } as never);
		assert.equal(result.isError, true);
		assert.equal(extracted, false, "the refusal happens before any extraction");
	});
});

// ── propose_units ───────────────────────────────────────────────────────────

describe("propose_units", () => {
	it("REFUSES before a stored ced document is present", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).propose_units!;
		const result = await tool.execute("call_plan", { sections: DRAFT } as never);
		assert.equal(result.isError, true);
		assert.equal(
			(result.details as { problems: string[] }).problems[0],
			"save the course description with ap_save_document first — the unit and topic list must come from it",
		);
		assert.equal(fake.calls.savePlan.length, 0);
	});

	it("REFUSES when the ced document is recorded but missing on this computer", async () => {
		const fake = fakeCourses(courseOf({ documents: [CED] }));
		const papers = fakePapers({ absent: ["ced.pdf"] });
		const tool = apTools(ctxOf(fake.courses, papers.papers)).propose_units!;
		const result = await tool.execute("call_plan", { sections: DRAFT } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /ap_save_document first/);
		assert.equal(fake.calls.savePlan.length, 0);
	});

	it("saves a valid unit and topic draft UNCONFIRMED", async () => {
		const fake = fakeCourses(courseOf({ documents: [CED], planConfirmed: false }));
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).propose_units!;
		const result = await tool.execute("call_plan", { sections: DRAFT } as never);
		assert.equal(result.isError, undefined);
		assert.equal(fake.calls.savePlan.length, 1);
		assert.equal(fake.calls.savePlan[0]!.confirm, false);
		assert.deepEqual(fake.calls.savePlan[0]!.draft, DRAFT);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /UNCONFIRMED/);
		assert.match(text, /1 unit\(s\)/);
		assert.match(text, /1 topic\(s\)/);
	});

	it("REFUSES an empty unit without touching the record", async () => {
		const fake = fakeCourses(courseOf({ documents: [CED] }));
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).propose_units!;
		const result = await tool.execute("call_plan", { sections: [{ title: "", points: [] }] } as never);
		assert.equal(result.isError, true);
		assert.equal(fake.calls.savePlan.length, 0);
	});

	it("revises the confirmed list inside a practice sitting, saved UNCONFIRMED", async () => {
		const fake = fakeCourses(courseOf({ documents: [CED] }));
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers, WEAK)).propose_units!;
		const result = await tool.execute("call_plan", { sections: DRAFT } as never);
		assert.equal(result.isError, undefined);
		assert.equal(fake.calls.savePlan.length, 1);
		assert.equal(fake.calls.savePlan[0]!.confirm, false);
		assert.deepEqual(fake.calls.savePlan[0]!.draft, DRAFT);
		assert.equal(
			fake.current().planConfirmed,
			false,
			"a revision in a sitting pauses questions until the learner confirms",
		);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /UNCONFIRMED/);
		assert.match(text, /sitting pauses/);
	});
});

// ── ap_progress ─────────────────────────────────────────────────────────────

describe("ap_progress", () => {
	it("names the setup session and its unconfirmed list, with no queue", async () => {
		const fake = fakeCourses(courseOf({ planConfirmed: false }));
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_progress!;
		const result = await tool.execute("call_p", {} as never);
		assert.equal(result.isError, undefined);
		const text = (result.content[0] as { text: string }).text;
		assert.equal(text.split("\n")[0], "Session: setup");
		assert.match(text, /Units and topics: UNCONFIRMED/);
		assert.doesNotMatch(text, /Queue:/);
	});

	it("reports the practice sitting's label, readiness, and scoped queue", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const sitting: ApSitting = { scope: { type: "topic", topicId: "t_solid" }, kind: "mcq" };
		const tool = apTools(ctxOf(fake.courses, papers.papers, sitting)).ap_progress!;
		const result = await tool.execute("call_p", {} as never);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /^Session: practice — AP Calculus BC · 1\.3 Estimating · multiple-choice$/m);
		assert.match(text, /Ready: 25% \(1\/4 points solid\)/);
		assert.match(text, /Unit 1 Limits: 33% \(1\/3\)/);
		assert.match(text, /Unit 2 Derivatives: 0% \(0\/1\)/);
		assert.match(text, /^t_solid · review · Unit 1 Limits › 1\.3 Estimating$/m);
	});

	it("lists every unit and topic with its id, text and source when full is true", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_progress!;
		const result = await tool.execute("call_p", { full: true } as never);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /^Units and topics:$/m);
		assert.match(text, /^unit_limits · Unit 1 Limits$/m);
		assert.match(text, /^  t_solid · 1\.3 Estimating · p\. 16$/m);
		assert.match(text, /^unit_deriv · Unit 2 Derivatives$/m);
		assert.match(text, /^  t_gap · 2\.1 Definition · p\. 30$/m);
	});

	it("says when no list has been proposed yet", async () => {
		const fake = fakeCourses(courseOf({ planConfirmed: false, sections: [] }));
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_progress!;
		const result = await tool.execute("call_p", {} as never);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /Units and topics: none proposed yet/);
	});

	it("marks a recorded document missing on this computer", async () => {
		const fake = fakeCourses(courseOf({ documents: [CED] }));
		const papers = fakePapers({ absent: ["ced.pdf"] });
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_progress!;
		const result = await tool.execute("call_p", {} as never);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /ced\.pdf · ced · Course and Exam Description · MISSING on this computer/);
	});

	it("lists a present document by page count", async () => {
		const fake = fakeCourses(courseOf({ documents: [CED] }));
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_progress!;
		const result = await tool.execute("call_p", {} as never);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /ced\.pdf · ced · Course and Exam Description · 3 pages/);
	});

	it("reports a sitting whose scope no longer exists", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const sitting: ApSitting = { scope: { type: "unit", unitId: "unit_gone" }, kind: "mcq" };
		const tool = apTools(ctxOf(fake.courses, papers.papers, sitting)).ap_progress!;
		const result = await tool.execute("call_p", {} as never);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /the unit this sitting was started on is no longer in the course/);
	});
});

// ── ap_mcq ──────────────────────────────────────────────────────────────────

describe("ap_mcq", () => {
	function assertNoMutation(calls: FakeCourseCalls) {
		assert.equal(calls.savePlan.length, 0);
		assert.equal(calls.recordResult.length, 0);
		assert.equal(calls.putDocument.length, 0);
	}

	it("REFUSES when the course does not exist", async () => {
		const fake = fakeCourses(courseOf());
		fake.courses.get = () => null;
		const papers = fakePapers();
		const tool = asking(apTools(ctxOf(fake.courses, papers.papers, WEAK)), "mcq");
		const result = await tool.execute("call_q", MCQ_INPUT as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /not found/i);
		assertNoMutation(fake.calls);
	});

	it("REFUSES before the unit and topic list is confirmed", async () => {
		const fake = fakeCourses(courseOf({ planConfirmed: false }));
		const papers = fakePapers();
		const tool = asking(apTools(ctxOf(fake.courses, papers.papers, WEAK)), "mcq");
		const result = await tool.execute("call_q", MCQ_INPUT as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /not confirmed/i);
		assertNoMutation(fake.calls);
	});

	it("REFUSES in the setup session", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = asking(apTools(ctxOf(fake.courses, papers.papers)), "mcq");
		const result = await tool.execute("call_q", MCQ_INPUT as never);
		assert.equal(result.isError, true);
		assert.equal(
			(result.details as { problems: string[] }).problems[0],
			"this is the setup session — questions are asked in a practice sitting started from the course page",
		);
		assertNoMutation(fake.calls);
	});

	it("REFUSES a topic id not in the confirmed list", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = asking(apTools(ctxOf(fake.courses, papers.papers, WEAK)), "mcq");
		const result = await tool.execute("call_q", { ...MCQ_INPUT, topicId: "t_ghost" } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /not in the confirmed list/);
		assertNoMutation(fake.calls);
	});

	it("REFUSES a topic outside the sitting's scope", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const sitting: ApSitting = { scope: { type: "unit", unitId: "unit_limits" }, kind: "mcq" };
		const tool = asking(apTools(ctxOf(fake.courses, papers.papers, sitting)), "mcq");
		const result = await tool.execute("call_q", { ...MCQ_INPUT, topicId: "t_gap" } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /outside this sitting's scope/);
		assertNoMutation(fake.calls);
	});

	it("REFUSES an authoring-invalid question", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = asking(apTools(ctxOf(fake.courses, papers.papers, WEAK)), "mcq");
		const result = await tool.execute("call_q", { ...MCQ_INPUT, options: MCQ_INPUT.options.slice(0, 3) } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /exactly four options/);
		assertNoMutation(fake.calls);
	});

	it("poses the pending question and ends the turn exactly like recall", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = asking(apTools(ctxOf(fake.courses, papers.papers, WEAK)), "mcq");
		const result = await tool.execute("call_q", { ...MCQ_INPUT, details: "Factor first." } as never);
		assert.equal(result.isError, undefined);
		assert.equal(result.terminate, true);
		assert.match((result.content[0] as { text: string }).text, /Question posed/);
		assert.equal(tool.executionMode, "sequential");
		assertNoMutation(fake.calls);
	});
});

// ── ap_record_result ────────────────────────────────────────────────────────

describe("ap_record_result", () => {
	it("REFUSES in a setup session without calling the store", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers)).ap_record_result!;
		const result = await tool.execute("call_r", { topicId: "t_unchecked", result: "correct" } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /setup session/);
		assert.equal(fake.calls.recordResult.length, 0);
	});

	it("REFUSES a topic outside the sitting's scope", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const sitting: ApSitting = { scope: { type: "unit", unitId: "unit_limits" }, kind: "mcq" };
		const tool = apTools(ctxOf(fake.courses, papers.papers, sitting)).ap_record_result!;
		const result = await tool.execute("call_r", { topicId: "t_gap", result: "correct" } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /outside this sitting's scope/);
		assert.equal(fake.calls.recordResult.length, 0);
	});

	it("records the outcome and reports the topic's status and overall readiness", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const tool = apTools(ctxOf(fake.courses, papers.papers, WEAK)).ap_record_result!;
		const result = await tool.execute("call_r", { topicId: "t_unchecked", result: "correct" } as never);
		assert.equal(result.isError, undefined);
		assert.deepEqual(fake.calls.recordResult[0], {
			id: "ap_course_1",
			topicId: "t_unchecked",
			result: "correct",
			chatId: "chat_now",
		});
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /solid/);
		assert.match(text, /readiness/i);
		assert.deepEqual(result.details, { text, result: "correct" }, "the learner sees a ✓ and no explanation");
	});

	it("REFUSES a miss without the explanation the learner reads, and hands it to them when given", async () => {
		for (const outcome of ["wrong", "dontKnow"] as const) {
			const fake = fakeCourses(courseOf());
			const tool = apTools(ctxOf(fake.courses, fakePapers().papers, WEAK)).ap_record_result!;
			const refused = await tool.execute("call_r", { topicId: "t_unchecked", result: outcome, explanation: " " } as never);
			assert.equal(refused.isError, true);
			assert.match((refused.details as { problems: string[] }).problems[0]!, /in `explanation`/);
			assert.equal(fake.calls.recordResult.length, 0);

			const told = await tool.execute("call_r", { topicId: "t_unchecked", result: outcome, explanation: "The limit is 2, not 0." } as never);
			assert.equal((told.details as { explanation?: string }).explanation, "The limit is 2, not 0.");
			assert.equal(fake.calls.recordResult.length, 1);
		}
	});
});

// ── ap_index_papers ─────────────────────────────────────────────────────────

interface SpawnedIndexJob {
	kind: string;
	input: unknown;
	toolCallId: string;
}

/** A jobs context that records dispatches instead of spawning runners. */
function fakeJobContext(): { jobs: NonNullable<ApToolContext["jobs"]>; spawned: SpawnedIndexJob[] } {
	const spawned: SpawnedIndexJob[] = [];
	let n = 0;
	const jobStore = {
		findJobByToolCallId: () => null,
		createJob: (init: {
			kind: JobRecord["kind"];
			chatId: string;
			toolCallId: string;
			input?: unknown;
		}) => ({
			id: `job_${++n}`,
			status: "running",
			activity: "starting",
			createdAt: "2026-11-14T00:00:00.000Z",
			updatedAt: "2026-11-14T00:00:00.000Z",
			...init,
		}),
	} as unknown as JobStore;
	return {
		jobs: {
			chatId: "chat_now",
			jobStore,
			spawn: (job, input) => spawned.push({ kind: job.kind, input, toolCallId: job.toolCallId }),
		},
		spawned,
	};
}

describe("ap_index_papers", () => {
	it("REFUSES inside a sitting with its own message and spawns nothing", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const { jobs, spawned } = fakeJobContext();
		const tool = apTools({ ...ctxOf(fake.courses, papers.papers, WEAK), jobs }).ap_index_papers!;
		const result = await tool.execute("call_idx", {} as never);
		assert.equal(result.isError, true);
		assert.equal(
			(result.details as { problems: string[] }).problems[0],
			"Papers are indexed only in a setup or papers session, not during a sitting.",
		);
		assert.equal(spawned.length, 0, "a sitting refusal never dispatches a job");
	});

	it("REFUSES until the unit and topic list is confirmed", async () => {
		const fake = fakeCourses(courseOf({ planConfirmed: false }));
		const papers = fakePapers();
		const { jobs, spawned } = fakeJobContext();
		const tool = apTools({ ...ctxOf(fake.courses, papers.papers), jobs }).ap_index_papers!;
		const result = await tool.execute("call_idx", {} as never);
		assert.equal(result.isError, true);
		assert.equal(
			(result.details as { problems: string[] }).problems[0],
			"confirm the unit and topic list first — questions are tagged against it",
		);
		assert.equal(spawned.length, 0, "an unconfirmed plan never dispatches a job");
	});

	it("dispatches one ap_index job with the course id and acks fire-and-forget", async () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const { jobs, spawned } = fakeJobContext();
		const tool = apTools({ ...ctxOf(fake.courses, papers.papers), jobs }).ap_index_papers!;
		const result = await tool.execute("call_idx", {} as never);

		assert.equal(result.isError, undefined);
		assert.deepEqual(spawned, [
			{ kind: "ap_index", input: { courseId: "ap_course_1" }, toolCallId: "call_idx" },
		]);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /^Dispatched \(job job_1\)\./);
		assert.match(text, /fire-and-forget/);
	});
});

// ── the agent factory ───────────────────────────────────────────────────────

describe("createApAgent", () => {
	it("carries the registry and forwards the web switch", () => {
		const fake = fakeCourses(courseOf());
		const papers = fakePapers();
		const ctx = { ...ctxOf(fake.courses, papers.papers, WEAK), jobs: JOBS, search: () => null };
		const on = createApAgent(ctx, { engine: fauxEngine() });
		const onNames = on.state.tools.map((tool) => tool.name);
		for (const name of Object.keys(apTools(ctx))) {
			assert.ok(onNames.includes(name), `${name} reaches the agent`);
		}
		assert.ok(onNames.includes("web_search") && onNames.includes("web_fetch"), "the search seam reaches the registry");

		const off = createApAgent(ctx, { engine: fauxEngine(), toolToggles: { web: false } });
		const offNames = off.state.tools.map((tool) => tool.name);
		assert.ok(!offNames.includes("web_search") && !offNames.includes("web_fetch"));
		assert.ok(offNames.includes("ap_question"));
	});
});