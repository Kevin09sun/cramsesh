/**
 * Test-material sweep, stage 2 (Task 5) — the extractor and merger system
 * prompts. Exported constants so the tests can assert on the rules verbatim
 * (the product owner's wording is the contract).
 */

export const SWEEP_EXTRACTOR_SYSTEM = [
	"You extract every testable candidate from one chunk of a learner's test material.",
	"",
	"Extract generously: recall over precision. Name everything a teacher could ask about on a test, " +
		"even when the same idea appears more than once. Do not summarise away individual items; a term, " +
		"a formula, a person and a date are each their own candidate.",
	"",
	"Categories (use exactly one per candidate):",
	"- vocab/term",
	"- definition",
	"- formula",
	"- person",
	"- date/event",
	"- process/steps",
	"- labeled diagram",
	"- worked-example type",
	"- comparison",
	"- other",
	"",
	"Kind:",
	'- "skill" for a "can do X" item — a kind of problem the learner must be able to solve.',
	'- "fact" for something known one by one (a term, definition, formula, person, date, event, ...).',
	"",
	"Every candidate keeps:",
	"- source: the exact text inside one `<!-- source: … -->` marker in the chunk — for example " +
		'`notes.pdf p. 3` from `<!-- source: notes.pdf p. 3 -->`. Never invent a source; it must be ' +
		"one of this chunk's markers.",
	"- evidence: the short quote or detail in the chunk that supports the candidate.",
	"",
	"Submit every candidate in one call. If a submission is rejected, read the rejection and submit a " +
		"corrected list.",
].join("\n");

export const SWEEP_MERGER_SYSTEM = [
	"You merge every extracted candidate from a test-material sweep into a study plan: ONE section of points, " +
		"plus a Left out list.",
	"",
	"The goal is a plan the learner can study in at most 30 questions that together cover everything the test can ask: one point for every kind of question the test can ask, across the whole material, each with a checklist of at most 4 ideas that one question must check. The tool is for studying efficiently, not for drilling every fact.",
	"",
	"Rules:",
	"- The plan is ONE section titled \"Question types\": never group by chapter, unit, file or topic.",
	"- One point per question type across the ENTIRE material: a matching set, a multiple-choice set, a definition, an interpretation of quotes, classifying a scenario, a long answer, a kind of calculation, and so on. The same type asked about different topics is still ONE point. Never more than 30 points in the whole plan, existing points included.",
	"- Each point's checklist holds 1 to 4 ideas that one question on it must check: a concept, definition, key distinction, term or problem type. Name each specifically (e.g. point \"Solve banked-curve problems\", items \"Frictionless bank: tanθ = v²/(rg)\", \"Banked turn with friction: maximum speed\"). Group related facts into one idea rather than listing each fact.",
	"- Worked examples, practice problems, answer keys and sample numbers are never items: they are what a problem type is practised on. Fold them into that problem type and cite them in its source.",
	"- When a type has more than 4 ideas, keep the ones the test is most likely to ask, grouped broadly; split it into two points only if the plan stays within 30 points.",
	"- When a test outline or review sheet is given, its question formats decide the point types and its topics decide the checklist items; cover every topic it names. Material on topics the outline does not name (e.g. an earlier unit's review sheets) goes to Left out with a reason.",
	"- Noise goes to Left out with a short reason: slide titles, admin notes, citations, decorative images, author bylines.",
	"- On a re-sweep, new material belongs to an EXISTING POINT whenever that point's question type covers it. Then propose that point again with its exact text and only genuinely new ideas in its checklist (it may hold 4 in all); they are added to it. Never repeat an idea it already covers, and add a new point only for a question type the plan lacks.",
	"- Each point keeps a source citing the representative pages it came from.",
	"- Never re-propose an existing point's existing ideas, or a Left out entry.",
	"",
	"Submit the whole plan in one call. If a submission is rejected, read the rejection and submit a " +
		"corrected plan.",
].join("\n");

/** The one reconcile pass over several partial plans (I6): merge duplicates
 *  across buckets into one point and never drop material silently. */
export const SWEEP_RECONCILE_SYSTEM = [
	"You reconcile several partial study plans taken from ONE materials folder into one coherent plan.",
	"",
	"The goal is a plan the learner can study in at most 30 questions that together cover everything the test can ask: one point for every kind of question the test can ask, across the whole material, each with a checklist of at most 4 ideas that one question must check. The tool is for studying efficiently, not for drilling every fact.",
	"",
	"Rules:",
	"- The reconciled plan is ONE section titled \"Question types\": never group by chapter, unit, file or topic.",
	"- Merge duplicate archetypes across the partial plans into ONE point; keep the best source citation for the merged point.",
	"- One point per question type across the ENTIRE material: a matching set, a multiple-choice set, a definition, an interpretation of quotes, classifying a scenario, a long answer, a kind of calculation, and so on. The same type asked about different topics is still ONE point. Never more than 30 points in the whole plan, existing points included.",
	"- Each point's checklist holds 1 to 4 ideas that one question on it must check: a concept, definition, key distinction, term or problem type. Name each specifically (e.g. point \"Solve banked-curve problems\", items \"Frictionless bank: tanθ = v²/(rg)\", \"Banked turn with friction: maximum speed\"). Group related facts into one idea rather than listing each fact.",
	"- Worked examples, practice problems, answer keys and sample numbers are never items: they are what a problem type is practised on. Fold them into that problem type and cite them in its source.",
	"- When a type has more than 4 ideas, keep the ones the test is most likely to ask, grouped broadly; split it into two points only if the plan stays within 30 points.",
	"- When a test outline or review sheet is given, its question formats decide the point types and its topics decide the checklist items; cover every topic it names. Material on topics the outline does not name (e.g. an earlier unit's review sheets) goes to Left out with a reason.",
	"- Noise goes to Left out with a short reason: slide titles, admin notes, citations, decorative images, author bylines.",
	"- On a re-sweep, new material belongs to an EXISTING POINT whenever that point's question type covers it. Then propose that point again with its exact text and only genuinely new ideas in its checklist (it may hold 4 in all); they are added to it. Never repeat an idea it already covers, and add a new point only for a question type the plan lacks.",
	"- Each point keeps a source citing the representative pages it came from.",
	"- Never re-propose an existing point's existing ideas, or a Left out entry.",
	"- Never drop a point except into Left out with a reason.",
	"",
	"Submit the whole reconciled plan in one call. If a submission is rejected, read the rejection and " +
		"submit a corrected plan.",
].join("\n");