/**
 * Practice problems the browsing agent pulled for an AP course (browser
 * agent stage 6): read back per unit for ap_pulled_examples and the
 * ap_question gate. They live in local app data (config.ts apPulledLocation),
 * never beside the official papers.
 */
import fs from "node:fs";
import path from "node:path";
import { apPulledLocation } from "../../config.ts";
import type { ApPulledPort } from "../agent/tools/ap.ts";

const PROBLEMS_TEXT_MAX = 20_000;
const UNIT_TEXT_MAX = 60_000;

function filesIn(dir: string): string[] {
	try {
		return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
	} catch {
		return [];
	}
}

export const apPulled: ApPulledPort = {
	units(courseId) {
		const courseDir = path.dirname(apPulledLocation(courseId, null));
		let entries: fs.Dirent[] = [];
		try {
			entries = fs.readdirSync(courseDir, { withFileTypes: true });
		} catch {
			return [];
		}
		return entries
			.filter((e) => e.isDirectory() && e.name !== "general" && filesIn(path.join(courseDir, e.name)).length > 0)
			.map((e) => e.name);
	},
	read(courseId, unitId) {
		const dir = apPulledLocation(courseId, unitId);
		const problems: Array<{ name: string; text: string }> = [];
		const files: string[] = [];
		let total = 0;
		for (const name of filesIn(dir)) {
			if (/\.md$/i.test(name)) {
				if (total >= UNIT_TEXT_MAX) continue;
				const text = fs.readFileSync(path.join(dir, name), "utf8").slice(0, Math.min(PROBLEMS_TEXT_MAX, UNIT_TEXT_MAX - total));
				total += text.length;
				problems.push({ name, text });
			} else if (!/-fig-\d+\.png$/i.test(name)) {
				// Figure pictures belong to a problems file; list only the documents.
				files.push(name);
			}
		}
		return { problems, files };
	},
};
