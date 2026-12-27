/**
 * question-core — the question contract + pure grading logic. No framework
 * imports, no UI: everything here is deterministic and unit-testable.
 *
 * The TypeBox schemas below are the tool INPUT contracts (agent/tools
 * declares the tools against them); the browser validates, shuffles, and
 * grades with these functions, then sends the verdict back as the tool
 * output via addToolOutput:
 *   1. The teacher model calls the `quiz` tool (question + options +
 *      correctAnswer + explanation). No server execute → the call lands in
 *      the UI as a typed tool part in `input-available` state.
 *   2. The learner answers in the card; the client grades with this module.
 *   3. addToolOutput sends the verdict (selection + correctness + note —
 *      never the explanation, the model authored that) back to the model.
 *
 * Because the pending question IS a persisted message part, a session can be
 * exited and resumed mid-question for free.
 */

import { Type, type Static } from "typebox";
import { AP_PART_LABEL_PATTERN } from "./ap-frq.ts";
import { stripModelValueDebris } from "./value-debris.ts";

// ─── shared types ───────────────────────────────────────────────────────────

export interface QuizOption {
	label: string;
	value: string;
	description?: string;
}

// ─── tool input schemas (the question contract) ─────────────────────────────
// Parameter names mirror the prompt docs exactly — keep them in sync.

/** One quiz answer option. Owner ruling (2026-09-26): NO `description`
 *  field — the model reliably used it to leak correctness ("that's not the
 *  gradient", "close but…"), making quizzes answerable by elimination.
 *  Neutral elaboration belongs in the question text or the post-answer
 *  explanation; the option is a bare claim. */
const quizOptionProps = {
	label: Type.String({ description: "Display label for the answer option — a bare claim, no reasoning" }),
	value: Type.Optional(
		Type.String({
			description: "Optional machine-readable value returned for the option. Defaults to the label.",
		}),
	),
};

/** One ask answer option — keeps `description`: ask is ungraded preference
 *  collection, there is no correctness to leak. */
const askOptionProps = {
	...quizOptionProps,
	description: Type.Optional(
		Type.String({ description: "Optional extra detail shown below the option" }),
	),
};

/** GLM wobble guard (owner-approved, 2026-09-26): models sometimes emit
 *  `options` as a JSON-ENCODED STRING instead of an array. Parse it before
 *  use. Shared by the tools' prepareArguments (server, pre-validation) and
 *  normalizeOptions (client — the persisted call keeps the raw string, so
 *  the dock must coerce again). Returns the input untouched when it isn't
 *  a parseable array — validation then reports honestly. */
export function parseOptionsIfString<T>(options: string | T[] | undefined): unknown {
	if (typeof options !== "string") return options;
	try {
		const parsed: unknown = JSON.parse(options);
		if (Array.isArray(parsed)) return parsed;
	} catch {
		/* not JSON — fall through untouched */
	}
	return options;
}

/** The same GLM wobble guard for ask-form parts: a part's `options` can be
 *  a JSON-encoded string exactly like a top-level list. Parse each part's
 *  options pre-validation; unparseable values pass through untouched so
 *  validation reports honestly. Pure; returns the same reference when
 *  nothing needed healing. */
export function healAskPartOptions<T>(input: T): T {
	if (!input || typeof input !== "object" || Array.isArray(input)) return input;
	const record = input as { parts?: unknown };
	if (!Array.isArray(record.parts)) return input;
	let changed = false;
	const parts = record.parts.map((part) => {
		if (!part || typeof part !== "object" || Array.isArray(part)) return part;
		const p = part as { options?: unknown };
		if (typeof p.options !== "string") return part;
		const parsed = parseOptionsIfString(p.options);
		if (parsed === p.options) return part;
		changed = true;
		return { ...(part as object), options: parsed };
	});
	if (!changed) return input;
	return { ...(input as object), parts } as T;
}

// ─── cross-field authoring validation (tool-schema refinements) ──────────
// Enforced at the tool-call boundary (see the superRefines below): an invalid
// question NEVER reaches the learner — the SDK returns the validation error
// to the teacher as a tool result and the teacher retries. The rules mirror
// the grading path exactly (normalizeOptions / coerceCorrectAnswer /
// resolveCorrect), so schema-valid ⇔ gradeable.

/** Option sanity shared by quiz + ask: labels non-empty, resolved values
 *  (trimmed `value`, falling back to the trimmed label — exactly how
 *  normalizeOptions keys them) distinct. Returns the problems plus the
 *  resolved keys for the correctAnswer check. */
function optionProblems(
	options: Array<{ label: string; value?: string }>,
): { problems: string[]; keys: string[] } {
	const problems: string[] = [];
	const keys: string[] = [];
	options.forEach((option, i) => {
		const label = option.label.trim();
		if (label.length === 0) {
			problems.push(`options[${i}].label is empty — every option needs a label.`);
			return;
		}
		const key = option.value?.trim() || label;
		if (keys.includes(key)) {
			problems.push(`Two options resolve to the same value "${key}" — options must be distinct.`);
		}
		keys.push(key);
	});
	return { problems, keys };
}

/** ask options: the shared sanity, nothing more (ask is not graded). */
export function askOptionProblems(options: Array<{ label: string; value?: string }>): string[] {
	return optionProblems(options).problems;
}

/** The full quiz authoring contract: option sanity + correctAnswer must be
 *  gradeable. Empty result = a quiz the dock can arm and grade faithfully. */
export function quizInputProblems(input: {
	options: Array<{ label: string; value?: string }>;
	correctAnswer: string | string[];
	multiSelect?: boolean;
}): string[] {
	const { problems, keys } = optionProblems(input.options);

	// Preserve exact option keys before trying copy-syntax cleanup — the
	// same option-aware coercion runs at the display and grading seams.
	const entries = coerceCorrectAnswer(input.correctAnswer, keys);
	const unique = [...new Set(entries)];
	if (unique.length === 0 || unique.some((v) => v.length === 0)) {
		problems.push("correctAnswer is required — provide the value (or label) of the correct option(s).");
		return problems;
	}
	for (const v of unique) {
		if (!keys.includes(v)) {
			problems.push(
				`correctAnswer "${v}" does not match any option value. Valid values: ${keys.map((k) => `"${k}"`).join(", ")}. ` +
					"Copy the exact value (or label) of the intended option — never a paraphrase or slug.",
			);
		}
	}
	if (unique.length > 1 && input.multiSelect !== true) {
		problems.push(
				`correctAnswer lists ${unique.length} values but multiSelect is not true — a single-select question with several ` +
					"correct answers can never be answered correctly. Set multiSelect: true, or make exactly one option correct.",
		);
	}
	return problems;
}

