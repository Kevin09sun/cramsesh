import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentNavigationReason, classifyClick, offLimitsReason, type ClickTarget } from "../src/core/browse-safety.ts";

describe("off-limits places", () => {
	it("blocks mail, account, password and payment pages", () => {
		for (const url of [
			"https://mail.google.com/mail/u/0/#inbox",
			"https://myaccount.google.com/security",
			"https://accounts.google.com/signin",
			"https://passwords.google.com/",
			"https://pay.google.com/",
			"https://outlook.office.com/mail/",
			"https://account.microsoft.com/",
			"https://www.paypal.com/checkoutnow",
			"https://canvas.example.edu/profile/settings/password",
			"https://nelson.example.com/account/settings/security",
			"https://shop.example.com/checkout?step=2",
			"https://store.example.com/billing",
			"javascript:alert(1)",
			"file:///C:/Windows",
			"not a url",
		]) assert.notEqual(offLimitsReason(url), null, url);
	});
	it("allows class sites, Classroom, Drive, Docs and textbooks", () => {
		for (const url of [
			"https://canvas.instructure.com/courses/123/modules",
			"https://myschool.instructure.com/courses/9/files/55/download",
			"https://app.schoology.com/course/77/materials",
			"https://classroom.google.com/c/MTIz",
			"https://drive.google.com/drive/folders/abc",
			"https://docs.google.com/document/d/abc/edit",
			"https://www.nelson.com/student/chemistry-12/chapter-4",
			"https://www.google.com/search?q=chem+unit+4",
			"https://example.edu/security-guard-training-course",
		]) assert.equal(offLimitsReason(url), null, url);
	});
});

const link = (name: string, href: string, extra: Partial<ClickTarget> = {}): ClickTarget => ({ role: "link", name, tag: "a", href, ...extra });
const button = (name: string, extra: Partial<ClickTarget> = {}): ClickTarget => ({ role: "button", name, tag: "button", ...extra });

describe("click rules", () => {
	const allowed: Array<[string, ClickTarget]> = [
		["module link", link("Unit 4: Stoichiometry", "https://c.example/courses/1/modules/4")],
		["Start Here page", link("Start Here", "https://c.example/courses/1/pages/start-here")],
		["Add/Drop info page", link("Add/Drop deadlines", "https://c.example/courses/1/pages/add-drop")],
		["file download", link("Unit 4 Study Guide.pdf", "https://c.example/files/55/download?download_frd=1", { download: true })],
		["tab", { role: "tab", name: "Assignments" }],
		["menu item", { role: "menuitem", name: "Files" }],
		["next button", button("Next")],
		["previous page", button("Previous page")],
		["page number", button("2")],
		["expand control", button("Unit 4", { expandable: true })],
		["details summary", { role: "group", name: "Show answers", tag: "summary" }],
		["show more", button("Show more")],
		["typed button Next in a form", button("Next", { inForm: true, type: "button" })],
		["script tab", link("Assignments", "javascript:void(0)", { role: "tab" })],
	];
	for (const [label, target] of allowed) {
		it(`allows: ${label}`, () => assert.deepEqual(classifyClick(target), { allow: true }));
	}

	const refused: Array<[string, ClickTarget]> = [
		["submit button", button("Submit")],
		["submit assignment link", link("Submit Assignment", "https://c.example/courses/1/assignments/9")],
		["check answer", button("Check Answer")],
		["take the quiz link", link("Take the Quiz", "https://c.example/courses/1/quizzes/3/take")],
		["quiz attempt by address", link("Quiz 3", "https://c.example/courses/1/quizzes/3/take?user_id=1")],
		["start attempt button", button("Start attempt")],
		["begin assessment", button("Begin Assessment")],
		["resume quiz", link("Resume Quiz", "https://c.example/courses/1/quizzes/3")],
		["mark as done", button("Mark as done")],
		["turn in", button("Turn in")],
		["post reply", button("Post Reply")],
		["save", button("Save")],
		["upload", button("Upload")],
		["enroll", button("Enroll")],
		["buy", link("Buy access", "https://pub.example.com/store/buy")],
		["sign out", link("Sign out", "https://c.example/logout")],
		["text field", { role: "textbox", name: "Your answer", tag: "input" }],
		["checkbox", { role: "checkbox", name: "I agree" }],
		["radio answer", { role: "radio", name: "B) 2.0 mol" }],
		["select", { role: "combobox", name: "Choose", tag: "select" }],
		["submit-type Next", button("Next", { type: "submit" })],
		["untyped Next inside a form", button("Next", { inForm: true })],
		["plain unknown button", button("Go")],
		["script link", link("Do it", "javascript:doIt()")],
		["link to Gmail", link("Email teacher", "https://mail.google.com/mail/?view=cm")],
		["link to account security", link("Security", "https://myaccount.google.com/security")],
		["generic div button", { role: "generic", name: "Click me" }],
	];
	for (const [label, target] of refused) {
		it(`refuses: ${label}`, () => {
			const verdict = classifyClick(target);
			assert.equal(verdict.allow, false);
			if (!verdict.allow) assert.ok(verdict.reason.length > 0);
		});
	}
});

