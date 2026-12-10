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
	"The goal is a plan that covers everything the test can ask with the fewest plan points: one point for every kind of question the test can ask, across the whole material, each with a checklist of every fact it must cover.",
	"",
	"Rules:",
	"- The plan is ONE section titled \"Question types\": never group by chapter, unit, file or topic.",
	"- One point per question type across the ENTIRE material: a matching set, a multiple-choice set, a definition, an interpretation of quotes, classifying a scenario, a long answer, a calculation, and so on. The same type asked about different topics is still ONE point; never split a type into a second point because its checklist is long.",
	"- Every testable fact is an item on exactly one point's checklist: a term, person, date, event, case, quote, formula or skill. Name it specifically in the item (e.g. point \"Identify the sampling method in a scenario and give its pro/con\", items \"SRS\", \"systematic\", \"stratified\", \"cluster\", \"convenience\").",
	"- When a test outline or review sheet is given, its question formats decide the point types and its topics decide the checklist items; cover every topic it names.",
	"- Noise goes to Left out with a short reason: slide titles, admin notes, citations, decorative images, author bylines. Never drop a testable fact.",
	"- On a re-sweep, when a new fact belongs to a kind already listed in EXISTING POINTS, propose that point again with its exact text and only the new facts in its checklist; they will be added to it. Never repeat a fact it already covers.",
	"- Each point keeps a source citing the representative pages it came from.",
	"- Never re-propose an existing point's existing facts, or a Left out entry.",
	"",
	"Submit the whole plan in one call. If a submission is rejected, read the rejection and submit a " +
		"corrected plan.",
].join("\n");

/** The one reconcile pass over several partial plans (I6): merge duplicates
 *  across buckets into one point and never drop material silently. */
export const SWEEP_RECONCILE_SYSTEM = [
	"You reconcile several partial study plans taken from ONE materials folder into one coherent plan.",
	"",
	"The goal is a plan that covers everything the test can ask with the fewest plan points: one point for every kind of question the test can ask, across the whole material, each with a checklist of every fact it must cover.",
	"",
	"Rules:",
	"- The reconciled plan is ONE section titled \"Question types\": never group by chapter, unit, file or topic.",
	"- Merge duplicate archetypes across the partial plans into ONE point; keep the best source citation for the merged point.",
	"- One point per question type across the ENTIRE material: a matching set, a multiple-choice set, a definition, an interpretation of quotes, classifying a scenario, a long answer, a calculation, and so on. The same type asked about different topics is still ONE point; never split a type into a second point because its checklist is long.",
	"- Every testable fact is an item on exactly one point's checklist: a term, person, date, event, case, quote, formula or skill. Name it specifically in the item (e.g. point \"Identify the sampling method in a scenario and give its pro/con\", items \"SRS\", \"systematic\", \"stratified\", \"cluster\", \"convenience\").",
	"- When a test outline or review sheet is given, its question formats decide the point types and its topics decide the checklist items; cover every topic it names.",
	"- Noise goes to Left out with a short reason: slide titles, admin notes, citations, decorative images, author bylines. Never drop a testable fact.",
	"- On a re-sweep, when a new fact belongs to a kind already listed in EXISTING POINTS, propose that point again with its exact text and only the new facts in its checklist; they will be added to it. Never repeat a fact it already covers.",
	"- Each point keeps a source citing the representative pages it came from.",
	"- Never re-propose an existing point's existing facts, or a Left out entry.",
	"- Never drop a point except into Left out with a reason.",
	"",
	"Submit the whole reconciled plan in one call. If a submission is rejected, read the rejection and " +
		"submit a corrected plan.",
].join("\n");