// The SHARED quiz authoring fields — everything except `nodeId`. The probe
// and teach agents use DIFFERENT tools under the same name (docs/probe-teach-
// split.md §1): the prober's quiz has NO nodeId field at all (there is no
// map to position on), the teacher's adds it (the position signal — the
// per-session tree validation runs in the tool's execute, tools.ts).
// Grading rules are identical, single-sourced here. The cross-field
// authoring contract (quizInputProblems, above) is enforced at the
// tool-call boundary in execute — TypeBox carries the structure to the
// model, the problems function carries the refinements.
//
// Argument-order ruling (owner, 2026-09-25): the explanation is REASONING,
// and reasoning happens BEFORE the answer is chosen — models emit tool
// args in schema order, so explanation sits immediately BEFORE correctAnswer.
// (All consumers read by key; the order is authoring guidance, nothing else.)
export const quizInputBase = Type.Object({
	question: Type.String({
		description:
			"The single quiz question to ask. ONE question per turn: ask, then end your turn — the answer determines the next question.",
	}),
	options: Type.Array(Type.Object(quizOptionProps), {
		minItems: 2,
		description:
			"REQUIRED. The answer options (2 or more) as a JSON ARRAY of option objects — never a " +
			"JSON-encoded string. Options only — there is no free-text mode. " +
			"Give each option a stable `value`; you reference the correct one by that value in correctAnswer. " +
			"Never add your own 'I don't know' option — that choice is added for you.",
	}),
	multiSelect: Type.Optional(
		Type.Boolean({
			description: "Set to true when more than one option is correct and the learner must select all of them.",
		}),
	),
	explanation: Type.String({
		description:
			"REQUIRED. Explanation revealed AFTER the learner answers (shown whether they got it right or wrong). " +
			"Use it to reinforce why the correct answer is correct. It is written BEFORE correctAnswer by design: " +
			"reason it out first, then commit the answer the reasoning supports.",
	}),
	correctAnswer: Type.Union([Type.String(), Type.Array(Type.String())], {
		description:
			"REQUIRED. The correct answer as the option value(s) — the `value` field of the option you intend. " +
			'Single-select: a single string (e.g. "mercury"). Multi-select: an array of strings (e.g. ["belize", "niue"]); ' +
			"the learner is only correct if their selection matches this set exactly. " +
			"Always pass the value, not a position number — this is self-checking and prevents miscounting. " +
			"A value that matches no option fails validation and the call is returned to you to fix.",
	}),
	details: Type.Optional(
		Type.String({ description: "Optional extra context or instructions shown under the question." }),
	),
});

// The TEACH-side quiz object: the shared base + the plan-position field
// + the ROLE field (owner design 2026-10-03, "two questions per teaching
// unit"): `type` declares the question's role in the cycle. The ROLE
// DOCTRINE lives in the system prompt (owner: tool descriptions stay
// purely MECHANICAL — no instructions on what the questions should be);
// the enum's one-liners below say only WHEN each kind fires.
// nodeId means "this question is ABOUT this node" — a position signal,
// never a completion signal (docs/archive/probe-teach-split.md §3). BOTH teaching
// types carry it. The cross-field authoring contract (the Gate-3
// hardening: a quiz whose correctAnswer can't be graded NEVER reaches the
// learner — schema-valid ⇔ gradeable, the rules exactly what the grading
// path accepts) runs at the CALL BOUNDARY in the tool's execute:
// quizInputProblems here, the per-session plan-nodeId validation in
// tools.ts (it reads the live chat record, which this core never touches).
export const QUIZ_QUESTION_TYPES = ["predict", "check"] as const;
export type QuizQuestionType = (typeof QUIZ_QUESTION_TYPES)[number];

/** Normalize a persisted quiz `type` (display seam): old records carry
 *  none, and unhealable wobble degrades to undefined — callers render
 *  "Quiz" and the check-style card. The debris strip (whitehead,
 *  2026-10-09) heals the recorded `"\"predict\""` wobble — a raw
 *  persisted record displays its intended role. */
export function normalizeQuizType(raw: unknown): QuizQuestionType | undefined {
	if (typeof raw !== "string") return undefined;
	const v = stripModelValueDebris(raw);
	return v === "predict" ? "predict" : v === "check" ? "check" : undefined;
}

/** The reveal law as a pure predicate (owner 2026-10-03; explain joined
 *  2026-10-09): a teach-phase CHECK collapses behind the "Check your
 *  understanding" reveal — a prediction NEVER does (it precedes the
 *  teaching and gates it; collapsing it would invert the cycle), and
 *  neither do probe/plan questions or ask. Both teach quizzing tools
 *  (quiz and explain) obey the same law. chat.tsx calls this for its
 *  pending question; the reading-thinking field mounts on the same
 *  truth. Records that predate the `type` field carry none — they render
 *  as checks, the standing default. */
export function questionNeedsReveal(tool: string, rawInput: unknown, phase: string): boolean {
	if ((tool !== "quiz" && tool !== "explain") || phase !== "teach") return false;
	return normalizeQuizType((rawInput as { type?: unknown } | null)?.type) !== "predict";
}

/** The teaching-cycle role field, shared VERBATIM by both teach quizzing
 *  tools (owner, 2026-10-09: explain gains the cycle's types — a
 *  free-recall check collapses behind the reveal exactly like a quiz
 *  check; a prediction never does). Bare words, never quoted (the
 *  quote-copy wobble — see the whitehead pins, tests/tool-heal.test.ts). */
const predictCheckType = Type.Union([Type.Literal("predict"), Type.Literal("check")], {
	description:
		"REQUIRED — the question's role in the teaching cycle, as a bare word (no quotes): predict = posed BEFORE " +
		"you teach the step (its own turn; the learner answers, then your teaching resolves it — arrives open, never " +
		"collapsed); check = posed AFTER the step's teaching is complete (arrives collapsed behind the Check your " +
		"understanding reveal). ONE question per turn either way.",
});


/** The TEACH-side quiz object. The required pair leads the property
 *  order (owner, 2026-10-09): glm-5.3 dropped `type`/`nodeId` on long
 *  calls BECAUSE they trailed every content field — fields generated
 *  first get dropped least. The order is also the authoring order:
 *  commit to the node and the question's role, then write the question. */
export const quizInputObject = Type.Object({
	type: predictCheckType,
	nodeId: Type.String({
		description:
			"REQUIRED plan-tree node id this question is about — must EXACTLY match one of this session's " +
			"plan_init node slugs (validated at call time; a mismatched id is rejected back to you). " +
			"The lesson's position on the map derives from these tags (the node the latest tagged question is about is " +
			"where the map stands; earlier ones count as visited). A node takes as many questions as it deserves: stay on " +
			"one node for as many turns as the understanding needs — one reasoning step at a time, never rush forward. " +
			"For off-map checks use ask_user_question.",
	}),
	...quizInputBase.properties,
});

/** The PROBE-side quiz declaration: the shared authoring contract, no
 *  nodeId and no `type` field at all — the session's map doesn't exist
 *  yet, and probing has exactly ONE question role (owner 2026-10-03: the
 *  prober keeps its own tool; the teaching cycle's types stay with the
 *  teacher, so nothing invites misuse). Structurally identical to
 *  quizInputBase (the old superRefine never reached the wire — it ran at
 *  the call boundary, where quizInputProblems runs now). */
export const probeQuizInputSchema = quizInputBase;

/** The DISPLAY parse for persisted quiz calls (tool-parts.ts): the base
 *  + `type` as an OPTIONAL plain string (old records carry none, and
 *  Value.Clean keeps a key only when the schema knows it — the dock would
 *  otherwise lose the role it renders and gates by). Normalization is
 *  normalizeQuizType at the read seam; nodeId stays stripped (unknown
 *  key). The PROBE quiz parses against the bare base — probe calls carry
 *  no type. */
export const quizDisplayInputSchema = Type.Object({
	...quizInputBase.properties,
	type: Type.Optional(Type.String()),
});

// ─── the explain tool (free-recall quizzing, owner 2026-09-27) ─────────────
//
// Quiz mechanics WITHOUT options: the learner answers in his own words.
// The SYCOPHANCY MITIGATION is structural — the model commits to the full
// correct answer BEFORE posing (the commitment rides the persisted call
// args, is revealed to the learner on submit, and is restated in the answer
// result the model grades against; the client never grades free text).
// ONE committed answer, reasoning included (owner ruling 2026-09-27: the
// separate explanation field was quiz remnant — collapsed away).
// Mechanics doctrine lives in the TOOL DESCRIPTIONS (pi-native ruling),
// not in the system prompt.

