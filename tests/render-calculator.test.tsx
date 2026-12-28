/** The on-screen calculator as it is drawn: every key is there and named, and
 *  each kind of screen shows what the calculator holds. */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CalculatorButton } from "../components/calculator/calculator-provider.tsx";
import { Screen } from "../components/calculator/screen.tsx";
import { Ti84 } from "../components/calculator/ti84.tsx";
import { ARROWS, KEYS } from "../lib/calculator/keys.ts";
import { Calculator } from "../lib/calculator/machine.ts";

const after = (...keys: string[]) => { const calc = new Calculator(); for (const id of keys) calc.press(id); return calc; };
const screen = (calc: Calculator) => renderToStaticMarkup(<Screen calc={calc} />);
const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("on-screen calculator", () => {
	it("has every key once, each with a spoken name", () => {
		const html = renderToStaticMarkup(<Ti84 calc={new Calculator()} />);
		for (const { id } of [...KEYS, ...ARROWS]) {
			const shown = id.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
			assert.equal(html.split(`data-key="${shown}"`).length, 2, id);
		}
		assert.equal((html.match(/data-key="[^"]+" aria-label="[^"]+"/g) ?? []).length, KEYS.length + ARROWS.length);
	});
	it("shows the entry on the left and the answer on the right", () => {
		assert.match(words(screen(after("2", "+", "3", "enter"))), /MP 2 \+ 3 5$/);
	});
	it("stacks a fraction instead of writing it on one line", () => {
		assert.match(screen(after("1", "alpha", "x", "2")), /ti-frac/);
	});
	it("shows × and ÷ the way a TI-84 screen does", () => {
		assert.match(words(screen(after("6", "×", "7", "÷", "2"))), /6 \* 7 \/ 2/);
	});
	it("explains an error in words", () => {
		const html = screen(after("5", "÷", "0", "enter"));
		assert.match(html, /DIVIDE BY 0/);
		assert.match(html, /divides by zero/);
	});
	it("draws every other kind of screen", () => {
		assert.match(screen(after("math")), /role="tab"[^>]*>PROB</);
		assert.match(screen(after("y=", "x")), /Plot1/);
		assert.match(screen(after("y=", "x", "graph")), /<canvas/);
		assert.match(words(screen(after("y=", "x", "sq", "2nd", "graph"))), /X Y1 0 0 1 1 2 4/);
		assert.match(words(screen(after("mode"))), /RADIAN DEGREE/);
		assert.match(words(screen(after("stat", "1"))), /L1 L2 L3 L4/);
		assert.match(words(screen(after("2nd", "inv", "right", "right", "1"))), /MATRIX\[A\]/);
		assert.match(screen(after("2nd", "on")), /The calculator is off/);
	});
	it("the button is named even where only its icon fits", () => {
		assert.match(renderToStaticMarkup(<CalculatorButton shortcut />), /aria-label="Calculator"/);
	});
});
