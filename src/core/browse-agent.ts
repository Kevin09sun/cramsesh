/**
 * The browsing agent's view of the owner's browser (browser agent, stage 3):
 * the interface src/server/browse-page.ts implements and the browse job's
 * tools call. Every action respects the hard limits in
 * src/core/browse-safety.ts and pauses while the owner is driving.
 */
import type { BrowserTab } from "./browser.ts";
import type { ClickTarget } from "./browse-safety.ts";

/** One clickable thing on the page, numbered for the agent. */
export interface PageElement extends ClickTarget {
	/** The number the agent uses with click(ref). Stable until the next snapshot. */
	ref: number;
}

export interface PageSnapshot {
	title: string;
	url: string;
	/** The page's readable text (headings, paragraphs, lists, tables), whitespace-tidied. */
	text: string;
	/** True when `text` was cut to fit (the agent can scroll and snapshot again). */
	truncated: boolean;
	elements: PageElement[];
	/** A JPEG of the viewport (base64) when the page has little readable text (image-based readers). */
	screenshot?: string;
}

/** Thrown when a limit refuses an action; `message` is shown to the agent as is. */
export class BrowseRefusal extends Error {}

/** Thrown when the run was stopped (job aborted, browser closed). */
export class BrowseStopped extends Error {}

export interface AgentBrowser {
	/** Take the wheel: opens the browser if needed, controller → agent, status.agent set, submit blocker on. */
	begin(chatId: string, goal: string): Promise<void>;
	/** Give the wheel back: controller → owner, status.agent cleared, submit blocker off. Safe to call twice. */
	end(): Promise<void>;
	/** Update the one-line activity shown in the panel and chat. */
	setActivity(activity: string): void;
	snapshot(): Promise<PageSnapshot>;
	/** Returns a one-line outcome ("Opened 'Unit 4' — https://…"). BrowseRefusal when not allowed. */
	click(ref: number): Promise<string>;
	open(url: string): Promise<string>;
	scroll(direction: "up" | "down"): Promise<string>;
	back(): Promise<string>;
	tabs(): Promise<BrowserTab[]>;
	switchTab(id: string): Promise<string>;
	/** Ask the learner to do something; resolves when they hand back (or BrowseStopped). */
	askLearner(reason: string): Promise<void>;
}