export const explainInputBase = Type.Object({
	question: Type.String({
		description:
			"The single question to ask. ONE question per turn: ask, then end your turn — the answer determines the next.",
	}),
	correctAnswer: Type.String({
		description:
			"REQUIRED. The full correct answer in your own words, reasoning included — COMMITTED before the learner " +
			"ever sees the question. The commitment is immutable: when his answer returns, grade it strictly against this " +
			"text — never revise the commitment after seeing his words, and never mark a wrong answer right to be kind. " +
			"It is shown to him on submit; your next reply grades the nuance of what he wrote.",
	}),
	details: Type.Optional(
		Type.String({ description: "Optional extra context or instructions shown under the question." }),
	),
});

/** The TEACH-side explain object: base + the plan-position field (same
 *  semantics as the quiz's nodeId — the seam recognizes BOTH tools). */
/** The TEACH-side explain object: base + the teaching-cycle role field
 *  and the plan-position field (same semantics as the quiz's — the seam
 *  recognizes BOTH tools). The required pair leads the property order,
 *  exactly as the teach quiz's (owner, 2026-10-09). */
export const explainInputObject = Type.Object({
	type: predictCheckType,
	nodeId: Type.String({
		description:
			"REQUIRED plan-tree node id this question is about — must EXACTLY match one of this session's " +
			"plan_init node slugs (validated at call time; a mismatched id is rejected back to you). " +
			"The lesson's position on the map derives from these tags (the node the latest tagged question is about is " +
			"where the map stands; earlier ones count as visited). A node takes as many questions as it deserves: stay on " +
			"one node for as many turns as the understanding needs — one reasoning step at a time, never rush forward. " +
			"For off-map checks use ask_user_question.",
	}),
	...explainInputBase.properties,
});

/** The DISPLAY parse for persisted explain calls (tool-parts.ts): the
 *  base + `type` as an OPTIONAL plain string — exactly the quiz display
 *  pattern. Old records carry none; questionNeedsReveal treats them as
 *  checks (the standing default). nodeId stays stripped (unknown key).
 *  The PROBE recall parses against the bare base. */
export const explainDisplayInputSchema = Type.Object({
	...explainInputBase.properties,
	type: Type.Optional(Type.String()),
});

/** The explain authoring contract: the commitment must exist. Empty
 *  result = an explain the dock can arm and the model can grade against. */
export function explainInputProblems(input: { correctAnswer: string }): string[] {
	if (input.correctAnswer.trim().length === 0) {
		return ["correctAnswer is required — commit to the full correct answer BEFORE posing the question."];
	}
	return [];
}

// ─── the AP multiple-choice question (AP prep stage 1) ─────────────────────
//
// Four options, exactly one correct, and a note per option. The correct
// answer and the notes are the model's COMMITMENT: the learner never sees
// either, and the dock never grades in the UI — the recorded result is
// the verdict. The commitment rides the persisted call args like practice's
// hidden modelSolution; only `details` is the visible channel.

export const apMcqInputObject = Type.Object({
	topicId: Type.String({
		description:
			"REQUIRED — the official topic this question checks, exactly as it appears in the course plan.",
	}),
	question: Type.String({
		description:
			"The single multiple-choice question to ask.",
	}),
	options: Type.Array(Type.Object(quizOptionProps), {
		minItems: 4,
		maxItems: 4,
		description:
			"REQUIRED — exactly four answer options as a JSON ARRAY of option objects — never a JSON-encoded string. " +
			"Give each option a stable `value`; you reference the correct one by that value in correctAnswer. " +
			"Never add your own 'I don't know' option — that choice is added for you.",
	}),
	correctAnswer: Type.String({
		description:
			"REQUIRED. The correct option's value — the `value` field of the one option you intend. This is a " +
			"COMMITMENT: it is NEVER shown to the learner. Grade his answer against it when it returns.",
	}),
	optionNotes: Type.Array(
		Type.String({
			description:
				"One note for the option at the same position in `options` — why it is right or wrong. NEVER shown " +
				"to the learner; it is your grading commitment.",
		}),
		{
			minItems: 4,
			maxItems: 4,
			description:
				"REQUIRED — exactly four notes, one per option in order (optionNotes[i] belongs to options[i]). " +
				"NEVER shown to the learner.",
		},
	),
	details: Type.Optional(
		Type.String({
			description:
				"Optional extra context shown under the question. This is the VISIBLE channel: use it for any " +
				"short text the learner should see with the question.",
		}),
	),
	figure: Type.Optional(
		Type.String({
			description:
				"Optional: the id of a finished figure this tutor drew in this session and has looked at with " +
				"ap_view_figure; it is shown with the question. A figure from another session, an unfinished or " +
				"failed drawing, and one not looked at are refused.",
		}),
	),
});

export type ApMcqToolInput = Static<typeof apMcqInputObject>;

// ─── the AP free-response question (AP prep stage 2) ───────────────────────
//
// A released free-response question, named by id: the question, its pages,
// its parts and its rubric all come from the course's question index, so the
// model's input carries nothing the learner must not see. The learner answers
// part by part (optionally attaching photos of written work); the tutor grades
// against the released rubric afterwards. The app shows no verdict of its own.

export const apFrqInputObject = Type.Object({
	questionId: Type.String({
		description:
			"REQUIRED — the id of the released free-response question to ask, exactly as listed by ap_progress. " +
			"The question, its pages and its parts come from the course's question index.",
	}),
	details: Type.Optional(
		Type.String({
			description:
				"Optional extra context shown under the question. This is the VISIBLE channel: use it for any " +
				"short text the learner should see with the question.",
		}),
	),
});

export type ApFrqToolInput = Static<typeof apFrqInputObject>;

/**
 * The AP authoring contract. Empty result = a question the dock can arm and
 * the tutor can grade. Messages are the model-facing retry text: exact,
 * single-problem sentences (stage 1 brief).
 */
export function apMcqInputProblems(input: unknown): string[] {
	const problems: string[] = [];
	const value = (typeof input === "object" && input !== null ? input : {}) as {
		question?: unknown;
		options?: unknown;
		correctAnswer?: unknown;
		optionNotes?: unknown;
		figure?: unknown;
	};

	if (typeof value.question !== "string" || value.question.trim().length === 0) {
		problems.push("question must not be blank");
	}

	const options = Array.isArray(value.options) ? value.options : [];
	if (options.length !== 4) problems.push("exactly four options are required");

	// The shared option shape (label + optional value), resolved exactly as
	// normalizeOptions keys it: trimmed value, falling back to the label.
	const optionParts = options.map((option) => {
		const record = (typeof option === "object" && option !== null ? option : {}) as {
			label?: unknown;
			value?: unknown;
		};
		const label = typeof record.label === "string" ? record.label.trim() : "";
		const key = typeof record.value === "string" && record.value.trim() ? record.value.trim() : label;
		return { label, key };
	});
	const labels = optionParts.map((option) => option.label);
	if (labels.some((label) => label.length === 0) || new Set(labels).size !== labels.length) {
		problems.push("option labels must be non-empty and distinct");
	}

	// Reuse the quiz correctAnswer resolution: the model may paste a value,
	// a label, or a JSON-ish string; it must land on exactly one option.
	const keys = optionParts.map((option) => option.key);
	const entries =
		typeof value.correctAnswer === "string" ? coerceCorrectAnswer(value.correctAnswer, keys) : [];
	const matches = entries.length === 1 ? keys.filter((key) => key === entries[0]).length : 0;
	if (entries.length !== 1 || matches !== 1) problems.push("correctAnswer must match exactly one option");

	const notes = Array.isArray(value.optionNotes) ? value.optionNotes : [];
	if (notes.length !== 4) problems.push("exactly four option notes are required, one per option");
	if (notes.some((note) => typeof note !== "string" || note.trim().length === 0)) {
		problems.push("option notes must not be blank");
	}
	if (typeof value.figure === "string" && value.figure.trim().length === 0) {
		problems.push("figure must not be blank");
	}
	return problems;
}

