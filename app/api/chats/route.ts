import { chainsForSelection, formatChainLine, parseApLearnScope, parseApSitting, sittingScopeProblem, type ApLearnScope, type ApSitting } from "@/src/core";
import { newGraphContextMessage, type GraphContextPick } from "@/src/core";
import { chatTokens, compactionInFlight, createChat, isTurnRunning, listChats, readSettingsRecord, speedTestIds, stores, titleFromPrompt } from "@/src/server";
import type { ChatListItem } from "@/src/core";

/** The session picker's list: record-derived summaries (phase, pending
 *  question) + live liveness — a running turn marks the session busy
 *  (contracts.ts ChatListItem; the store can't see liveness, the route is
 *  the merge point). Owner, minimal-color round: background jobs NO LONGER
 *  count — the sidebar's Background agents section is their channel now
 *  (a running spinner per row would double-signal them), so busy means
 *  exactly "a teach turn is in flight". */
export async function GET() {
	// ONE jobs-dir read for the whole list (not one per chat): the tokens
	// join needs every chat's jobs, and listJobs re-reads every file each call.
	const jobsByChat = stores.jobStore.listJobsByChat();
	// Speed-test sessions stay off the sidebar and home (their page lists them).
	const hidden = speedTestIds().chatIds;
	const chats: ChatListItem[] = listChats().filter((c) => !hidden.has(c.id)).map((c) => ({
		...c,
		busy: isTurnRunning(c.id),
		compacting: compactionInFlight(c.id),
		tokens: chatTokens(c.id, jobsByChat.get(c.id) ?? []) ?? undefined,
	}));
	return Response.json({ chats });
}

/** Continued sittings (owner, 2026-11-18): a test prep session opened on an
 *  EXISTING test is named by its sitting number, not by its opening prompt
 *  (the client still sends "Continue." as the prompt). N = the test's
 *  existing chats + 1, bumped past any "Session N" title already taken —
 *  deletions leave gaps, and a reused number would collide in the box. */
function continuedSittingTitle(testId: string): string {
	const sittings = listChats().filter((chat) => chat.testId === testId);
	const taken = new Set(sittings.map((chat) => chat.title));
	let n = sittings.length + 1;
	while (taken.has(`Session ${n}`)) n += 1;
	return `Session ${n}`;
}

