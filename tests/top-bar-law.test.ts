/**
 * Every page's top bar is TopBar. The Windows and Linux builds draw
 * minimize / maximize / close over the page's top-right corner, and only
 * TopBar keeps its buttons clear of them; hand-written bars on the Tests and
 * AP pages put "New course" underneath.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const sources = ["app", "components"].flatMap((dir) =>
	readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".tsx"))
		.map((file) => ({ file: `${dir}/${file.replaceAll("\\", "/")}`, text: readFileSync(join(root, dir, file), "utf8") })),
);

test("a page draws its top bar with TopBar", () => {
	const offenders = sources
		.filter(({ file }) => file !== "components/top-bar.tsx" && file !== "components/sidebar.tsx")
		// A sidebar toggle beside anything else is a hand-written bar. The two
		// bar-less surfaces float the toggle alone over the page.
		.filter(({ text }) => text.includes("<SidebarToggle") && !/<div className="pointer-events-auto">\s*<SidebarToggle \/>\s*<\/div>\s*<\/header>/.test(text))
		.map(({ file }) => file);
	assert.deepEqual(offenders, [], "Use <TopBar> from components/top-bar.tsx instead of your own <header>: it keeps clear of the window buttons.");
});

test("every page has a top bar, or is one of the bar-less surfaces", () => {
	const barless = ["app/page.tsx", "app/chat/new/page.tsx", "app/settings/page.tsx"]; // home, a new draft, a redirect
	const views: Record<string, string> = {
		"app/chat/[id]/page.tsx": "components/chat.tsx",
		"app/ap/[id]/page.tsx": "components/ap/course-view.tsx",
		"app/tests/[id]/page.tsx": "components/test-prep/readiness-view.tsx",
		"app/tests/[id]/cheat-sheet/page.tsx": "components/test-prep/cheat-sheet-view.tsx",
	};
	const missing = sources
		.filter(({ file }) => /^app\/(.*\/)?(page|not-found)\.tsx$/.test(file) && !barless.includes(file))
		.filter(({ file, text }) => !(text + (sources.find((s) => s.file === views[file])?.text ?? "")).includes("<TopBar"))
		.map(({ file }) => file);
	assert.deepEqual(missing, [], "Start the page with <TopBar>, or add the component that draws it to `views`.");
});

test("a surface that fills the window keeps its bar clear of the window buttons", () => {
	const covers = sources.filter(({ text }) => /className="[^"]*fixed inset-0[^"]*flex-col[^"]*bg-background["\s]/.test(text));
	assert.ok(covers.length >= 2, "the free-response view and the browser panel are found");
	assert.deepEqual(covers.filter(({ text }) => !text.includes("lh-wco-gutter")).map(({ file }) => file), [], "Give its bar `lh-drag lh-wco-gutter`.");
});
