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

/** Where a browsing run's time went (seconds): in the browser, per tool, or waiting on the model. */
export interface BrowseTiming {
	seconds: number;
	browserSeconds: number;
	modelSeconds: number;
	byTool: Record<string, { count: number; seconds: number }>;
}

/** One agent action in a run's step log, so a failed save can be read afterwards. */
export interface BrowseLogEntry {
	/** Seconds from the start of the run. */
	at: number;
	tool: string;
	/** The action's input, shortened. */
	input: string;
	/** The first lines of what it returned (or the error), shortened. */
	outcome: string;
	seconds: number;
}

/** How one file's save spent its time, for the run log. */
export interface SaveTiming {
	/** The whole save, in ms. */
	ms: number;
	/** Reading the page that named the file, in ms, and how that page was read. */
	pageMs: number;
	page: "html" | "rendered" | "none";
	/** Fetching the file, in ms. */
	fetchMs: number;
	/** Waiting on the site's "too many requests" answers, in ms. */
	waitMs: number;
	/** Chrome's own download fallback, in ms. */
	fallbackMs: number;
}

/** Something the agent saved during a run (browser agent stage 4). */
export interface SavedItem {
	kind: "file" | "problems";
	/** File name as saved (e.g. "Unit 4 Study Guide.pdf", "problems-unit-4-review.md"). */
	name: string;
	/** Absolute path on this computer. */
	path: string;
	/** The page or link it came from. */
	source: string;
	/** Where its save's time went; the run log shows it per file. */
	timing?: SaveTiming;
}

/** One folder on the page, read without opening it: what is inside, numbered
 *  after the page's own items. `unread` when it couldn't be read in time. */
export interface FolderPeek {
	folder: string;
	items: PageElement[];
	unread?: boolean;
}

/** What one folder save did. */
export interface FolderSave {
	/** The folder's page title (or address). */
	folder: string;
	saved: SavedItem[];
	/** One line per page or file that couldn't be read or saved, with why. */
	failed: string[];
	/** The walk's folder pages: how many were read from their HTML (quick), how many loaded, and how long. */
	pages: { quick: number; loaded: number; ms: number };
}

/** The e-book pages on screen, captured for a copier (PNG, base64). */
export interface PageCapture {
	png: string;
	url: string;
	title: string;
}

/** A figure's box on the page picture, as fractions (0–1) of its width and height. */
export interface FigureBox {
	left: number;
	top: number;
	width: number;
	height: number;
}

/** What a copier read off a page picture. */
export interface CopiedPages {
	/** The printed page numbers, as shown ("142–143"). */
	pages: string;
	problems: Array<{ label?: string; text: string; figures?: FigureBox[] }>;
}

/** One problem the agent copies from the current page. */
export interface ProblemInput {
	/** Its number or label as shown ("3", "Q4b", "Practice 2"). */
	label?: string;
	/** The problem, copied exactly. */
	text: string;
	/** Numbers (refs) of pictures from the latest snapshot that the problem needs. */
	figures?: number[];
}

/** Where a run saves (browser agent stage 4): a folder, or null when this
 *  run may not save (saving is then refused with a plain reason). */
export interface SaveTarget {
	dir: string;
	/** Tests mode: the test whose sweep reads `folder` (the saves land inside it),
	 *  so each saved file is read into that sweep while the run goes on. */
	sweep?: { testId: string; folder: string };
}

/** Thrown when a limit refuses an action; `message` is shown to the agent as is. */
export class BrowseRefusal extends Error {}

/** Thrown when the run was stopped (job aborted, browser closed). */
export class BrowseStopped extends Error {}

export interface AgentBrowser {
	/** Take the wheel: opens the browser if needed, controller → agent, status.agent set, submit blocker on. */
	begin(chatId: string, goal: string, save: SaveTarget | null): Promise<void>;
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
	/** Click a spot in the latest page picture (fractions 0–1 of its width and height). What is
	 *  under the spot passes the same checks as click. Returns a one-line outcome. */
	clickAt(x: number, y: number): Promise<string>;
	/** Type into a one-line box from the latest snapshot, then press Enter. Boxes that look
	 *  like they take an answer or a message, and forms that post, are refused (BrowseRefusal).
	 *  Returns a one-line outcome. */
	typeIn(ref: number, text: string): Promise<string>;
	/** Save the file a snapshot item links to (Google Docs/Slides/Sheets exported). An item that
	 *  opens a page holding its files (a Schoology or Canvas file page) saves those files.
	 *  BrowseRefusal when not allowed. */
	saveFile(ref: number): Promise<SavedItem[]>;
	/** Fetch the file `ref` links to (as saveFile does) into a scratch folder removed when the run
	 *  ends, so its text can be read without it joining the saved material. */
	readFile(ref: number): Promise<SavedItem[]>;
	/** Save every file in the folder `ref` links to (or the page now open), subfolders included. */
	saveFolder(ref?: number): Promise<FolderSave>;
	/** Read the folders the latest snapshot links to, without opening them, and number what is
	 *  inside (saveFile, saveFolder and click take those numbers too). Empty when there are none. */
	peekFolders(): Promise<FolderPeek[]>;
	/** Capture the page pictures on screen (an e-book spread) for a copier. BrowseRefusal when there are none. */
	capturePages(): Promise<PageCapture>;
	/** Save problems copied from the current page as one Markdown file, with figure pictures beside it. */
	saveProblems(problems: ProblemInput[]): Promise<SavedItem>;
}
