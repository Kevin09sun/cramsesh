import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addressToUrl } from "../components/browser-panel.tsx";
import { parseBrowserInput } from "../src/core/browser.ts";

describe("address field", () => {
	it("keeps full addresses, adds https to bare ones, searches anything else", () => {
		assert.equal(addressToUrl("https://canvas.example/courses"), "https://canvas.example/courses");
		assert.equal(addressToUrl("http://x.example"), "http://x.example");
		assert.equal(addressToUrl("  app.schoology.com/home "), "https://app.schoology.com/home");
		assert.equal(addressToUrl("localhost:3000"), "https://www.google.com/search?q=localhost%3A3000");
		assert.equal(addressToUrl("chem unit 4 review"), "https://www.google.com/search?q=chem%20unit%204%20review");
		assert.equal(addressToUrl("   "), null);
	});
});

describe("parseBrowserInput", () => {
	it("accepts the panel's events", () => {
		assert.deepEqual(parseBrowserInput({ kind: "mouse", type: "down", x: 0.5, y: 0.25, button: "left", clickCount: 1, modifiers: 0 }),
			{ kind: "mouse", type: "down", x: 0.5, y: 0.25, button: "left", clickCount: 1, modifiers: 0 });
		assert.deepEqual(parseBrowserInput({ kind: "wheel", x: 0, y: 1, deltaX: 0, deltaY: -120, modifiers: 2 }),
			{ kind: "wheel", x: 0, y: 1, deltaX: 0, deltaY: -120, modifiers: 2 });
		assert.deepEqual(parseBrowserInput({ kind: "key", type: "down", key: "a", code: "KeyA", text: "a", modifiers: 0 }),
			{ kind: "key", type: "down", key: "a", code: "KeyA", text: "a", modifiers: 0 });
		assert.deepEqual(parseBrowserInput({ kind: "text", text: "hello" }), { kind: "text", text: "hello" });
	});
	it("refuses anything malformed or out of range", () => {
		for (const bad of [
			null, [], "x", { kind: "nope" },
			{ kind: "mouse", type: "down", x: 1.5, y: 0, button: "left", clickCount: 1, modifiers: 0 },
			{ kind: "mouse", type: "drag", x: 0, y: 0, button: "left", clickCount: 1, modifiers: 0 },
			{ kind: "mouse", type: "down", x: 0, y: 0, button: "left", clickCount: 9, modifiers: 0 },
			{ kind: "wheel", x: 0, y: 0, deltaX: 0, deltaY: 1e9, modifiers: 0 },
			{ kind: "key", type: "down", key: "x".repeat(40), code: "KeyA", modifiers: 0 },
			{ kind: "key", type: "down", key: "a", code: "KeyA", modifiers: 99 },
			{ kind: "text", text: "" },
			{ kind: "text", text: "x".repeat(2001) },
		]) assert.equal(parseBrowserInput(bad), null, JSON.stringify(bad)?.slice(0, 60));
	});
});