// ─── the generated AP free-response question (AP prep stage 3) ─────────────
//
// A free-response question the tutor writes itself: the stem, the parts, each
// part's committed answer and its committed rubric points all ride the call.
// Those commitments are the grading standard and NEVER reach a screen — the
// display projection strips them, and ap-frq's generatedScoringQuestion
// adapts the rubric for the same per-point scoring released questions use.

export const apFrqGenInputObject = Type.Object({
	title: Type.String({
		description: 'REQUIRED — a short label for the question, e.g. "Rates of change in a cooling model".',
	}),
	stem: Type.String({
		description: "REQUIRED — the shared setup the learner reads before answering the parts.",
	}),
	parts: Type.Array(
		Type.Object({
			label: Type.String({
				description:
					'The part\'s label: one lower-case letter, a sub-part hyphenated (e.g. "a", "c-i"). ' +
					"Labels must be distinct within the question.",
			}),
			prompt: Type.String({
				description: "What the learner is asked in this part — shown with the question.",
			}),
			topicId: Type.String({
				description:
					"REQUIRED — the one listed course topic this part tests, exactly as it appears in the course plan.",
			}),
			answer: Type.String({
				description:
					"REQUIRED. The committed model answer for this part — NEVER shown to the learner. " +
					"Grade the learner's answer strictly against it.",
			}),
			points: Type.Array(
				Type.String({
					description:
						"One rubric point — a single thing the learner must do to earn it. NEVER shown to the learner.",
				}),
				{
					minItems: 1,
					description:
						"REQUIRED — the committed rubric points for this part (at least one). NEVER shown to the learner.",
				},
			),
		}),
		{
			minItems: 1,
			maxItems: 6,
			description: "REQUIRED — one to six parts, answered together in one sitting.",
		},
	),
	figure: Type.Optional(
		Type.String({
			description:
				"Optional: the id of a finished figure this tutor drew in this session and has looked at with " +
				"ap_view_figure; it is shown with the question. A figure from another session, an unfinished or " +
				"failed drawing, and one not looked at are refused.",
		}),
	),
	details: Type.Optional(
		Type.String({
			description:
				"Optional extra context shown under the question. This is the VISIBLE channel: use it for any " +
				"short text the learner should see with the question.",
		}),
	),
});

export type ApFrqGenToolInput = Static<typeof apFrqGenInputObject>;

/** What a screen may show of a generated question: no answer, no points. */
export interface ApFrqGenDisplay {
	title: string;
	stem: string;
	parts: { label: string; prompt: string }[];
	figure?: string;
	details?: string;
}

export function apFrqGenDisplay(input: ApFrqGenToolInput): ApFrqGenDisplay {
	return {
		title: input.title,
		stem: input.stem,
		// Normalised exactly as generatedScoringQuestion normalises it: the
		// learner's answer comes back keyed by the label the form displays, so
		// a raw " A " here would never match the rubric's "a".
		parts: input.parts.map((part) => ({
			label: part.label.trim().toLowerCase(),
			prompt: part.prompt,
		})),
		...(input.figure === undefined ? {} : { figure: input.figure }),
		...(input.details === undefined ? {} : { details: input.details }),
	};
}

/**
 * The generated-question authoring contract. Empty result = a question whose
 * committed rubric can be graded and whose visible projection can be posed.
 * Every problem is reported, in the brief's order (title, stem, part count,
 * labels, then each part's prompt, answer and points, then blank points), and
 * a part is named by its normalised label.
 */
export function apFrqGenInputProblems(input: ApFrqGenToolInput): string[] {
	const problems: string[] = [];

	if (typeof input.title !== "string" || input.title.trim().length === 0) {
		problems.push("title must not be blank");
	}
	if (typeof input.stem !== "string" || input.stem.trim().length === 0) {
		problems.push("stem must not be blank");
	}

	const parts = Array.isArray(input.parts) ? input.parts : [];
	if (parts.length < 1 || parts.length > 6) {
		problems.push("between one and six parts are required");
	}

	const labels = parts.map((part) =>
		typeof part.label === "string" ? part.label.trim().toLowerCase() : "",
	);
	if (labels.some((label) => !AP_PART_LABEL_PATTERN.test(label)) || new Set(labels).size !== labels.length) {
		problems.push("part labels must be one lower-case letter, sub-parts hyphenated, and distinct");
	}

	for (const [index, part] of parts.entries()) {
		if (typeof part.prompt !== "string" || part.prompt.trim().length === 0) {
			problems.push(`part "${labels[index]}" needs a prompt`);
		}
	}
	for (const [index, part] of parts.entries()) {
		if (typeof part.answer !== "string" || part.answer.trim().length === 0) {
			problems.push(`part "${labels[index]}" needs a committed answer`);
		}
	}
	for (const [index, part] of parts.entries()) {
		if (!Array.isArray(part.points) || part.points.length < 1) {
			problems.push(`part "${labels[index]}" needs at least one rubric point`);
		}
	}
	const blankPoint = parts.some(
		(part) =>
			Array.isArray(part.points) &&
			part.points.some((point) => typeof point !== "string" || point.trim().length === 0),
	);
	if (blankPoint) problems.push("rubric points must not be blank");

	return problems;
}

/** The tool names that carry the quizzing mechanic — the teach seam
 *  (phases), the plan-position fold, and the pending gate all recognize
 *  whichever is armed. */
export const QUIZ_TOOL_NAMES = ["quiz", "explain"] as const;

/** The TEACHER's quiz declaration (base + the position field). */
export const quizInputSchema = quizInputObject;

// ─── ask forms: the answer presets (issue #59) ──────────────────────────────
//
// `ask_user_question` collects preferences/decisions, not graded answers. A
// learner asked several related things (a goal profile, a table to fill, a
// short checklist) should not have to type a cluster into one box, and the
// tutor should not burn a turn per sub-question: the call can carry a `parts`
// form — 2+ sub-questions, each with a preset answer control, answered in one
// card and submitted once. The preset vocabulary is FIXED so the model can
// never invent a control the dock cannot render.

export const ASK_PART_PRESETS = ["choice", "yesno", "scale", "text", "table"] as const;
export type AskPartPreset = (typeof ASK_PART_PRESETS)[number];

/** The yes/no preset's fixed options (the dock and the answer builder share
 *  this list, so labels can never drift). */
export const YES_NO_OPTIONS: ReadonlyArray<{ label: string; value: string }> = [
	{ label: "Yes", value: "yes" },
	{ label: "No", value: "no" },
];

