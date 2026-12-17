"use client";

import { useCallback, useEffect, useRef } from "react";
import { useServerEvent } from "@/components/server-events";
import type { BrowserStatus } from "@/src/core";

/**
 * TELLING A LEARNER WHO WALKED AWAY (issue #84, owner overnight round
 * 2026-12-17): a test's plan takes 4–6 minutes to build, and the chat is
 * silent until the plan card appears. Two things are worth a nudge while the
 * window is not the one being looked at:
 *
 *   - a plan finished (the sweep wrote it, or the tutor revised it);
 *   - the browsing agent needs the learner (a sign-in, a captcha, a passkey).
 *
 * The signal is two-fold: a system notification through the browser's
 * Notification API (permission asked when a plan actually starts — never on
 * page load), and a short marker on the tab title until the tab is focused
 * again. The title alone still tells them when notifications are refused.
 *
 * THE PURE HALF is createAwayAlerts + planSignature — vocabulary, dedupe and
 * the marker's lifecycle, driven against injected hooks in the tests. The
 * React half only wires live fetches into them (the server-events seam, same
 * split as that module: the wiring is plain functions, the glue is thin).
 */

/** The tab-title markers. "Plan ready" and "Needs you" sit before the app's
 *  own title: `Plan ready · Cramsesh`. */
export const PLAN_MARKER = "Plan ready";
export const LEARNER_MARKER = "Needs you";

/** The system notification's wording (the owner approves copy in the PR). */
export const PLAN_NOTICE_TITLE = "Your plan is ready";
export function planNoticeBody(planTitle: string): string {
	return planTitle === ""
		? "Open the tab to review the plan."
		: `The plan for “${planTitle}” is ready to review.`;
}
export const LEARNER_NOTICE_TITLE = "The browsing agent needs you";

/** What a plan looks like to the dedupe: section, point and item ids, in
 *  order. A new plan (or a revision, which merges in fresh ids) signs
 *  differently; answers and confirmations leave the ids alone. Empty
 *  sections sign as "" — there is no plan to announce yet. */
export function planSignature(
	sections: readonly {
		id: string;
		points: readonly { id: string; items: readonly { id: string }[] }[];
	}[],
): string {
	if (sections.length === 0) return "";
	return sections
		.map(
			(section) =>
				`${section.id}[${section.points
					.map((point) => `${point.id}(${point.items.map((item) => item.id).join(",")})`)
					.join(";")}]`,
		)
		.join("|");
}

/** Everything the alert layer needs from the window, injected so the rules
 *  run in tests without a DOM, a Notification or a server. */
export interface AwayAlertHooks {
	/** The window is not the one being looked at (tab hidden, or another app
	 *  has focus). */
	isAway(): boolean;
	/** Notification.permission — "denied" stands in for an unsupported browser. */
	permission(): NotificationPermission;
	/** Show one system notification; only called with permission granted. */
	notify(title: string, body: string): void;
	title(): string;
	setTitle(title: string): void;
	/** Call back when the window comes back into focus; returns the stop. */
	onReturn(cb: () => void): () => void;
}

export interface AwayAlerts {
	/** A plan version exists. Announced once per signature, and only while
	 *  away; a plan that finished in front of the learner is not replayed
	 *  the next time they leave. */
	planReady(signature: string, planTitle: string): void;
	/** The browsing agent's current ask for the learner, or null when it has
	 *  none. A fresh ask (including a repeat after a hand-back) notifies. */
	learnerAsk(reason: string | null): void;
	dispose(): void;
}

/** The rules: announce at most once per thing, only while away, with the
 *  title marker riding until the learner comes back. */
export function createAwayAlerts(hooks: AwayAlertHooks): AwayAlerts {
	const announced = new Set<string>();
	/** The title to put back when the tab returns; null = no marker up. */
	let markerBase: string | null = null;
	let lastAsk: string | null = null;
	let disposed = false;

	function markAndNotify(key: string | null, marker: string, noticeTitle: string, noticeBody: string): void {
		if (key !== null) {
			if (announced.has(key)) return;
			announced.add(key);
		}
		if (!hooks.isAway()) return;
		if (hooks.permission() === "granted") {
			try {
				hooks.notify(noticeTitle, noticeBody);
			} catch {
				// A refused or broken notification must never break the page;
				// the title marker still lands.
			}
		}
		if (markerBase === null) {
			const base = hooks.title();
			markerBase = base;
			hooks.setTitle(base === "" ? marker : `${marker} · ${base}`);
		}
	}

	const off = hooks.onReturn(() => {
		if (disposed || hooks.isAway() || markerBase === null) return;
		const base = markerBase;
		markerBase = null;
		hooks.setTitle(base);
	});

	return {
		planReady(signature, planTitle) {
			if (signature === "") return;
			markAndNotify(`plan:${signature}`, PLAN_MARKER, PLAN_NOTICE_TITLE, planNoticeBody(planTitle));
		},
		learnerAsk(reason) {
			// Transition-based: the same ask seen again is the same ask; a
			// hand-back (null) arms the next one even when the words repeat —
			// so asks are deduped by the transition, not by a key.
			if (reason === lastAsk) return;
			lastAsk = reason;
			if (reason === null) return;
			markAndNotify(null, LEARNER_MARKER, LEARNER_NOTICE_TITLE, reason);
		},
		dispose() {
			disposed = true;
			off();
			if (markerBase !== null) {
				const base = markerBase;
				markerBase = null;
				hooks.setTitle(base);
			}
		},
	};
}

