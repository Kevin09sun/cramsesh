import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { SidebarProvider, SidebarShell, SidebarToggle } from "../components/sidebar.tsx";

/**
 * Narrow-window sidebar (issue #85): below the breakpoint the sidebar is an
 * overlay drawer that STARTS CLOSED — the saved wide-window preference is
 * not consulted — and opens over the page from the header menu button,
 * closing on a tap outside. At desktop width the inline sidebar keeps its
 * saved state. The shell renders no data or router hooks, so this mounts
 * the real components.
 */

const dom = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
const previous = new Map<string, PropertyDescriptor | undefined>();
let store: Record<string, string>;
let root: Root | undefined;
let host: HTMLDivElement | undefined;

function setViewport(width: number) {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
	window.dispatchEvent(new dom.window.Event("resize"));
}

function sidebar(): HTMLElement {
	const found = document.querySelector<HTMLElement>('[data-testid="sidebar"]');
	assert.ok(found, "sidebar mounted");
	return found;
}

function scrim(): HTMLElement | null {
	return document.querySelector<HTMLElement>('[data-testid="sidebar-scrim"]');
}

function menuButton(): HTMLButtonElement {
	const found = document.querySelector<HTMLButtonElement>('button[aria-label="Open sidebar"]');
	assert.ok(found, "the header menu button");
	return found;
}

beforeEach(async () => {
	store = {};
	for (const [key, value] of Object.entries({
		window: dom.window,
		document: dom.document,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		CustomEvent: dom.window.CustomEvent,
		navigator: globals.navigator ?? { userAgent: "", platform: "" },
		localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } },
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	root = undefined;
	host = undefined;
	for (const [key, descriptor] of previous) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globals[key];
	}
});

async function mount(width: number) {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(
			<SidebarProvider>
				<SidebarToggle />
				<SidebarShell>
					<button type="button">Sessions</button>
				</SidebarShell>
			</SidebarProvider>,
		);
	});
}

describe("narrow sidebar", () => {
	it("starts closed at phone width even when the saved preference says open", async () => {
		store["lh:sidebar-open"] = "1";
		await mount(390);
		assert.equal(sidebar().getAttribute("aria-hidden"), "true");
		assert.match(sidebar().className, /-translate-x-full/, "off-screen drawer, not an inline strip");
		assert.ok(!sidebar().className.includes("shrink-0"), "not participating in the row layout");
		assert.match(scrim()!.className, /pointer-events-none/, "the closed scrim never eats clicks");
	});

	it("the menu button opens the overlay, and a tap outside closes it", async () => {
		await mount(390);
		act(() => { menuButton().dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
		assert.equal(sidebar().getAttribute("aria-hidden"), "false");
		assert.match(sidebar().className, /translate-x-0/);
		assert.ok(!scrim()!.className.includes("pointer-events-none"), "the scrim is live");

		act(() => { scrim()!.dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
		assert.equal(sidebar().getAttribute("aria-hidden"), "true");
	});

	it("narrow toggling never rewrites the wide-window preference", async () => {
		store["lh:sidebar-open"] = "0";
		await mount(390);
		act(() => { menuButton().dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
		assert.equal(store["lh:sidebar-open"], "0", "the saved closed preference is untouched");
		act(() => { setViewport(1200); });
		assert.equal(sidebar().getAttribute("aria-hidden"), "true", "wide layout honors the saved closed state");
		assert.equal(scrim(), null, "no overlay markup at desktop width");
	});

	it("desktop width keeps the inline sidebar and its saved open state", async () => {
		store["lh:sidebar-open"] = "1";
		await mount(1200);
		assert.ok(!sidebar().className.includes("fixed"), "inline, not an overlay");
		assert.match(sidebar().className, /w-72/);
		assert.equal(sidebar().getAttribute("aria-hidden"), "false");

		store["lh:sidebar-open"] = "0";
		await act(async () => root?.unmount());
		host?.remove();
		await mount(1200);
		assert.match(sidebar().className, /w-0/, "saved closed state collapses the inline sidebar");
	});
});