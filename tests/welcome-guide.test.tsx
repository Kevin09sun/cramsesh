import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { SetupDialog } from "../components/setup-dialog.tsx";
import { WelcomeDialog } from "../components/welcome-guide.tsx";
import { HOME_MODES, newSessionHref, type HomeMode } from "../components/home-modes.ts";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import type { ModelCatalogEntry } from "../src/core/contracts/models.ts";

// The welcome guide: setup's last page for first-run hosts, and the "?"
// window. Same isolated DOM as setup-dialog-interaction; fetch is stubbed
// and the one model save stays in memory.
const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLInputElement: dom.window.HTMLInputElement,
	HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.assign(dom.window, { innerWidth: 1280, innerHeight: 800 });
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const originalFetch = globalThis.fetch;
const provider = { id: "openrouter", envVar: "OPENROUTER_API_KEY", label: "OpenRouter" };
const base = { provider: provider.id, reasoning: false, supportedLevels: ["off"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 };
const textModel = { ...base, id: "fixture-text", name: "Fixture text", input: ["text"] } as ModelCatalogEntry;
const visionModel = { ...base, id: "fixture-vision", name: "Fixture vision", input: ["text", "image"] } as ModelCatalogEntry;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
const state = { keyed: false, slots: { strong: null, cheap: null, vision: null } as Record<string, unknown>, saves: 0 };
const outcome = { closed: 0, completed: 0, picked: [] as HomeMode[] };

function stubFetch() {
	globalThis.fetch = async (input, init) => {
		const path = new URL(String(input), "http://localhost").pathname;
		const method = init?.method ?? "GET";
		if (method === "PUT") {
			assert.equal(path, "/api/settings/models", "the only write is the model save");
			state.slots = JSON.parse(String(init?.body));
			state.saves++;
			return Response.json({ ok: true });
		}
		if (path === "/api/keys") return Response.json({ providers: [provider], keys: [] });
		assert.equal(path, "/api/models");
		return Response.json({
			providers: [{ ...provider, keyPresent: state.keyed }],
			models: state.keyed ? [textModel, visionModel] : [],
			slots: state.slots,
		});
	};
}

async function settle() {
	for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function mount(element: (h: { setOpen: (v: boolean) => void }) => React.ReactElement) {
	stubFetch();
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	function Harness() {
		const [open, setOpen] = React.useState(true);
		return open ? element({ setOpen }) : null;
	}
	await act(async () => { root!.render(<Harness />); });
	await settle();
}

function mountSetup(withWelcome: boolean) {
	return mount(({ setOpen }) => (
		<SetupDialog
			open
			onClose={() => { outcome.closed++; setOpen(false); }}
			onDone={() => { outcome.completed++; setOpen(false); }}
			{...(withWelcome ? { onPickMode: (mode: HomeMode) => { outcome.picked.push(mode); } } : {})}
		/>
	));
}

function element(selector: string): HTMLElement {
	const node = document.querySelector<HTMLElement>(selector);
	assert.ok(node, `expected ${selector}`);
	return node;
}

async function click(target: HTMLElement) {
	for (const type of ["pointerdown", "pointerup", "click"]) {
		await act(async () => {
			const e = new dom.window.Event(type, { bubbles: true, cancelable: true });
			Object.assign(e, { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, detail: 1 });
			target.dispatchEvent(e);
		});
	}
	await settle();
}

async function escape() {
	await act(async () => {
		const key = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.assign(key, { key: "Escape" });
		document.dispatchEvent(key);
	});
}

/** The first-run path: the key screen first, then a key arrives, then all
 *  three slots are picked and saved. */
async function firstRunToSave() {
	state.keyed = false;
	state.slots = { strong: null, cheap: null, vision: null };
	await mountSetup(true);
	assert.ok(document.querySelector('[data-testid="setup-stage-keys"]'), "a new user starts on the key screen");
	state.keyed = true;
	await act(async () => { notifySettingsSaved("keys"); });
	await settle();
	for (const [slot, id] of [["strong", "fixture-text"], ["cheap", "fixture-text"], ["vision", "fixture-vision"]] as const) {
		await click(element(`[data-testid="setup-trigger-${slot}"]`));
		await click(element(`[data-testid="model-option-${id}"]`));
	}
	await click(element('[data-testid="setup-save"]'));
	assert.equal(state.saves, 1);
}

afterEach(async () => {
	await act(async () => { root?.unmount(); });
	root = null;
	host?.remove();
	host = null;
	globalThis.fetch = originalFetch;
	Object.assign(outcome, { closed: 0, completed: 0, picked: [] });
	state.saves = 0;
});

describe("welcome guide", () => {
	it("first-run setup ends on the welcome guide, and picking a mode completes setup with that mode", async () => {
		await firstRunToSave();
		// The save refreshed the catalog with every slot configured; the
		// guide must still be showing.
		assert.equal(element('[data-testid="setup-dialog"]').getAttribute("aria-label"), "Welcome to Cramsesh");
		assert.ok(document.querySelector('[data-testid="welcome-guide"]'));
		assert.deepEqual({ ...outcome }, { closed: 0, completed: 0, picked: [] }, "setup is not over until the guide is left");
		await click(element('[data-testid="welcome-mode-testprep"]'));
		assert.deepEqual({ ...outcome }, { closed: 0, completed: 1, picked: ["testprep"] });
	});

	it("closing the guide completes setup without picking a mode (cross and Esc)", async () => {
		await firstRunToSave();
		await click(element('[data-testid="welcome-close"]'));
		assert.deepEqual({ ...outcome }, { closed: 0, completed: 1, picked: [] });
		await act(async () => { root?.unmount(); });
		host?.remove();
		Object.assign(outcome, { closed: 0, completed: 0, picked: [] });
		state.saves = 0;
		await firstRunToSave();
		await escape();
		assert.deepEqual({ ...outcome }, { closed: 0, completed: 1, picked: [] });
	});

	it("hosts without the guide still finish setup on save", async () => {
		state.keyed = true;
		state.slots = { strong: { model: { provider: provider.id, id: "fixture-text" } }, cheap: { model: { provider: provider.id, id: "fixture-text" } }, vision: { model: { provider: provider.id, id: "fixture-vision" } } };
		await mountSetup(false);
		await click(element('[data-testid="setup-save"]'));
		assert.equal(state.saves, 1);
		assert.equal(document.querySelector('[data-testid="welcome-guide"]'), null);
		assert.deepEqual({ ...outcome }, { closed: 0, completed: 1, picked: [] });
	});

	it("the ? window lists every mode with something to try, and closes on Esc or a pick", async () => {
		await mount(({ setOpen }) => (
			<WelcomeDialog open onClose={() => { outcome.closed++; setOpen(false); }} onPick={(mode) => { outcome.picked.push(mode); setOpen(false); }} />
		));
		const rows = [...document.querySelectorAll<HTMLElement>('[data-testid^="welcome-mode-"]')];
		assert.deepEqual(rows.map((r) => r.dataset.testid), HOME_MODES.map((m) => `welcome-mode-${m}`));
		assert.deepEqual(rows.map((r) => r.querySelector("span")?.textContent), ["Teach", "Practice", "Test prep", "AP"]);
		for (const row of rows) assert.match(row.textContent ?? "", /Try: /);
		assert.match(element('[data-testid="welcome-guide"]').textContent ?? "", /Sign in once in Browser \(sidebar\)/);
		await click(element('[data-testid="welcome-mode-ap"]'));
		assert.deepEqual({ ...outcome }, { closed: 0, completed: 0, picked: ["ap"] });
		await act(async () => { root?.unmount(); });
		host?.remove();
		await mount(({ setOpen }) => (
			<WelcomeDialog open onClose={() => { outcome.closed++; setOpen(false); }} onPick={() => {}} />
		));
		await escape();
		assert.equal(outcome.closed, 1);
	});

	it("a picked mode opens the same new-session page as the sidebar's doors", () => {
		assert.deepEqual(HOME_MODES.map(newSessionHref), ["/chat/new", "/chat/new?mode=practice", "/chat/new?mode=testprep", "/chat/new?mode=ap"]);
	});
});