export const askPartSchema = Type.Object({
	prompt: Type.String({
		description: "The sub-question this part asks — shown above its answer control.",
	}),
	// Explicit literals, not a mapped union: TypeBox's Static over a mapped
	// TLiteral<union> collapses to never (the schema still runs; only the
	// inferred type lied). Same spelling as predictCheckType.
	preset: Type.Union(
		[
			Type.Literal("choice"),
			Type.Literal("yesno"),
			Type.Literal("scale"),
			Type.Literal("text"),
			Type.Literal("table"),
		],
		{
			description:
				"The answer control: choice = options (single or multi); yesno = Yes/No buttons; " +
				"scale = 1–5 buttons; text = a short typed answer (optionally with quick-pick chips); " +
				"table = rows × columns the learner fills in.",
		},
	),
	options: Type.Optional(
		Type.Array(Type.Object(askOptionProps), {
			minItems: 2,
			description:
				"choice preset only: the answer options (2 or more), same shape as a single question's options.",
		}),
	),
	multiSelect: Type.Optional(
		Type.Boolean({ description: "choice preset only: true when more than one option may be picked." }),
	),
	chips: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"text preset only: optional quick-pick answers rendered as buttons that fill the field " +
				'(e.g. "Morning", "Afternoon") — use them whenever a few likely answers cover most learners.',
		}),
	),
	columns: Type.Optional(
		Type.Array(
			Type.Object({
				label: Type.String({ description: "Column heading." }),
				options: Type.Optional(
					Type.Array(Type.String(), {
						description:
							"Optional fixed choices for every cell in this column — the learner picks one; " +
							"omit them to make the column a short-text cell.",
					}),
				),
			}),
			{ minItems: 1, description: "table preset only: the table's columns, left to right." },
		),
	),
	rows: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			description: "table preset only: the table's row labels, top to bottom.",
		}),
	),
	minLabel: Type.Optional(
		Type.String({ description: "scale preset only: what 1 means, shown under the low end." }),
	),
	maxLabel: Type.Optional(
		Type.String({ description: "scale preset only: what 5 means, shown under the high end." }),
	),
});
export type AskPartInput = Static<typeof askPartSchema>;

export const askInputSchema = Type.Object({
	// No `mode` param — the pi original has none: the mode is inferred from
	// whether options are present (the dock does exactly this). One less
	// knob for the model to misuse.
	question: Type.String({
		description:
			"The question to ask the learner — with `parts`, the heading the sub-questions sit under. " +
			"ONE question per turn: ask, then end your turn — the answer determines the next question.",
	}),
	details: Type.Optional(
		Type.String({ description: "Optional extra context or instructions shown under the question." }),
	),
	options: Type.Optional(
		Type.Array(Type.Object(askOptionProps), {
			minItems: 2,
			description:
				"Optional multiple-choice options. Omit for free-form text input. " +
				"The learner can always choose 'Other' and type a custom answer when options are provided.",
		}),
	),
	multiSelect: Type.Optional(
		Type.Boolean({ description: "Set to true to allow multiple answers to the same question." }),
	),
	parts: Type.Optional(
		Type.Array(askPartSchema, {
			minItems: 2,
			description:
				"Optional multi-part form: 2 or more sub-questions answered together in one card, each with its own " +
				"preset control. Use it when the learner must give several related answers at once (a profile, a " +
				"table to fill, a checklist) — never to bundle unrelated questions. Do not combine with top-level " +
				"options or multiSelect; put options on the part.",
		}),
	),
});
// Ask's option sanity (labels non-empty, values distinct — ask is not
// graded, but duplicate values break the dock's value keying) plus each
// part's preset requirements run at the call boundary in execute
// (askInputProblems, below).

/** The full ask authoring contract: the single-question option sanity plus
 *  every form part's preset requirements. Empty result = the dock can arm
 *  the question (or form) and every answer is buildable. */
export function askInputProblems(input: {
	options?: Array<{ label: string; value?: string }>;
	multiSelect?: boolean;
	parts?: Array<{
		prompt?: string;
		preset?: string;
		options?: Array<{ label: string; value?: string }>;
		chips?: string[];
		columns?: Array<{ label?: string; options?: string[] }>;
		rows?: string[];
	}>;
}): string[] {
	const problems = askOptionProblems(input.options ?? []);
	const parts = Array.isArray(input.parts) ? input.parts : [];
	if (parts.length === 0) return problems;

	if ((input.options?.length ?? 0) > 0) {
		problems.push("A parts form cannot also carry top-level options — give each part its own options.");
	}
	if (input.multiSelect !== undefined) {
		problems.push("A parts form cannot also carry top-level multiSelect — set multiSelect on the part.");
	}
	if (parts.length < 2) {
		problems.push("parts needs at least two sub-questions — ask a single question without parts.");
	}
	parts.forEach((part, i) => {
		const where = `parts[${i}]`;
		if ((part.prompt ?? "").trim().length === 0) {
			problems.push(`${where}.prompt is empty — every part needs a prompt.`);
		}
		if (part.preset === "choice") {
			const options = part.options ?? [];
			if (options.length < 2) problems.push(`${where} (choice) needs at least two options.`);
			for (const problem of askOptionProblems(options)) problems.push(`${where}: ${problem}`);
		}
		if (part.preset === "text") {
			const seen = new Set<string>();
			(part.chips ?? []).forEach((chip, ci) => {
				const value = chip.trim();
				if (value.length === 0) problems.push(`${where}.chips[${ci}] is empty.`);
				if (seen.has(value)) problems.push(`${where}.chips repeats the answer "${value}".`);
				seen.add(value);
			});
		}
		if (part.preset === "table") {
			const columns = part.columns ?? [];
			const rows = part.rows ?? [];
			if (columns.length === 0) problems.push(`${where} (table) needs at least one column.`);
			if (rows.length === 0) problems.push(`${where} (table) needs at least one row.`);
			columns.forEach((column, ci) => {
				if ((column.label ?? "").trim().length === 0) {
					problems.push(`${where}.columns[${ci}].label is empty.`);
				}
				if (column.options === undefined) return;
				if (column.options.length < 2) {
					problems.push(
						`${where}.columns[${ci}] needs two or more choices, or omit options for a text cell.`,
					);
				}
				const seen = new Set<string>();
				column.options.forEach((choice, oi) => {
					const value = choice.trim();
					if (value.length === 0) problems.push(`${where}.columns[${ci}].options[${oi}] is empty.`);
					if (seen.has(value)) problems.push(`${where}.columns[${ci}] repeats the choice "${value}".`);
					seen.add(value);
				});
			});
			rows.forEach((row, ri) => {
				if (row.trim().length === 0) problems.push(`${where}.rows[${ri}] is empty.`);
			});
		}
	});
	return problems;
}

export type QuizToolInput = Static<typeof quizInputObject>;
export type AskToolInput = Static<typeof askInputSchema>;
export type ExplainToolInput = Static<typeof explainInputObject>;
export type ProbeExplainToolInput = Static<typeof explainInputBase>;


/** A real selected answer, in the order the options were displayed. */
export interface OptionAnswer {
	label: string;
	value: string;
	index: number; // 1-based display index
}

export type QuestionKind = "quiz" | "ask" | "explain" | "frq";
export type SelectMode = "single-select" | "multi-select";
export type QuestionMode = SelectMode | "text";

/** Full question data — stored in the `lh_question` custom entry. */
export interface QuestionData {
	id: string;
	kind: QuestionKind;
	/** quiz only (teach phase, owner 2026-10-03): the question's role in
	 *  the cycle — predict (before the teaching, never collapsed) or check
	 *  (after it, behind the reveal). Absent on probe quizzes and old
	 *  records — everything check-shaped. */
	questionType?: QuizQuestionType;
	question: string;
	context?: string;
	mode: QuestionMode;
	options: QuizOption[]; // display order (post-shuffle)
	// quiz only. NEVER send to the client before answering:
	correctIndices?: number[];
	// explain only. NEVER send to the client before answering:
	committedAnswer?: string;
	// quiz only (the MC "why"). NEVER send to the client before answering:
	explanation?: string;
	createdAt: string;
}

/** One sub-question's answer in an ask form (issue #59). The preset that
 *  produced it is snapshotted so a later reader (the card, the export, the
 *  model) can render the answer without re-parsing the call. */
