/**
 * Light mode: the saved appearance mode actually changes the page. The
 * palette, the class swap, the pre-paint boot script, and the surfaces that
 * used to assume a dark page.
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { applyThemeMode, derivedPalette, appearanceVars, resolveAppearance, THEME_BOOT_SCRIPT } from "../components/settings/appearance.tsx";
import { AppearanceSection } from "../components/settings/appearance-section.tsx";
import { confidenceRailStyle } from "../components/confidence-rail.tsx";
import { mermaidThemeForMode } from "../components/mermaid-render.ts";

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

function block(selector: string): Record<string, string> {
	// The palettes are declared as :root:not(.light) / :root:not(.dark) so
	// the stylesheet reads them as declared theme blocks; the class on
	// <html> still selects which one applies.
	const start = css.indexOf(`${selector} {`);
	assert.ok(start >= 0, `${selector} block exists`);
	const body = css.slice(start, css.indexOf("\n}", start));
	return Object.fromEntries([...body.matchAll(/^\s*(--[\w-]+|color-scheme):\s*([^;]+);/gm)].map((m) => [m[1]!, m[2]!]));
}

function fakeRoot(initial: string[]) {
	const classes = new Set(initial);
	return {
		classes,
		classList: {
			add: (name: string) => { classes.add(name); },
			remove: (name: string) => { classes.delete(name); },
		},
	};
}

/** WCAG relative-luminance contrast for #rrggbb. */
function contrast(a: string, b: string): number {
	const lum = (hex: string) => {
		const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
		return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
	};
	const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
	return (hi! + 0.05) / (lo! + 0.05);
}

describe("light palette", () => {
	it("defines every token the dark palette does", () => {
		const dark = block(":root:not(.light)");
		const light = block(":root:not(.dark)");
		for (const token of Object.keys(dark)) assert.ok(token in light, `${token} missing from .light`);
	});

	it("tells the browser the page is light", () => {
		assert.equal(block(":root:not(.dark)")["color-scheme"], "light");
	});

	it("text stays readable on the page and on raised surfaces", () => {
		const t = block(":root:not(.dark)");
		assert.ok(contrast(t["--foreground"]!, t["--background"]!) >= 7, "body text");
		assert.ok(contrast(t["--muted-foreground"]!, t["--background"]!) >= 4.5, "muted text on page");
		assert.ok(contrast(t["--muted-foreground"]!, t["--card"]!) >= 4.5, "muted text on cards");
		assert.ok(contrast(t["--background"]!, t["--foreground"]!) > 1, "page is lighter or darker than text");
		assert.ok(parseInt(t["--background"]!.slice(1, 3), 16) > 0xe0, "the page is actually light");
	});
});

describe("applyThemeMode", () => {
	it("light swaps the html class", () => {
		const root = fakeRoot(["dark", "font-var"]);
		applyThemeMode(root, "light");
		assert.deepEqual([...root.classes].sort(), ["font-var", "light"]);
	});

	it("dark swaps it back", () => {
		const root = fakeRoot(["light", "font-var"]);
		applyThemeMode(root, "dark");
		assert.deepEqual([...root.classes].sort(), ["dark", "font-var"]);
	});
});

describe("THEME_BOOT_SCRIPT (runs before first paint)", () => {
	function run(stored: string | null | Error) {
		const root = fakeRoot(["light"]);
		const localStorage = { getItem: () => { if (stored instanceof Error) throw stored; return stored; } };
		new Function("document", "localStorage", THEME_BOOT_SCRIPT)({ documentElement: root }, localStorage);
		return [...root.classes];
	}
	it("boot script switches to dark only when the stored preference is dark", () => {
		assert.deepEqual(run("dark"), ["dark"]);
		assert.deepEqual(run("light"), ["light"]);
		assert.deepEqual(run(null), ["light"]);
		assert.deepEqual(run(new Error("denied")), ["light"]);
	});
	it("ignores garbage values", () => assert.deepEqual(run("purple"), ["light"]));
});

describe("custom background follows the mode", () => {
	it("light surfaces step darker than the page", () => {
		const p = derivedPalette("#ffffff", "light");
		assert.equal(p["--card"], "#f7f7f7");
		assert.equal(p["--accent"], "#e9e9e9");
		assert.equal(p["--border"], "#d0d0d0");
		assert.equal(p["--primary-foreground"], "#ffffff");
	});

	it("the provider's mapping passes the mode through", () => {
		const vars = appearanceVars(resolveAppearance({ mode: "light", background: "#ffffff" }));
		assert.equal(vars["--card"], "#f7f7f7");
	});
});

