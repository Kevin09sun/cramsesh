/**
 * Which model draws a figure: the strong one, unless it cannot see images —
 * the figure maker looks at every render, so it then runs on Vision.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, it } from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-figure-model-"));
process.env.LH_DATA_DIR = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

it("figures run on the strong model, or on Vision when the strong one cannot see images", async () => {
	const { piModels } = await import("../src/agent/models.ts");
	const { settingsStore } = await import("../src/store/settings.ts");
	const { resolveEngine } = await import("../src/server/sweep-engines.ts");
	const catalog = piModels().getModels("openrouter");
	const pick = (sees: boolean, not?: string) => {
		const model = catalog.find((m) => m.input.includes("image") === sees && m.id !== not);
		assert.ok(model, `the catalog has a model that ${sees ? "sees" : "does not see"} images`);
		return { provider: "openrouter", id: model.id };
	};
	const seeing = pick(true);
	const vision = pick(true, seeing.id);
	const blind = pick(false);
	const use = (strong: typeof seeing) => settingsStore.writeSettings({ version: 1, models: { strong: { model: strong }, vision: { model: vision } } });

	use(seeing);
	assert.equal(resolveEngine("visualMaker")?.model.id, seeing.id);
	use(blind);
	assert.equal(resolveEngine("visualMaker")?.model.id, vision.id);
	assert.equal(resolveEngine("demoBuilder")?.model.id, blind.id, "a demo needs no eyes");
});