export interface AskPartAnswer {
	prompt: string;
	preset: AskPartPreset;
	/** choice/yesno: the picked option labels, in display order. */
	picks?: string[];
	/** choice/yesno: the learner's own words through Other. */
	other?: string;
	/** text: the learner's typed/dictated answer. */
	text?: string;
	/** scale: the chosen number, 1–5. */
	scale?: number;
	/** table: one entry per filled cell, row-major. */
	cells?: { row: string; column: string; value: string }[];
}

/** The dock's in-progress state for one ask-form part (pure shape shared by
 *  the form and buildAskPartAnswer; never persisted as-is). */
export interface AskPartFormState {
	/** choice/yesno: selected option indices in display order. */
	selected: number[];
	otherSelected?: boolean;
	other?: string;
	text?: string;
	scale?: number | null;
	/** table: `${rowIndex}:${columnIndex}` → the cell's text or choice. */
	cells?: Record<string, string>;
}

/** The learner's answer — full structured record, stored in `lh_question_answered`.
 *  NO questionId (owner, tool-result diet 2026-10-02): it was the
 *  toolCallId restated — the toolResult message already carries it. */
export interface QuestionAnswerData {
	kind: QuestionKind;
	/** The persisted call's tool NAME (owner, 2026-10-09): probe-phase
	 *  calls are `probe`/`recall`, teach calls `quiz`/`explain` — the
	 *  cards label by it ("Probe"/"Recall"), so the phase boundary is
	 *  visible in the transcript. Absent on pre-rename records: they
	 *  keep the kind-based labels. */
	tool?: string;
	/** quiz only (teach phase): the role snapshot for rendering (a
	 *  prediction tucks its explanation) and later calibration splits.
	 *  Absent on old records and probe answers. */
	questionType?: QuizQuestionType;
	questionText: string;
	options?: { index: number; label: string }[]; // snapshot for rendering
	dontKnow: boolean;
	answers: OptionAnswer[];
	other?: string; // ask: "Other" free text
	text?: string; // ask/explain: text-mode answer
	/** frq only: the learner's answer to each part, in the question's order.
	 *  A blank part is kept as `text: ""` — the part WAS shown and left. */
	parts?: { label: string; text: string }[];
	/** ask only (issue #59): one answer per sub-question of a parts form,
	 *  in the form's order. Absent on single-question asks. */
	partAnswers?: AskPartAnswer[];
	/** frq only: absolute paths of photos of the learner's written work.
	 *  Kept exactly as given; the photo bytes never enter the record. */
	photos?: string[];
	/** Any problem: the saved picture of the handwritten scratch page the
	 *  learner chose to send with this answer (an absolute path). Absent when
	 *  they kept the page to themselves. */
	scratchPage?: string;
	/** frq only (rendering): the answered card replays the released paper
	 *  page — title and file are public, none of it is secret. A generated
	 *  question (`ap_frq_gen`) has no paper, so file and pages are absent. */
	frq?: { questionId: string; title: string; file?: string; pages?: number[] };
	/** The learner's reasoning on the QUESTION (renamed from `note`, owner
	 *  2026-10-03 — "that's what it is"). */
	thinking?: string;
	/** @deprecated the pre-rename key — never written again; old records
	 *  replay through the same types, so it stays declared. Read via
	 *  `thinking ?? note`. */
	note?: string;
	/** The learner's thinking WHILE READING the teaching prose (owner
	 *  2026-10-03) — a separate channel from `thinking`, captured by the
	 *  reading field and riding the check answer. Absent when empty. */
	readingThinking?: string;
	confidence?: number; // quiz only: the learner's stated probability (0-100, raw) that his selected answer is correct — never sent on "I don't know" (owner, 2026-10-01)
	correct?: boolean; // quiz only
	correctIndices?: number[]; // quiz only (rendering)
	committed?: string; // explain only (rendering): the model's committed answer
	explanation?: string; // quiz only (rendering)
	dismissed?: boolean;
	answeredAt: string;
}

/** Client-facing question payload — deliberately omits the answer. */
export interface ClientQuestion {
	id: string;
	kind: QuestionKind;
	question: string;
	context?: string;
	mode: QuestionMode;
	options: QuizOption[];
}

/** What the server passes to the bridge when the learner answers. */
export interface AnswerRequest {
	dontKnow?: boolean;
	values?: string[]; // option values
	other?: string; // ask "Other"
	text?: string; // ask text-mode
	thinking?: string; // the reasoning-on-the-question channel (was `note`)
	readingThinking?: string; // the thinking-while-reading channel (check answers)
	confidence?: number; // quiz only: 0-100 raw probability — 50 is a real coin flip, always sent (owner, 2026-10-01)
	/** frq only: the learner's per-part answers and photo paths. */
	parts?: { label: string; text: string }[];
	photos?: string[];
	/** ask only (issue #59): one answer per sub-question of a parts form. */
	partAnswers?: AskPartAnswer[];
	/** frq only: the released-question block the model never authored (it
	 *  passes only `questionId`) — the caller supplies it from the index so
	 *  the answer record can replay the paper page. A generated question has
	 *  no paper, so file and pages are absent. */
	frq?: { questionId: string; title: string; file?: string; pages?: number[] };
}

/** The confidence slider's snap stops (owner, 2026-10-01): raw probability
 *  that the selected answer is correct, uneven on purpose — resolution
 *  concentrates at the top where the calibration signal lives (90 vs 100
 *  separates knows from mastered). 50 is a genuine coin flip and the
 *  resting default — untouched and deliberate 50 are the same number. */
export const CONFIDENCE_STOPS: readonly number[] = [0, 30, 50, 70, 90, 100];
export const DEFAULT_CONFIDENCE_INDEX = 2;

// ─── dock selection (the client state machine, pure for tests) ─────────────

/** The question dock's selection state (0-based indices in display order). */
export interface DockSelection {
	selected: Set<number>;
	otherSelected: boolean;
	dontKnow: boolean;
}

export const emptyDockSelection = (): DockSelection => ({ selected: new Set(), otherSelected: false, dontKnow: false });

/** In-memory submission snapshot: survives the question form's optimistic
 * unmount, never written to storage. Indices use the call's stable shuffle. */
export interface QuestionFormDraft {
	selection: DockSelection;
	thinking: string;
	other: string;
	text: string;
	confidenceIndex: number;
}

export interface QuestionDraft {
	form?: QuestionFormDraft;
	readingThinking?: string;
}

/**
 * Toggling a listed option. Single-select: the option becomes THE answer and
 * displaces "Other". Multi-select: the option toggles alongside its siblings
 * AND "Other" — selections are independent (picking options must never clear
 * a custom answer, and picking the custom row must never clear them).
 */
export function toggleOption(mode: SelectMode, sel: DockSelection, idx: number): DockSelection {
	if (mode === "multi-select") {
		const selected = new Set(sel.selected);
		if (selected.has(idx)) selected.delete(idx);
		else selected.add(idx);
		return { selected, otherSelected: sel.otherSelected, dontKnow: false };
	}
	return { selected: new Set([idx]), otherSelected: false, dontKnow: false };
}

/**
 * Toggling the ask "Other…" row. Single-select: picking it makes it THE
 * answer, displacing the listed options (the typed text always survives).
 * Multi-select: it toggles alongside the listed selections and clears
 * nothing.
 */
export function toggleOther(mode: SelectMode, sel: DockSelection): DockSelection {
	if (mode === "multi-select") return { ...sel, otherSelected: !sel.otherSelected, dontKnow: false };
	return { selected: new Set(), otherSelected: true, dontKnow: false };
}

// ─── ask-form parts (issue #59) ─────────────────────────────────────────────

/** A part's answer is complete when its preset's control holds a value —
 *  every part of a form must be answered before Submit (the point of the
 *  form is the structured record, not a half-filled one). */