describe("Google sign-in (owner decision 2026-12-08)", () => {
	const chooser = "https://accounts.google.com/v3/signin/accountchooser?continue=x";
	it("allows only the account chooser and authorization steps, never identifier, challenge, token or settings", () => {
		for (const url of [
			"https://accounts.google.com/v3/signin/accountchooser?continue=https%3A%2F%2Faccounts.google.com%2Fo%2Foauth2%2Fv2%2Fauth%3Fclient_id%3Dx",
			"https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=https%3A%2F%2Fcanvas.example%2Fcallback",
			"https://accounts.google.com/o/oauth2/v2/auth/oauthchooseaccount?client_id=x",
			"https://accounts.google.com/o/oauth2/consent?client_id=x",
			"https://accounts.google.com/AccountChooser?continue=x",
			"https://accounts.google.com/gsi/button?client_id=x",
		]) {
			assert.equal(offLimitsReason(url), null, url);
			assert.equal(agentNavigationReason(url), null, url);
		}
		for (const url of [
			"https://accounts.google.com/v3/signin/identifier?continue=x",
			"https://accounts.google.com/v3/signin/challenge/pwd?continue=x",
			"https://accounts.google.com/signin/v2/challenge/pwd",
			"https://accounts.google.com/o/oauth2/revoke?token=x",
			"https://accounts.google.com/o/oauth2/token",
			"https://accounts.google.com/signin",
			"https://myaccount.google.com/security",
			"https://mail.google.com/",
		]) {
			assert.notEqual(offLimitsReason(url), null, url);
			assert.notEqual(agentNavigationReason(url), null, url);
		}
	});

	it("allows picking the signed-in account or Continue on that page only", () => {
		assert.deepEqual(classifyClick(link("Kevin Sun kevinsun@school.example", chooser), chooser), { allow: true });
		assert.deepEqual(classifyClick(button("Continue as Kevin"), chooser), { allow: true });
		assert.deepEqual(classifyClick(button("Continue", { type: "submit" }), chooser), { allow: true });
		assert.deepEqual(classifyClick(link("Sign in with Google", "https://accounts.google.com/o/oauth2/v2/auth?client_id=x")), { allow: true });
	});
	it("refuses account management, page chrome, and the same names off the sign-in page", () => {
		for (const target of [
			button("Use another account"),
			button("Add another account"),
			button("Remove an account"),
			button("Sign out"),
			link("Privacy", "https://policies.google.com/privacy"),
			link("Terms", "https://policies.google.com/terms"),
			button("Next"),
		]) {
			const verdict = classifyClick(target, chooser);
			assert.equal(verdict.allow, false, target.name);
			if (!verdict.allow) assert.match(verdict.reason, /isn't picking the signed-in account/);
		}
		assert.equal(classifyClick(button("Continue as Kevin")).allow, false, "not on a sign-in page");
	});

	it("lets a class site's Sign in with Google button start the flow", () => {
		assert.deepEqual(classifyClick(button("Sign in with Google")), { allow: true });
		assert.deepEqual(classifyClick(button("Sign in with your Google Account")), { allow: true });
		assert.deepEqual(classifyClick(button("Continue with Google")), { allow: true });
		assert.equal(classifyClick(button("Sign out")).allow, false);
	});
});

describe("every agent navigation (open, back, tab switch, redirect)", () => {
	it("refuses attempt-starting addresses as well as off-limits places", async () => {
		const { agentNavigationReason } = await import("../src/core/browse-safety.ts");
		for (const url of [
			"https://c.example/courses/1/quizzes/3/take",
			"https://c.example/courses/1/quizzes/3/take?user_id=1",
			"https://moodle.example/mod/quiz/attempt.php?id=4".replace("attempt.php", "attempt"),
			"https://c.example/courses/1/assignments/9/submissions/new",
			"https://x.example/quiz?action=start",
			"https://mail.google.com/mail/u/0/",
		]) assert.notEqual(agentNavigationReason(url), null, url);
		for (const url of [
			"https://c.example/courses/1/quizzes/3",
			"https://c.example/courses/1/modules",
			"https://docs.google.com/document/d/abc/edit",
		]) assert.equal(agentNavigationReason(url), null, url);
	});
});
