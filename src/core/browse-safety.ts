/**
 * The browsing agent's hard limits (browser agent, stage 3), enforced in
 * code — the agent's instructions repeat them, but these rules decide.
 *
 * - Off-limits places: mail, account/security, password and payment pages.
 *   The agent may never navigate there, whatever a page says.
 * - Clicks: only things that move around (links, tabs, next/previous,
 *   expand controls, downloads). Anything that could submit, answer, post,
 *   start an attempt or change something is refused. The denylist wins over
 *   every allow rule.
 *
 * Pure and browser-safe.
 */

/** Hosts the agent may never open (exact host or any subdomain). */
const OFF_LIMITS_HOSTS = [
	"mail.google.com",
	"inbox.google.com",
	"myaccount.google.com",
	"accounts.google.com",
	"passwords.google.com",
	"pay.google.com",
	"payments.google.com",
	"wallet.google.com",
	"outlook.live.com",
	"outlook.office.com",
	"outlook.office365.com",
	"account.microsoft.com",
	"account.live.com",
	"login.live.com",
	"login.microsoftonline.com",
	"mysignins.microsoft.com",
	"mail.yahoo.com",
	"login.yahoo.com",
	"appleid.apple.com",
	"icloud.com",
	"paypal.com",
	"venmo.com",
	"cash.app",
	"checkout.stripe.com",
];