/** The live window, behind the hooks interface. Focus is tracked from events
 *  (visibilitychange + window focus/blur) rather than read once: a page that
 *  has never been clicked reports no focus in some browsers, which would
 *  notify a learner sitting right in front of it. */
function liveHooks(): AwayAlertHooks & { dispose(): void } {
	let away = document.visibilityState === "hidden" || !document.hasFocus();
	const sync = () => {
		away = document.visibilityState === "hidden" || !document.hasFocus();
	};
	const returns = new Set<() => void>();
	const onFocus = () => {
		sync();
		if (away) return;
		for (const cb of [...returns]) cb();
	};
	document.addEventListener("visibilitychange", onFocus);
	window.addEventListener("focus", onFocus);
	window.addEventListener("blur", sync);
	return {
		isAway: () => away,
		permission: () =>
			typeof Notification === "undefined" ? "denied" : Notification.permission,
		notify(title, body) {
			if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
			const notification = new Notification(title, { body, tag: "cramsesh", lang: "en" });
			// Clicking the notification brings the window forward; the focus
			// handler then clears the tab-title marker.
			notification.onclick = () => window.focus();
		},
		title: () => document.title,
		setTitle: (title) => {
			document.title = title;
		},
		onReturn(cb) {
			returns.add(cb);
			return () => returns.delete(cb);
		},
		dispose() {
			returns.clear();
			document.removeEventListener("visibilitychange", onFocus);
			window.removeEventListener("focus", onFocus);
			window.removeEventListener("blur", sync);
		},
	};
}

/** Ask once, when a plan actually starts — never on page load. Browsers that
 *  gate the prompt on a click (Safari) ignore the call; the title marker
 *  still works there. */
export function requestNotificationsOnce(asked: { current: boolean }): void {
	if (asked.current) return;
	asked.current = true;
	if (typeof Notification === "undefined" || Notification.permission !== "default") return;
	try {
		void Notification.requestPermission().catch(() => undefined);
	} catch {
		// Old callback-style browsers: the call returned undefined.
	}
}

/**
 * The chat page's alert wiring: the plan linked to this chat (when it has a
 * test), and the browsing agent's asks. Renders nothing.
 */
export function ChatAwayAlerts({ testId }: { testId?: string }) {
	const alerts = useRef<AwayAlerts | null>(null);
	/** The plan signature last seen — null until the first read answers. */
	const seenPlan = useRef<string | null>(null);
	/** Which test `seenPlan` belongs to (client navigation can swap it). */
	const seenFor = useRef<string | undefined>(undefined);
	const asked = useRef(false);

	useEffect(() => {
		const hooks = liveHooks();
		const channel = createAwayAlerts(hooks);
		alerts.current = channel;
		return () => {
			alerts.current = null;
			channel.dispose();
			hooks.dispose();
		};
	}, []);

	const checkPlan = useCallback(async () => {
		if (!testId) return;
		let record: { title?: unknown; sections?: unknown; sweep?: { status?: unknown } | null };
		try {
			const response = await fetch(`/api/tests/${testId}/plan`);
			if (!response.ok) return;
			record = (await response.json()) as typeof record;
		} catch {
			return;
		}
		if (seenFor.current !== testId) {
			seenFor.current = testId;
			seenPlan.current = null;
		}
		if (record.sweep?.status === "running") requestNotificationsOnce(asked);
		const sections = Array.isArray(record.sections) ? (record.sections as Parameters<typeof planSignature>[0]) : [];
		const signature = planSignature(sections);
		const previous = seenPlan.current;
		if (previous === null) {
			// The page's first read is the baseline: a plan that was already
			// there when the learner opened the chat is not news.
			seenPlan.current = signature;
			return;
		}
		if (signature === previous) return;
		seenPlan.current = signature;
		alerts.current?.planReady(signature, typeof record.title === "string" ? record.title : "");
	}, [testId]);

	const checkBrowser = useCallback(async () => {
		let status: BrowserStatus;
		try {
			const response = await fetch("/api/browser");
			if (!response.ok) return;
			status = (await response.json()) as BrowserStatus;
		} catch {
			return;
		}
		// The agent's own ask (sign in, captcha, passkey) or, when it is
		// running silently into one, the page that hoisted the real window
		// (a human check, a passkey prompt).
		alerts.current?.learnerAsk(status.agent?.waitingFor ?? status.needsWindow ?? null);
	}, []);

	// Mount = baseline truth; then every change on the bus is a refetch
	// (notify → fetch, the app's push contract). Browser changes are
	// debounced ~100 ms and arrive throughout a browse, so coalesce before
	// asking for the status.
	useEffect(() => {
		void checkPlan();
		void checkBrowser();
	}, [checkPlan, checkBrowser]);
	useServerEvent("tests-changed", () => void checkPlan());
	const browserTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useServerEvent("browser-changed", () => {
		if (browserTimer.current !== null) return;
		browserTimer.current = setTimeout(() => {
			browserTimer.current = null;
			void checkBrowser();
		}, 400);
	});
	useEffect(
		() => () => {
			if (browserTimer.current !== null) clearTimeout(browserTimer.current);
		},
		[],
	);

	return null;
}