export function askPartComplete(part: AskPartInput, state: AskPartFormState | undefined): boolean {
	const s = state ?? { selected: [] };
	if (part.preset === "choice" || part.preset === "yesno") {
		return (s.selected?.length ?? 0) > 0 || (s.otherSelected === true && (s.other?.trim().length ?? 0) > 0);
	}
	if (part.preset === "scale") return typeof s.scale === "number";
	if (part.preset === "text") return (s.text?.trim().length ?? 0) > 0;
	if (part.preset === "table") {
		const rows = part.rows ?? [];
		const columns = part.columns ?? [];
		return (
			rows.length > 0 &&
			columns.length > 0 &&
			rows.every((_, ri) =>
				columns.every((_, ci) => (s.cells?.[`${ri}:${ci}`]?.trim().length ?? 0) > 0),
			)
		);
	}
	return false;
}

/** Turn the dock's per-part state into the persisted answer record. Pure so
 *  the answer shape is unit-testable without the UI. */
export function buildAskPartAnswer(part: AskPartInput, state: AskPartFormState): AskPartAnswer {
	const answer: AskPartAnswer = { prompt: part.prompt, preset: part.preset };
	if (part.preset === "choice" || part.preset === "yesno") {
		const options = part.preset === "yesno" ? YES_NO_OPTIONS : (part.options ?? []);
		const picks = (state.selected ?? [])
			.map((index) => options[index]?.label)
			.filter((label): label is string => typeof label === "string" && label.trim().length > 0);
		if (picks.length > 0) answer.picks = picks;
		const other = state.otherSelected ? state.other?.trim() : undefined;
		if (other) answer.other = other;
	}
	if (part.preset === "scale" && typeof state.scale === "number") answer.scale = state.scale;
	if (part.preset === "text") {
		const text = state.text?.trim();
		if (text) answer.text = text;
	}
	if (part.preset === "table") {
		const cells: { row: string; column: string; value: string }[] = [];
		(part.rows ?? []).forEach((row, ri) => {
			(part.columns ?? []).forEach((column, ci) => {
				const value = state.cells?.[`${ri}:${ci}`]?.trim();
				if (value) cells.push({ row, column: column.label, value });
			});
		});
		if (cells.length > 0) answer.cells = cells;
	}
	return answer;
}

// ─── options ────────────────────────────────────────────────────────────────

export function normalizeOptions(
	options: string | Array<{ label: string; value?: string; description?: string }> | undefined,
): QuizOption[] {
	const seen = new Set<string>();
	// The persisted tool call can carry GLM's string-encoded options —
	// parseOptionsIfString is the same coercion the server's
	// prepareArguments runs pre-validation (see parseOptionsIfString).
	const coerced = parseOptionsIfString(options);
	const list = Array.isArray(coerced)
		? (coerced as Array<{ label: string; value?: string; description?: string }>)
		: [];
	return list
		.map((option) => ({
			label: option.label.trim(),
			value: option.value?.trim() || option.label.trim(),
			description: option.description?.trim() || undefined,
		}))
		.filter((option) => {
			if (option.label.length === 0) return false;
			if (seen.has(option.value)) throw new Error(`duplicate option value "${option.value}"`);
			seen.add(option.value);
			return true;
		});
}

/** Fisher-Yates over a copy. correctAnswer is keyed by value, so display
 *  order can be shuffled safely before resolving indices. */
// ─── options ────────────────────────────────────────────────────────────────

