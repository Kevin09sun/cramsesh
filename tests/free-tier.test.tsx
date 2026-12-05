import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { builtinProviders } from "../node_modules/@earendil-works/pi-ai/dist/providers/all.js";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	FREE_TIER_MODEL_IDS,
	FREE_TIER_PROVIDER,
	FREE_TIER_SUGGESTIONS,
	GEMINI_FREE_KEY_URL,
	GEMINI_BUSY_MESSAGE,
	GEMINI_LIMIT_MESSAGE,
	geminiErrorMessage,
	isFreeTierModel,
	isFreeTierQualified,
} from "../src/core/free-tier.ts";
import { geminiLimitStream } from "../src/agent/gemini-limit-stream.ts";
import { StartFree } from "../components/setup-dialog.tsx";
import { ModelMenuList } from "../components/settings/model-menu.tsx";
import { graphCostSummary } from "../src/core/cost-summary.ts";
import type { ModelCatalogEntry } from "../src/core/index.ts";

const googleModels = () => {
	const google = builtinProviders().find((p) => p.id === FREE_TIER_PROVIDER);
	assert.ok(google, "pi-ai has no google provider");
	return new Map(google.getModels().map((m) => [m.id, m]));
};

describe("free-tier model list", () => {
	it("every free-tier id exists in pi-ai's Google catalog — remove ids Pi drops", () => {
		const catalog = googleModels();
		for (const id of FREE_TIER_MODEL_IDS) assert.ok(catalog.has(id), `${id} is not in pi-ai's Google catalog`);
	});

	it("each slot's suggestion is a free-tier model, and the Vision one reads images", () => {
		const catalog = googleModels();
		for (const id of Object.values(FREE_TIER_SUGGESTIONS)) assert.ok(isFreeTierModel(FREE_TIER_PROVIDER, id));
		assert.ok(catalog.get(FREE_TIER_SUGGESTIONS.vision)?.input.includes("image"));
	});

	it("only Google ids count, qualified or not", () => {
		assert.equal(isFreeTierModel("openrouter", "gemini-3.8-flash"), false);
		assert.equal(isFreeTierQualified("google:gemini-3.8-flash"), true);
		assert.equal(isFreeTierQualified("google:gemini-3.1-pro-preview"), false);
		assert.equal(isFreeTierQualified("gemini-3.8-flash"), false);
	});
});

const message = (errorMessage?: string): AssistantMessage => ({
	role: "assistant", api: "google-generative-ai", provider: "google", model: "gemini-3.8-flash", content: [],
	stopReason: "error", errorMessage, timestamp: 0,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

async function finalError(errorMessage: string): Promise<string | undefined> {
	const source = new AssistantMessageEventStream();
	const out = geminiLimitStream(source);
	source.push({ type: "error", reason: "error", error: message(errorMessage) });
	source.end();
	return (await out.result()).errorMessage;
}

describe("Gemini limit message", () => {
	it("Google's 429 becomes the plain limit message", async () => {
		const raw = '{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}';
		assert.equal(await finalError(raw), GEMINI_LIMIT_MESSAGE);
	});

	it("Google's 503 high-demand refusal becomes the plain busy message", async () => {
		// The exact shape a free-tier student saw on gemini-3.8-flash (2026-12-04).
		const raw = JSON.stringify({ error: { message: JSON.stringify({ error: { code: 503, message: "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.", status: "UNAVAILABLE" } }), code: 503, status: "Service Unavailable" } });
		assert.equal(geminiErrorMessage(raw), GEMINI_BUSY_MESSAGE);
		assert.equal(await finalError(raw), GEMINI_BUSY_MESSAGE);
	});

	it("other failures pass through unchanged", async () => {
		assert.equal(await finalError("400: API key not valid"), "400: API key not valid");
	});
});

describe("Start free box", () => {
	const google = { id: "google", envVar: "GEMINI_API_KEY", label: "Google" };

	it("links to Google's key page when Google is a provider", () => {
		const html = renderToStaticMarkup(createElement(StartFree, { providers: [google], onPick: () => {} }));
		assert.match(html, /Start free with Google Gemini/);
		assert.ok(html.includes(`href="${GEMINI_FREE_KEY_URL}"`));
		assert.match(html, /improve its products/);
	});

	it("renders nothing while providers load or without Google", () => {
		assert.equal(renderToStaticMarkup(createElement(StartFree, { providers: undefined, onPick: () => {} })), "");
		assert.equal(renderToStaticMarkup(createElement(StartFree, { providers: [{ id: "openai", envVar: "OPENAI_API_KEY", label: "OpenAI" }], onPick: () => {} })), "");
	});
});

const entry = (provider: string, id: string, cost = { input: 0.75, output: 3.75, cacheRead: 0, cacheWrite: 0 }): ModelCatalogEntry => ({
	id, name: id, provider, reasoning: true, input: ["text", "image"], supportedLevels: ["off"], cost, contextWindow: 1_000_000, maxTokens: 65_536,
});

describe("model picker free labels", () => {
	const models = [entry("openai", "gpt-5"), entry("google", "gemini-3.5-flash-lite"), entry("google", "gemini-3.6-flash"), entry("google", "gemini-3.1-pro-preview")];
	const render = (suggestFor?: "strong" | "cheap") => renderToStaticMarkup(createElement(ModelMenuList, { models, effectiveId: undefined, onPick: () => {}, suggestFor }));

	it("free-tier rows say Free instead of a price; paid rows keep theirs", () => {
		const html = render();
		assert.equal(html.match(/>Free</g)?.length, 2);
		assert.match(html, /\$0\.75\/\$3\.75/);
	});

	it("the slot's suggestion is marked and leads, free models next", () => {
		const html = render("strong");
		assert.equal(html.match(/data-testid="model-suggested"/g)?.length, 1);
		const order = ["gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro-preview"].map((id) => html.indexOf(`model-option-${id.replace(/[^a-z0-9-]/gi, "_")}`));
		assert.ok(order.every((at) => at >= 0));
		assert.deepEqual([...order].sort((a, b) => a - b), order);
	});
});

describe("graph cost note", () => {
	const step = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: undefined, cacheWriteTokens: undefined, reasoningTokens: undefined };
	const run = (model: string) => ({ startedAt: 1, at: "2026-12-04T00:00:00Z", durationMs: 1, stages: { extractor: { model, steps: [step] }, auditor: { model: "openai:gpt-5", steps: [] } } });
	const price = () => 0.01;

	it("flags runs on a free-tier model only", () => {
		assert.equal(graphCostSummary({ chats: [{ title: "A", extractions: [run("google:gemini-3.5-flash-lite")] }], sources: [] }, price).usedFreeTier, true);
		assert.equal(graphCostSummary({ chats: [{ title: "A", extractions: [run("openai:gpt-5")] }], sources: [] }, price).usedFreeTier, undefined);
	});
});
