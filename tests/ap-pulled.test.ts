import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-ap-pulled-"));
process.env.LH_AP_PULLED_DIR = ROOT;
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const { apPulled } = await import("../src/server/ap-pulled.ts");

test("pulled practice is read per unit: problem sets as text, documents listed, figures and general ignored", () => {
	const unit = path.join(ROOT, "ap_course_1", "unit_limits");
	fs.mkdirSync(unit, { recursive: true });
	fs.mkdirSync(path.join(ROOT, "ap_course_1", "general"), { recursive: true });
	fs.mkdirSync(path.join(ROOT, "ap_course_1", "unit_empty"), { recursive: true });
	fs.writeFileSync(path.join(unit, "problems-unit-1.md"), "## 1\n\nFind the limit.");
	fs.writeFileSync(path.join(unit, "problems-unit-1-fig-1.png"), "png");
	fs.writeFileSync(path.join(unit, "Unit 1 worksheet.pdf"), "%PDF");
	fs.writeFileSync(path.join(ROOT, "ap_course_1", "general", "misc.md"), "x");
	assert.deepEqual(apPulled.units("ap_course_1"), ["unit_limits"]);
	assert.deepEqual(apPulled.read("ap_course_1", "unit_limits"), {
		problems: [{ name: "problems-unit-1.md", text: "## 1\n\nFind the limit." }],
		files: ["Unit 1 worksheet.pdf"],
	});
	assert.deepEqual(apPulled.units("no_course"), []);
	assert.deepEqual(apPulled.read("ap_course_1", "unit_missing"), { problems: [], files: [] });
	assert.throws(() => apPulled.read("ap_course_1", "../escape"), /Invalid unit id/);
});