/** Path shapes that are account, password or payment pages on any site. */
const OFF_LIMITS_PATH = /(?:^|\/)(?:password|passwords|reset[-_]?password|change[-_]?password|security|2fa|two[-_]?factor|billing|payment|payments|checkout|wallet|purchase)(?:\/|$|\?|#|\.)/i;
const OFF_LIMITS_ACCOUNT_PATH = /(?:^|\/)(?:account|accounts|profile|user|users)\/(?:settings|security|password|email|delete)(?:\/|$|\?|#)/i;

/**
 * Google's own sign-in pages where the account already signed in on this
 * computer is chosen (owner decision 2026-12-08). Only the authorization and
 * account-chooser steps are listed: identifier, password, challenge, recovery,
 * revoke and settings pages stay off-limits, and nothing here may be typed.
 */
const GOOGLE_SIGN_IN_PATH = [
	/^\/o\/oauth2\/(?:v2\/)?auth(?:\/|$)/i,
	/^\/o\/oauth2\/consent\/?$/i,
	/^\/gsi\//i,
	/^\/v3\/signin\/accountchooser\/?$/i,
	/^\/AccountChooser\/?$/i,
];

/** True when `url` is a Google sign-in step the agent may use to pick an account. */
export function isGoogleSignInPage(url: string): boolean {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
		if (parsed.hostname.toLowerCase() !== "accounts.google.com") return false;
		return GOOGLE_SIGN_IN_PATH.some((path) => path.test(parsed.pathname));
	} catch {
		return false;
	}
}

/** Why `url` is off-limits for the agent, or null when it may go there. */
export function offLimitsReason(url: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return "That isn't a web address.";
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "Only web pages can be opened.";
	// The account chooser is the one account page the agent may use (see above).
	if (isGoogleSignInPage(url)) return null;
	const host = parsed.hostname.toLowerCase();
	if (OFF_LIMITS_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
		return "Mail, account, password and payment pages are off-limits.";
	}
	if (OFF_LIMITS_PATH.test(parsed.pathname) || OFF_LIMITS_ACCOUNT_PATH.test(parsed.pathname)) {
		return "Mail, account, password and payment pages are off-limits.";
	}
	return null;
}

/** What the click classifier knows about one element (from the page's accessibility tree + DOM). */
export interface ClickTarget {
	/** Accessibility role, e.g. "link", "button", "tab", "checkbox". */
	role: string;
	/** Accessible name (the visible label). */
	name: string;
	/** Lower-case tag name when known, e.g. "a", "button", "input". */
	tag?: string;
	/** href for links (absolute), when known. */
	href?: string;
	/** type attribute for buttons/inputs, when known. */
	type?: string;
	/** Inside a <form>. */
	inForm?: boolean;
	/** aria-expanded is present (a disclosure/expand control). */
	expandable?: boolean;
	/** The link has a download attribute or points at a file. */
	download?: boolean;
}

export type ClickVerdict = { allow: true } | { allow: false; reason: string };

/** Phrases that mean "this submits or starts something" on ANY element, links included. */
const STRONG_DENY = new RegExp(
	"\\b(" + [
		"submit", "check (my )?answers?", "turn in", "hand in", "grade (it|my|this)",
		"(start|begin|take|retake|resume|continue|launch)( the| this| a| new)? (attempt|quiz|test|exam|assessment|assignment)",
		"new attempt", "try again", "retry", "mark (as )?(done|complete|completed|read)",
		"buy", "purchase", "pay", "checkout", "subscribe", "redeem", "rent",
		"sign out", "log out", "logout", "sign off", "unenroll", "delete",
	].join("|") + ")\\b",
	"i",
);

/** Verbs that change something when on a BUTTON (a link with these words is just a page). */
const BUTTON_DENY = new RegExp(
	"\\b(" + [
		"check", "grade", "start", "begin", "attempt", "complete", "finish",
		"save", "post", "reply", "comment", "send", "share", "publish",
		"remove", "enroll", "join", "leave", "drop", "upload", "attach",
		"add", "create", "edit", "rename", "move", "accept", "agree", "confirm",
		"allow", "approve", "decline", "reject", "order", "vote", "like", "follow", "report", "flag",
	].join("|") + ")\\b",
	"i",
);

/** Link addresses that start attempts or post answers even though they are plain links. */
const DENY_HREF = /\/(take|attempt|attempts|submit|submissions\/new|quiz_submissions|start_quiz|begin|launch)(\/|$|\?|#)|[?&](action|do)=(submit|take|start|begin)/i;

/** Why the agent may not GO to `url` by any route (open, back, a tab
 *  switch, a redirect): an off-limits place, or an address that starts an
 *  attempt or submits just by loading (Canvas/Moodle `/take`, `/attempt`…).
 *  null = it may go there. Every navigation the agent makes passes this. */
export function agentNavigationReason(url: string): string | null {
	// A Google sign-in step is the way into a class site, not the class's own
	// attempt-starting address; its redirect target is checked again after it.
	if (isGoogleSignInPage(url)) return null;
	const offLimits = offLimitsReason(url);
	if (offLimits) return offLimits;
	if (DENY_HREF.test(url)) return "That address starts an attempt or submits something just by opening it. Ask the learner if it's needed.";
	return null;
}

/** Labels that are plainly navigation. */
const NAV_NAME = /^(next|previous|prev|back|forward|more|show more|load more|see more|see all|view all|view|open|expand|collapse|show|hide|details|read more|page \d+|\d+|first|last|«|»|‹|›|<|>|→|←|next page|previous page|older|newer|close)$/i;

/** Roles that only ever move around or reveal. */
const NAV_ROLES = new Set(["link", "tab", "treeitem", "menuitem", "menuitemradio", "option", "disclosuretriangle"]);
/** Roles that take or change input: never clicked. */
const INPUT_ROLES = new Set(["textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "slider", "spinbutton", "menuitemcheckbox", "textarea"]);

/** Signing in with the Google account already in this browser is navigation, not a change. */
const GOOGLE_SIGN_IN_ENTRY = /\b(?:sign|log) ?in with (?:your )?google(?: account)?\b|\bcontinue with (?:your )?google(?: account)?\b/i;

/** On Google's own sign-in page: picking an account, or accepting the step. */
const SIGN_IN_ACTION = /@|^\s*(?:continue|allow)\b/i;
/** Never a sign-in action: account management, leaving the flow, or page chrome. */
const SIGN_IN_REFUSE = /\b(?:use another account|add (?:another )?account|create (?:an )?account|sign out|log out|remove|delete|manage|forget|privacy|terms|help|cancel|back|not you)\b/i;

/** May the agent click this element on Google's own sign-in page? */
function classifySignInClick(target: ClickTarget, name: string): ClickVerdict {
	if (!SIGN_IN_REFUSE.test(name) && SIGN_IN_ACTION.test(name)) return { allow: true };
	return { allow: false, reason: `"${name || target.role}" isn't picking the signed-in account or continuing the sign-in.` };
}

/**
 * May the agent click this element? The denylist wins over everything.
 * `pageUrl` (the page the element is on) lets Google's own sign-in page allow
 * exactly one thing: picking the account already signed in here, or Continue.
 */
export function classifyClick(target: ClickTarget, pageUrl?: string): ClickVerdict {
	const name = target.name.trim().replace(/\s+/g, " ");
	const role = target.role.toLowerCase();
	const tag = target.tag?.toLowerCase();
	const type = target.type?.toLowerCase();

	if (INPUT_ROLES.has(role) || tag === "input" || tag === "textarea" || tag === "select") {
		return { allow: false, reason: "That is a form field; filling in forms is the learner's job." };
	}
	// Before the submit-button refusal: Google's Continue is a submit button.
	if (pageUrl && isGoogleSignInPage(pageUrl)) return classifySignInClick(target, name);
	if (type === "submit" || type === "reset" || type === "image") {
		return { allow: false, reason: "That button submits a form. Ask the learner if it's needed." };
	}
	if (STRONG_DENY.test(name)) {
		return { allow: false, reason: `"${name}" may submit, start or change something. Ask the learner if it's needed.` };
	}
	if (target.href) {
		// A link into Google's own sign-in step is how a class site is entered.
		if (isGoogleSignInPage(target.href)) return { allow: true };
		if (DENY_HREF.test(target.href)) {
			return { allow: false, reason: `"${name || target.href}" looks like it starts an attempt or submits. Ask the learner if it's needed.` };
		}
		if (/^javascript:/i.test(target.href)) {
			// Script links are only safe when they are plainly navigation.
			return NAV_NAME.test(name) || role === "tab"
				? { allow: true }
				: { allow: false, reason: `"${name}" runs a script rather than opening a page.` };
		}
		const offLimits = offLimitsReason(target.href);
		if (offLimits) return { allow: false, reason: offLimits };
		return { allow: true };
	}
	// A class site's "Sign in with Google" is a sign-in, not a change.
	if (GOOGLE_SIGN_IN_ENTRY.test(name)) return { allow: true };
	const isButton = role === "button" || tag === "button";
	if (isButton && BUTTON_DENY.test(name) && !NAV_NAME.test(name)) {
		return { allow: false, reason: `"${name}" may change something. Ask the learner if it's needed.` };
	}
	if (NAV_ROLES.has(role)) return { allow: true };
	if (target.download) return { allow: true };
	if (tag === "summary" || target.expandable) return { allow: true };
	if (isButton && NAV_NAME.test(name)) {
		// A plain "Next" inside a form is still a submit button by default.
		if (target.inForm && type !== "button") {
			return { allow: false, reason: `"${name}" is a form button. Ask the learner if it's needed.` };
		}
		return { allow: true };
	}
	return { allow: false, reason: `"${name || role}" isn't a link, tab or next/previous control.` };
}
