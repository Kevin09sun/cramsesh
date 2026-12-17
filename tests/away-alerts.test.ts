/**
 * Telling a learner who left the screen (issue #84): a plan finished, or the
 * browsing agent needs them. These pins drive the pure rules with fake
 * window hooks: only while away, once per plan, the tab-title marker riding
 * until the tab returns, and the marker working when notifications are
 * refused.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	createAwayAlerts,
	LEARNER_MARKER,
	PLAN_MARKER,
	PLAN_NOTICE_TITLE,
	planSignature,
	type AwayAlertHooks,
} from "../components/away-alerts.tsx";

/** A window the test drives by hand: focus, title, permission, and the
 *  notifications that would land. */
function fakeWindow(over: Partial<AwayAlertHooks> = {}) {
	const sent: Array<{ title: string; body: string }> = [];
	const titles: string[] = [];
	const returns = new Set<() => void>();
	let away = true;
	let current = "Cramsesh";
	const hooks: AwayAlertHooks = {
		isAway: () => away,
		permission: () => "granted",
		notify: (title, body) => sent.push({ title, body }),
		title: () => current,
		setTitle: (title) => {
			current = title;
			titles.push(title);
		},
		onReturn: (cb) => {
			returns.add(cb);
			return () => returns.delete(cb);
		},
		...over,
	};
	return {
		hooks,
		sent,
		titles,
		title: () => current,
		away(value: boolean) {
			away = value;
		},
		back() {
			away = false;
			for (const cb of [...returns]) cb();
		},
		returns,
	};
}

function sections(...pointIds: string[]) {
	return [
		{
			id: "sec_1",
			points: pointIds.map((id) => ({ id, items: [{ id: `${id}_i1` }, { id: `${id}_i2` }] })),
		},
	];
}

const PLAN = planSignature(sections("point_limits", "point_derivs"));

describe("planSignature", () => {
	it("no sections means no plan to announce", () => {
		assert.equal(planSignature([]), "");
	});

	it("the same plan signs the same way, however often it is read", () => {
		assert.equal(planSignature(sections("point_limits", "point_derivs")), PLAN);
		assert.equal(planSignature(sections("point_limits", "point_derivs")), PLAN);
	});

	it("a revision (a fresh point id) signs differently", () => {
		assert.notEqual(planSignature(sections("point_limits", "point_derivs", "point_integrals")), PLAN);
	});
});

describe("away alerts", () => {
	it("a plan that finishes while the tab is focused stays quiet", () => {
		const win = fakeWindow();
		win.away(false);
		const alerts = createAwayAlerts(win.hooks);
		alerts.planReady(PLAN, "Unit 4 test");
		assert.deepEqual(win.sent, []);
		assert.deepEqual(win.titles, [], "no marker either");
		alerts.dispose();
	});

	it("away: one system notification and the tab-title marker", () => {
		const win = fakeWindow();
		const alerts = createAwayAlerts(win.hooks);
		alerts.planReady(PLAN, "Unit 4 test");
		assert.deepEqual(win.sent, [{ title: PLAN_NOTICE_TITLE, body: "The plan for “Unit 4 test” is ready to review." }]);
		assert.equal(win.title(), `${PLAN_MARKER} · Cramsesh`);
		alerts.dispose();
	});

	it("once per plan: repeated reads of the same plan never notify twice", () => {
		const win = fakeWindow();
		const alerts = createAwayAlerts(win.hooks);
		alerts.planReady(PLAN, "Unit 4 test");
		alerts.planReady(PLAN, "Unit 4 test");
		alerts.planReady(PLAN, "Unit 4 test");
		assert.equal(win.sent.length, 1);
		alerts.dispose();
	});

	it("a revised plan is a new plan", () => {
		const win = fakeWindow();
		const alerts = createAwayAlerts(win.hooks);
		alerts.planReady(PLAN, "Unit 4 test");
		alerts.planReady(planSignature(sections("point_limits")), "Unit 4 test");
		assert.equal(win.sent.length, 2);
		alerts.dispose();
	});

	it("the marker clears when the tab comes back, and only the marker is undone", () => {
		const win = fakeWindow();
		const alerts = createAwayAlerts(win.hooks);
		alerts.planReady(PLAN, "Unit 4 test");
		assert.equal(win.title(), `${PLAN_MARKER} · Cramsesh`);
		win.back();
		assert.equal(win.title(), "Cramsesh");
		// Returning again must not rewrite the title.
		win.back();
		assert.equal(win.titles.length, 2);
		alerts.dispose();
	});

	it("refused notifications still put the marker on the title", () => {
		const win = fakeWindow({ permission: () => "denied" });
		const alerts = createAwayAlerts(win.hooks);
		alerts.planReady(PLAN, "Unit 4 test");
		assert.deepEqual(win.sent, []);
		assert.equal(win.title(), `${PLAN_MARKER} · Cramsesh`);
		alerts.dispose();
	});

	it("a plan that finishes in front of the learner is not replayed later", () => {
		const win = fakeWindow();
		win.away(false);
		const alerts = createAwayAlerts(win.hooks);
		alerts.planReady(PLAN, "Unit 4 test");
		win.away(true);
		alerts.planReady(PLAN, "Unit 4 test");
		assert.deepEqual(win.sent, []);
		alerts.dispose();
	});

	it("the browsing agent's ask notifies once, and again after a hand-back", () => {
		const win = fakeWindow();
		const alerts = createAwayAlerts(win.hooks);
		alerts.learnerAsk("Sign in on this page, then hand back.");
		alerts.learnerAsk("Sign in on this page, then hand back.");
		assert.equal(win.sent.length, 1);
		assert.equal(win.sent[0]?.body, "Sign in on this page, then hand back.");
		assert.equal(win.title(), `${LEARNER_MARKER} · Cramsesh`);

		alerts.learnerAsk(null);
		alerts.learnerAsk("Sign in on this page, then hand back.");
		assert.equal(win.sent.length, 2, "a second ask after hand-back is news");
		alerts.dispose();
	});

	it("hand-back alone is silent", () => {
		const win = fakeWindow();
		const alerts = createAwayAlerts(win.hooks);
		alerts.learnerAsk(null);
		assert.deepEqual(win.sent, []);
		assert.deepEqual(win.titles, []);
		alerts.dispose();
	});

	it("unmounting restores a marker left on the title", () => {
		const win = fakeWindow();
		const alerts = createAwayAlerts(win.hooks);
		alerts.planReady(PLAN, "Unit 4 test");
		alerts.dispose();
		assert.equal(win.title(), "Cramsesh");
		assert.equal(win.returns.size, 0, "the return subscription is dropped");
	});

	it("a broken notification API never stops the marker", () => {
		const win = fakeWindow({
			notify: () => {
				throw new Error("blocked");
			},
		});
		const alerts = createAwayAlerts(win.hooks);
		alerts.planReady(PLAN, "Unit 4 test");
		assert.equal(win.title(), `${PLAN_MARKER} · Cramsesh`);
		alerts.dispose();
	});
});