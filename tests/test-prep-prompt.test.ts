/**
 * TEST-PREP PROMPT (test prep, 2026-11-10): the test-prep agent composes its
 * OWN base + doctrine (never the teaching base) and a CURATED shared
 * appendix — voice, accuracy, learner files, web lookups and formatting.
 * The question mechanics and confidence chunks stay out: test prep has its
 * own no-hints/no-explanation doctrine and no quiz/confidence tools.
 *
 * The order pin: own fragments first, then the five allowlisted shared
 * files in filename order — the same composition order the loader uses.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { listSourceSegments } from "../src/agent/prompt-segments.ts";
import { composeInstructions } from "../src/agent/teacher-agent.ts";

const promptText = (relative: string) =>
	readFileSync(new URL(`../src/agent/prompts/${relative}`, import.meta.url), "utf8").trim();

const TESTPREP_SHARED = ["10-voice.md", "15-accuracy.md", "30-learner-files.md", "35-side-conversations.md", "35-web.md", "36-browse.md", "40-formatting.md"];

describe("testprep prompt composition", () => {
	it("composes the doctrine and the formatting appendix — never the teaching base or question mechanics", () => {
		const prompt = composeInstructions("testprep");
		// The doctrine's rules are binding content; the wording is ours, so
		// assert the load-bearing instructions themselves.
		for (const rule of [
			"propose_plan",
			"test_progress",
			"check_point",
			"record_result",
			"dontKnow",
			"Never invent",
		]) {
			assert.ok(prompt.includes(rule), `missing doctrine rule: ${rule}`);
		}
		// The own fragments compose verbatim…
		assert.ok(prompt.includes(promptText("testprep/00-base.md")));
		assert.ok(prompt.includes(promptText("testprep/10-doctrine.md")));
		// …and the allowlisted formatting guide is the trailing appendix.
		assert.ok(prompt.includes(promptText("shared/40-formatting.md")));
		// The teaching base and the question/confidence mechanics never compose.
		assert.doesNotMatch(prompt, /install understanding/);
		assert.doesNotMatch(prompt, /## The question tools/);
		assert.doesNotMatch(prompt, /Every quiz answer carries/);
	});

	it("tells the agent the learner's answer IS its check_point result, to grade in that turn", () => {
		const prompt = composeInstructions("testprep");
		assert.ok(
			prompt.includes(
				"Grade it in that turn, in ONE reply: `record_result`, then `check_point`, and no other text — never re-pose the same question or treat it as unanswered.",
			),
			"missing the check_point answer-arrival doctrine",
		);
	});

	it("keeps one question written ahead, with a missed item back one question later", () => {
		const doctrine = promptText("testprep/10-doctrine.md");
		assert.ok(doctrine.includes("The first `check_point` of a sitting carries both `ask` and `next`."));
		assert.ok(doctrine.includes("A missed item goes into `next` at once, so it comes back one question later."));
		assert.doesNotMatch(doctrine, /`details` field/, "the explanation belongs to the answer's result, never to the next question");
	});

	it("tells the agent a skipped check_point is not an answer to grade", () => {
		const doctrine = promptText("testprep/10-doctrine.md");
		assert.ok(doctrine.includes("never call `record_result` for it"), "missing the skip doctrine");
		assert.match(doctrine, /Skip button/i);
	});

	it("test prep doctrine bars the web from scoping", () => {
		const doctrine = promptText("testprep/10-doctrine.md");
		assert.ok(doctrine.includes("Never use the web to decide what the test covers."));
	});

	it("keeps the confirmed plan editable by chat, mid-sitting included", () => {
		const doctrine = promptText("testprep/10-doctrine.md");
		assert.ok(doctrine.includes("The plan is never frozen"));
		assert.match(doctrine, /when the learner asks to change the plan instead of answering, do not record a result/i);
	});

	it("scopes with sweep_materials, never by reading the outline itself", () => {
		const doctrine = promptText("testprep/10-doctrine.md");
		assert.ok(doctrine.includes("sweep_materials"), "the doctrine must name the sweep tool");
		assert.ok(doctrine.includes("Never invent scope from general knowledge."));
		assert.doesNotMatch(doctrine, /outline first/i);
	});

	it("does not sweep again after a browse — the browse starts the plan by itself (issue #81)", () => {
		const doctrine = promptText("testprep/10-doctrine.md");
		assert.match(doctrine, /a browse in this test's chat starts the plan by itself/i);
		assert.match(doctrine, /do not call `sweep_materials` after it/i);
	});

	it("lists own fragments first, then exactly the seven allowlisted shared files", () => {
		assert.deepEqual(
			listSourceSegments("testprep").map((segment) => segment.path),
			[
				"testprep/00-base.md",
				"testprep/10-doctrine.md",
				...TESTPREP_SHARED.map((file) => `shared/${file}`),
			],
		);
	});
});