describe("surfaces that assumed a dark page", () => {
	it("the confidence rail's empty track follows the theme", () => {
		const style = confidenceRailStyle(50);
		assert.equal(style.backgroundColor, "var(--background)");
		assert.ok(!String(style.backgroundImage).includes("rgba(230,230,230"), "ticks are not fixed light grey");
	});

	it("diagrams use mermaid's light theme in light mode", () => {
		assert.equal(mermaidThemeForMode("light").theme, "default");
		assert.equal(mermaidThemeForMode("dark").theme, "dark");
	});

	it("no drawing paints fixed white ink on the light page", async () => {
		// Issue #101: the plan diagram's white outlines, arrows and titles were
		// invisible on cream. White ink is dark-mode only.
		const { readdirSync } = await import("node:fs");
		const files = readdirSync(new URL("../components", import.meta.url), { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f));
		const bare: string[] = [];
		for (const f of files) {
			const source = readFileSync(new URL(`../components/${f.replaceAll("\\", "/")}`, import.meta.url), "utf8");
			for (const m of source.matchAll(/(^|[^\w:/-])((?:stroke|fill)-white)\b/g)) bare.push(`${f}: ${m[2]}`);
		}
		assert.deepEqual(bare, [], "pair white ink with the page's ink instead, e.g. `stroke-foreground dark:stroke-white`");
	});

	it("the plan's grayed-out lines stay visible on the light page", () => {
		// The plan's "not yet" outlines and arrows are muted ink at a fade; on
		// light they must clear 3:1 (non-text contrast) on the page and on the
		// box fill they border. The cream border token they used before is ~1.2:1.
		const source = readFileSync(new URL("../components/plan-block.tsx", import.meta.url), "utf8");
		const fade = Number(source.match(/"stroke-muted-foreground\/(\d+) dark:stroke-border"/)?.[1]) / 100;
		assert.ok(fade > 0 && fade <= 1, "the plan's dim stroke is muted ink with a fade");
		const light = block(":root:not(.dark)");
		const over = (ink: string, under: string) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(ink.slice(i, i + 2), 16) * fade + parseInt(under.slice(i, i + 2), 16) * (1 - fade)).toString(16).padStart(2, "0")).join("");
		for (const surface of [light["--background"]!, light["--card"]!]) {
			const c = contrast(over(light["--muted-foreground"]!, surface), surface);
			assert.ok(c >= 3, `dim plan ink on ${surface}: ${c.toFixed(2)}:1`);
		}
	});
});

describe("Settings mode control", () => {
	const tag = (html: string, id: string) => html.match(new RegExp(`<[^>]*data-testid="${id}"[^>]*>`))?.[0] ?? "";

	it("is a live Dark/Light choice", () => {
		const html = renderToStaticMarkup(<AppearanceSection appearance={undefined} onSectionChange={() => {}} />);
		assert.ok(!tag(html, "select-mode").includes("disabled"), "enabled");
		assert.ok(!tag(html, "row-mode").includes("opacity-40"), "not dimmed");
		assert.ok(!html.includes("Coming soon"));
		assert.match(html, /<option value="light"[^>]*>Light<\/option>/);
	});

	it("shows the saved mode", () => {
		const html = renderToStaticMarkup(<AppearanceSection appearance={{ mode: "light" }} onSectionChange={() => {}} />);
		assert.match(html, /<option value="light" selected[^>]*>Light<\/option>/);
	});
});

describe("light mode readability", () => {
	it("every translucent text colour the components use is readable on the light page", async () => {
		const { readdirSync } = await import("node:fs");
		const files = readdirSync(new URL("../components", import.meta.url), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx"));
		const used = new Set<string>();
		for (const f of files) {
			const source = readFileSync(new URL(`../components/${f.replaceAll("\\", "/")}`, import.meta.url), "utf8");
			for (const m of source.matchAll(/\b(?:placeholder:)?text-(?:muted-foreground|foreground|card-foreground)\/\d+/g)) used.add(m[0]);
		}
		assert.ok(used.size > 5, "found the translucent text classes");
		for (const cls of used) {
			const escaped = "." + cls.replace(/[:/]/g, (c) => "\\" + c);
			assert.ok(css.includes(escaped), `${cls} has a light-mode override in globals.css`);
		}
	});

	it("graph region labels use the page's own ink, not a per-region hue", async () => {
		const { regionLabelColor } = await import("../components/graph-canvas.ts");
		// Redesign 2026-12-06: one neutral wash for every region; the label is the
		// foreground token the caller resolved, so it is dark on the light
		// page and pale on the dark one by construction.
		assert.equal(regionLabelColor({ hoverText: "#1f3a5f" } as never), "#1f3a5f");
		assert.equal(regionLabelColor({ hoverText: "#ede6d6" } as never), "#ede6d6");
	});
});