export async function POST(req: Request) {
	const body = (await req.json().catch(() => ({}))) as {
		title?: unknown;
		kind?: unknown;
		graphContext?: unknown;
		testTitle?: unknown;
		testId?: unknown;
		apCourseTitle?: unknown;
		apCourseId?: unknown;
		apSitting?: unknown;
		apLearn?: unknown;
	};
	const title = typeof body.title === "string" ? body.title : "";
	// Linked Learn sessions (session folders): a Learn button names an existing,
	// confirmed course plus the topic or unit it was opened on. The session is
	// an ordinary teach session — a kind on the same body is an honest 400.
	// Validate BEFORE the kind branches so a rejected Learn body never reaches
	// a branch that creates something (a testprep body creates its test there).
	let ap: { courseId: string; sitting?: ApSitting; learn?: ApLearnScope } | undefined;
	if (body.apLearn !== undefined) {
		if (body.kind !== undefined) {
			return Response.json({ error: "A Learn session carries no kind." }, { status: 400 });
		}
		const learn = parseApLearnScope(body.apLearn);
		if (!learn) return Response.json({ error: "Invalid AP learn scope." }, { status: 400 });
		const requestedApCourseId = typeof body.apCourseId === "string" ? body.apCourseId.trim() : "";
		if (requestedApCourseId === "") {
			return Response.json({ error: "A Learn session names an existing AP course." }, { status: 400 });
		}
		const course = stores.apCourseStore.get(requestedApCourseId);
		if (!course) return Response.json({ error: "Unknown AP course" }, { status: 404 });
		if (!course.planConfirmed) {
			return Response.json({ error: "The course's units and topics are not confirmed yet." }, { status: 400 });
		}
		const problem = sittingScopeProblem(course, learn);
		if (problem !== null) return Response.json({ error: problem }, { status: 400 });
		ap = { courseId: course.id, learn };
	}
	// Practice sessions (owner, 2026-10-04): kind "practice" marks the
	// record — the practice agent + its tools from turn 1, no extraction.
	// Test prep sessions (2026-11-10) name a test: either a new one
	// (testTitle, created here) or an existing record (testId). Exactly one
	// is required — anything else is an honest 400.
	let testId: string | undefined;
	// A sitting continued on an existing test gets the numbered title
	// (continuedSittingTitle); a brand-new test's first sitting keeps the
	// prompt-derived name below.
	let continuedSitting = false;
	if (body.kind === "testprep") {
		const testTitle = typeof body.testTitle === "string" ? body.testTitle.trim() : "";
		const requestedTestId = typeof body.testId === "string" ? body.testId.trim() : "";
		if ((testTitle !== "") === (requestedTestId !== "")) {
			return Response.json({ error: "Test prep sessions need exactly one of testTitle or testId." }, { status: 400 });
		}
		if (requestedTestId !== "") {
			if (!stores.testStore.get(requestedTestId)) return Response.json({ error: "Unknown test" }, { status: 404 });
			testId = requestedTestId;
			continuedSitting = true;
		} else {
			testId = stores.testStore.create(testTitle).id;
		}
	}
	// AP sessions (2026-11-13) name exactly one course: a new one by title
	// (the course's setup session — no sitting) or an existing one by id
	// (optionally with the sitting it asks about). Validate in that order and
	// create the course record only after every check passes.
	if (body.kind === "ap") {
		const apCourseTitle = typeof body.apCourseTitle === "string" ? body.apCourseTitle.trim() : "";
		const requestedApCourseId = typeof body.apCourseId === "string" ? body.apCourseId.trim() : "";
		if ((apCourseTitle !== "") === (requestedApCourseId !== "")) {
			return Response.json({ error: "An AP session names a new course by title or an existing course by id." }, { status: 400 });
		}
		if (requestedApCourseId !== "") {
			const course = stores.apCourseStore.get(requestedApCourseId);
			if (!course) return Response.json({ error: "Unknown AP course" }, { status: 404 });
			if (body.apSitting !== undefined) {
				const sitting = parseApSitting(body.apSitting);
				if (!sitting) return Response.json({ error: "Invalid AP sitting." }, { status: 400 });
				const problem = sittingScopeProblem(course, sitting.scope);
				if (problem !== null) return Response.json({ error: problem }, { status: 400 });
				ap = { courseId: course.id, sitting };
			} else {
				ap = { courseId: course.id };
			}
		} else {
			if (body.apSitting !== undefined) {
				return Response.json({ error: "A new course starts with its setup session." }, { status: 400 });
			}
			ap = { courseId: stores.apCourseStore.create(apCourseTitle).id };
		}
	}
	const kind =
		body.kind === "practice"
			? ("practice" as const)
			: body.kind === "testprep"
				? ("testprep" as const)
				: body.kind === "ap"
					? ("ap" as const)
					: undefined;
	const storedTitle =
		continuedSitting && testId !== undefined ? continuedSittingTitle(testId) : titleFromPrompt(title || "Untitled session");
	const chat = createChat(storedTitle, kind, testId, ap);
	// PER-SESSION MODELS (owner, 2026-09-28): a session owns its model +
	// thinking level from birth — stamped verbatim from the STRONG slot,
	// the new-session default. From here the strong slot never reaches
	// this session again: in-session picks write the session's own record
	// (PUT /api/chats/:id/settings). No strong slot configured (fresh BYOK
	// boot) → no stamp; the turn gate's 503 models_not_configured envelope
	// refuses honestly until the setup flow fills the slot.
	const strong = readSettingsRecord()?.models?.strong;
	if (strong?.model) {
		stores.chatStore.saveSettings(chat.id, {
			model: { provider: strong.model.provider, id: strong.model.id },
			thinkingLevel: strong.thinkingLevel,
		});
	}
	// The session's map context (owner, 2026-10-04): the picked
	// propositions ride the CREATION — message[0] is a graph-context
	// marker (a separate custom message BEFORE the learner's first user
	// message), carrying the picks plus the reasoning chains among them.
	// The picks carry their own name/statement (what the learner saw at
	// pick time); the chains derive from the CURRENT graph snapshot.
	const rawPicks = (body.graphContext as { propositions?: unknown } | undefined)?.propositions;
	const picks: GraphContextPick[] = Array.isArray(rawPicks)
		? rawPicks
				.filter(
						(p): p is GraphContextPick =>
							typeof p === "object" &&
							p !== null &&
							typeof (p as GraphContextPick).id === "string" &&
							typeof (p as GraphContextPick).name === "string" &&
							typeof (p as GraphContextPick).statement === "string",
					)
					.slice(0, 64)
			: [];
	if (picks.length > 0) {
		const byId = new Map(stores.graphStore.readNodes().map((n) => [n.id, n]));
		const pickedNodes = picks.map((p) => byId.get(p.id)).filter((n) => n !== undefined);
		const chainLines = chainsForSelection(pickedNodes, stores.graphStore.readChains()).map((c) =>
			formatChainLine(c, Object.fromEntries(byId)),
		);
		stores.chatStore.saveMessages(chat.id, [newGraphContextMessage(picks, chainLines)]);
	}
	return Response.json({ id: chat.id, title: chat.title, ...(testId === undefined ? {} : { testId }) });
}