/** mulberry32 seeded by a string — deterministic shuffle for hydration-safe rendering. */
export function seededRandom(seed: string): () => number {
	let h = 2166136261;
	for (let i = 0; i < seed.length; i++) {
		h ^= seed.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	let a = h >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Fisher–Yates with an injectable RNG. Pass `seededRandom(toolCallId)` in
 * rendered components: Math.random() shuffles differently on server vs client
 * and breaks hydration (React #418). A per-toolCallId seed keeps the order
 * stable across reloads while still varying it per question.
 */
export function shuffleOptions(options: QuizOption[], rand: () => number = Math.random): QuizOption[] {
	const out = [...options];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(rand() * (i + 1));
		const a = out[i]!;
		const b = out[j]!;
		out[i] = b;
		out[j] = a;
	}
	return out;
}

// ─── quiz grading ───────────────────────────────────────────────────────────

/** Preserve an exact option key before trying copy-syntax cleanup: a
 *  label's final period, quotes, or backticks can be CONTENT (calculus
 *  incident, 2026-10-12), not model debris. The actual option values are
 *  required so no caller can strip a valid answer before membership.
 *  Non-matches keep the existing whitehead heal (`[":parmenides"]`) and
 *  JSON-stringified multi-select coercion. Shared by boundary, display,
 *  and grading; canonical option keys are never rewritten. */
export function coerceCorrectAnswer(
	correctAnswer: string | string[],
	optionValues: readonly string[],
): string[] {
	const clean = (value: string): string => {
		const trimmed = value.trim();
		return optionValues.includes(trimmed) ? trimmed : stripModelValueDebris(value);
	};
	if (Array.isArray(correctAnswer)) return correctAnswer.map(clean);
	const trimmed = correctAnswer.trim();
	// An exact string key can itself look like a JSON array.
	if (optionValues.includes(trimmed)) return [trimmed];
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		try {
			const parsed = JSON.parse(trimmed);
			if (Array.isArray(parsed)) return parsed.map((v) => clean(String(v)));
		} catch {
			// not valid JSON — treat as a single literal value
		}
	}
	return [clean(correctAnswer)];
}

/** Resolve author-supplied value(s) to 1-based display indices. Keying by
 *  value (not position) makes a typo a hard error instead of a silent wrong
 *  grade. Must run AFTER shuffling. */
export function resolveCorrect(
	correctAnswer: string | string[] | undefined,
	options: QuizOption[],
): { indices: number[]; error?: string } {
	if (correctAnswer === undefined) return { indices: [], error: "correctAnswer is required" };
	const arr = coerceCorrectAnswer(correctAnswer, options.map((o) => o.value));
	if (arr.length === 0) return { indices: [], error: "correctAnswer is required" };
	const byValue = new Map(options.map((o, i) => [o.value, i + 1]));
	const indices: number[] = [];
	for (const raw of arr) {
		const v = typeof raw === "string" ? raw.trim() : raw;
		const idx = byValue.get(v);
		if (idx === undefined) {
			const known = options.map((o) => `"${o.value}"`).join(", ");
			return { indices: [], error: `correctAnswer "${v}" does not match any option value (${known})` };
		}
		indices.push(idx);
	}
	return { indices: Array.from(new Set(indices)).sort((a, b) => a - b) };
}

/** Exact-set match: same number of selections, same indices. */
export function isCorrect(selectedIndices: number[], correctIndices: number[]): boolean {
	if (selectedIndices.length !== correctIndices.length) return false;
	const a = [...selectedIndices].sort((x, y) => x - y);
	const b = [...correctIndices].sort((x, y) => x - y);
	return a.every((v, i) => v === b[i]);
}

// ─── arming + answering ─────────────────────────────────────────────────────

export function toClientQuestion(qd: QuestionData): ClientQuestion {
	return {
		id: qd.id,
		kind: qd.kind,
		question: qd.question,
		context: qd.context,
		mode: qd.mode,
		options: qd.options,
	};
}

function formatOptionRef(options: QuizOption[], index: number): string {
	const opt = options.find((o, i) => i + 1 === index);
	return `${index}. ${opt ? opt.label : "(unknown)"}`;
}

/**
 * Turn an AnswerRequest into the full answer record + the user message the
 * agent will see. Quiz answers are graded here; ask answers are not.
 */
export function buildAnswer(qd: QuestionData, req: AnswerRequest, tool?: string): QuestionAnswerData {
	const base: QuestionAnswerData = {
		kind: qd.kind,
		...(tool ? { tool } : {}),
		questionType: qd.questionType,
		questionText: qd.question,
		options: qd.options.map((o, i) => ({ index: i + 1, label: o.label })),
		dontKnow: req.dontKnow === true,
		answers: [],
		thinking: req.thinking?.trim() || undefined,
		readingThinking: req.readingThinking?.trim() || undefined,
		answeredAt: new Date().toISOString(),
	};
	// resolve selected option values → OptionAnswer (in display order)
	if (req.values && req.values.length > 0) {
		const byValue = new Map(qd.options.map((o, i) => [o.value, { ...o, index: i + 1 }]));
		for (const v of req.values) {
			const opt = byValue.get(v);
			if (!opt) continue; // unknown value — ignore
			base.answers.push({ label: opt.label, value: opt.value, index: opt.index });
		}
		base.answers.sort((a, b) => a.index - b.index);
	}
	if (req.other?.trim()) base.other = req.other.trim();
	if (req.text?.trim()) base.text = req.text.trim();
	// Ask forms (issue #59): one record per sub-question, in form order.
	// Trimmed and cloned so the persisted answer never aliases dock state.
	if (qd.kind === "ask" && req.partAnswers && req.partAnswers.length > 0) {
		base.partAnswers = req.partAnswers.map((part) => {
			const copy: AskPartAnswer = { prompt: part.prompt, preset: part.preset };
			if (part.picks && part.picks.length > 0) copy.picks = [...part.picks];
			if (part.other?.trim()) copy.other = part.other.trim();
			if (part.text?.trim()) copy.text = part.text.trim();
			if (part.scale !== undefined) copy.scale = part.scale;
			if (part.cells && part.cells.length > 0) copy.cells = part.cells.map((cell) => ({ ...cell }));
			return copy;
		});
	}

	if (qd.kind === "quiz") {
		base.correctIndices = qd.correctIndices ?? [];
		base.explanation = qd.explanation;
		base.correct = base.dontKnow ? false : isCorrect(base.answers.map((a) => a.index), qd.correctIndices ?? []);
		// The confidence slider rides on real quiz answers only — never on
		// "I don't know" (no answer, no probability) and never on an AP
		// multiple-choice answer (the verdict is withheld; stage 1 forbids
		// the slider). Clamped defensively; the dock snaps to the grid, the
		// record accepts any integer.
		if (tool !== "ap_mcq" && !base.dontKnow && req.confidence !== undefined) {
			base.confidence = Math.max(0, Math.min(100, Math.round(req.confidence)));
		}
	}
	if (qd.kind === "explain") {
		// No client grading — the model grades in its reply, against the
		// commitment. The commitment snapshots for the reveal + rendering.
		// Test prep's check_point is the exception: the learner never sees
		// the commitment (spec 2026-11-10, a correct answer gets a ✓ only),
		// so it stays in the persisted call args like practice's hidden
		// modelSolution and never enters the answer record.
		if (tool !== "check_point") base.committed = qd.committedAnswer;
	}
	if (qd.kind === "frq") {
		// The tutor grades later against the released rubric; the app shows
		// no verdict, so there is no correct/confidence/committed here.
		// Blank parts are kept as empty strings — the learner saw the part.
		if (req.parts) base.parts = req.parts.map((part) => ({ label: part.label, text: part.text.trim() }));
		if (req.photos) base.photos = [...req.photos];
		if (req.frq) {
			base.frq = {
				...req.frq,
				...(req.frq.pages === undefined ? {} : { pages: [...req.frq.pages] }),
			};
		}
	}
	return base;
}

/**
 * The MODEL-VISIBLE answer record (owner, tool-result diet 2026-10-02):
 * the tool call already carries everything the model itself authored —
 * the question, every option, the correct answer, the explanation, the
 * explain commitment — so the result returns ONLY what the learner added:
 * his selection or words, the graded verdict, his stated confidence, his
 * note. The full graded QuestionAnswerData rides `details` for the record
 * and the UI; this is the JSON the agent actually reads.
 */
/** The dismissal record (ESC-abort from a pending question, owner
 *  2026-10-02): the minimum honest answer. The model sees
 *  {kind, dismissed:true} via compactAnswerForModel; the answered card
 *  renders the question text + "skipped". Rides the same answer path —
 *  the teacher acknowledges the skip in its next turn, exactly like any
 *  answer. */
export function dismissedAnswer(kind: QuestionKind, questionText: string): QuestionAnswerData {
	return {
		kind,
		questionText,
		dontKnow: false,
		answers: [],
		dismissed: true,
		answeredAt: new Date().toISOString(),
	};
}

export function compactAnswerForModel(ad: QuestionAnswerData): Record<string, unknown> {
	if (ad.dismissed) return { kind: ad.kind, dismissed: true };
	const out: Record<string, unknown> = { kind: ad.kind };
	if (ad.scratchPage) out.scratchPage = ad.scratchPage;
	if (ad.dontKnow) out.dontKnow = true;
	// Free-response: the learner's part answers and photo paths are the whole
	// payload; questionId lets the model call ap_rubric. The question itself
	// and its rubric are never restated (the call args already name the id).
	if (ad.kind === "frq") {
		if (ad.frq) out.questionId = ad.frq.questionId;
		out.parts = (ad.parts ?? []).map((part) => ({ label: part.label, text: part.text }));
		if (ad.photos && ad.photos.length > 0) out.photos = ad.photos;
		return out;
	}
	// Ask forms (issue #59): the learner's per-part answers are the payload.
	// The call args already carry every prompt/option/row the model authored
	// (the tool-result diet) — each entry names its part by the call's 1-based
	// order, exactly like `answers[].index`. Empty channels are omitted.
	if (ad.kind === "ask" && Array.isArray(ad.partAnswers) && ad.partAnswers.length > 0) {
		out.parts = ad.partAnswers.map((part, index) => ({
			index: index + 1,
			...(part.picks && part.picks.length > 0 ? { picks: part.picks } : {}),
			...(part.other ? { other: part.other } : {}),
			...(part.text ? { text: part.text } : {}),
			...(part.scale !== undefined ? { scale: part.scale } : {}),
			...(part.cells && part.cells.length > 0 ? { cells: part.cells } : {}),
		}));
	}
	// Array.isArray: the seam is called with `unknown` answers (test
	// fixtures, foreign records) — degrade to omission, never crash.
	if (Array.isArray(ad.answers) && ad.answers.length > 0)
		out.answers = ad.answers.map((a) => ({ index: a.index, label: a.label }));
	if (ad.text) out.text = ad.text;
	if (ad.other) out.other = ad.other;
	// The verdict + stated confidence are the learner's PERFORMANCE — new
	// information the model needs for its next move. (dontKnow implies
	// incorrect and carries no confidence: both stay implicit.)
	if (ad.correct !== undefined && !ad.dontKnow) out.correct = ad.correct;
	if (ad.confidence !== undefined) out.confidence = ad.confidence;
	// Two DISTINCT thinking channels, clearly keyed so the model never
	// conflates them (owner 2026-10-03): reasoning on the question vs
	// thinking while reading the teaching. `note` is the pre-rename key —
	// old records replay through here too, so both feed `thinking`.
	const thinking = ad.thinking ?? ad.note;
	if (thinking) out.thinking = thinking;
	if (ad.readingThinking) out.thinkingWhileReading = ad.readingThinking;
	return out;
}
