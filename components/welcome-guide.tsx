"use client";
/**
 * The welcome guide (owner, 2026-12-17): what each mode is for, with one
 * thing to try. It is the last page of first-run setup (SetupDialog), and
 * the "?" beside the sidebar's logo opens it again. Picking a mode hands it
 * to the host: the home composer switches to it; elsewhere a new session in
 * that mode opens.
 */
import { CircleHelpIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useBackdropDismiss } from "@/components/backdrop-dismiss";
import { HOME_MODES, HOME_MODE_LABELS, type HomeMode, newSessionHref } from "@/components/home-modes";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";

export const WELCOME_TITLE = "Welcome to Cramsesh";

const MODE_GUIDE: Record<HomeMode, { what: string; tryThis: string }> = {
	teach: {
		what: "New topic? The tutor checks what you already know, then teaches one step at a time.",
		tryThis: "Try: “How do derivatives work?”",
	},
	practice: {
		what: "Describe a topic, or paste your own problem. You explain your reasoning; the tutor responds to that, not just the answer.",
		tryThis: "Try: “Practice projectile motion”",
	},
	testprep: {
		what: "Cramsesh reads every page of your folder and plans what the test can ask, for you to review.",
		tryThis: "Try: name it “Unit 3 test”, then attach your Unit 3 folder with the paperclip.",
	},
	ap: {
		what: "Name an AP course. Cramsesh finds College Board’s official course description, then practises real released free-response questions, graded against the official scoring.",
		tryThis: "Try: “AP Calculus BC”",
	},
};

/** The page body, shared by setup's last page and the "?" window. */
export function WelcomeGuide({ onPick }: { onPick: (mode: HomeMode) => void }) {
	return (
		<div className="flex flex-col gap-4 overflow-y-auto px-6 py-5" data-testid="welcome-guide">
			<p className="text-sm text-muted-foreground">Pick a mode to start.</p>
			<ul className="-mx-3 flex flex-col gap-1">
				{HOME_MODES.map((mode) => (
					<li key={mode}>
						<button
							type="button"
							data-testid={`welcome-mode-${mode}`}
							onClick={() => onPick(mode)}
							className="w-full rounded-md px-3 py-2 text-left transition-colors hover:bg-accent"
						>
							<span className="block font-ui text-sm font-medium text-foreground">{HOME_MODE_LABELS[mode]}</span>
							<span className="mt-0.5 block text-sm text-muted-foreground">{MODE_GUIDE[mode].what}</span>
							<span className="mt-1 block text-xs text-muted-foreground/80">{MODE_GUIDE[mode].tryThis}</span>
						</button>
					</li>
				))}
			</ul>
			<p className="text-sm text-muted-foreground">
				Class files on Canvas, Schoology or Google Classroom? Sign in once in{" "}
				<span className="font-medium text-foreground">Browser</span> (sidebar) and the tutor can fetch them. Needs Google Chrome.
			</p>
			<p className="text-xs text-muted-foreground">As you study, your knowledge map grows on the home screen.</p>
		</div>
	);
}

/** The guide on its own, as the "?" button opens it. */
export function WelcomeDialog({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (mode: HomeMode) => void }) {
	return open ? <OpenWelcomeDialog onClose={onClose} onPick={onPick} /> : null;
}

function OpenWelcomeDialog({ onClose, onPick }: { onClose: () => void; onPick: (mode: HomeMode) => void }) {
	const backdropDismiss = useBackdropDismiss(onClose);
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			// One Esc, one action: the window chain must not also fire.
			e.preventDefault();
			e.stopPropagation();
			onClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);
	return createPortal(
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-background/80"
			data-testid="welcome-backdrop"
			{...backdropDismiss}
		>
			<div
				role="dialog"
				aria-modal="true"
				aria-label={WELCOME_TITLE}
				data-testid="welcome-dialog"
				className="settings-dialog-pop flex max-h-[85vh] w-[640px] max-w-[90vw] flex-col overflow-hidden rounded-md border border-border bg-card shadow-sm"
				onClick={(e) => e.stopPropagation()}
			>
				<WelcomeHeader onClose={onClose} />
				<WelcomeGuide onPick={onPick} />
			</div>
		</div>,
		document.body,
	);
}

/** The header both windows show on this page: the title and a close cross. */
export function WelcomeHeader({ onClose }: { onClose: () => void }) {
	return (
		<header className="flex h-15 shrink-0 items-center gap-3 border-b border-border px-5">
			<h2 className="font-title text-2xl tracking-tight">{WELCOME_TITLE}</h2>
			<Hint label="Close" binding="escape" side="left">
				<button
					type="button"
					aria-label="Close welcome"
					data-testid="welcome-close"
					onClick={onClose}
					className="ml-auto text-muted-foreground transition-colors hover:text-foreground"
				>
					✕
				</button>
			</Hint>
		</header>
	);
}

/** The sidebar's "?" beside the logo: opens the guide anywhere; picking a
 *  mode opens a new session in it. */
export function WelcomeButton() {
	const router = useRouter();
	const [open, setOpen] = useState(false);
	return (
		<>
			<Hint label="Welcome guide" side="bottom">
				<Button
					variant="ghost"
					size="icon"
					aria-label="Open the welcome guide"
					data-testid="welcome-open"
					onClick={() => setOpen(true)}
					className="lh-no-drag"
				>
					<CircleHelpIcon className="size-4" />
				</Button>
			</Hint>
			<WelcomeDialog
				open={open}
				onClose={() => setOpen(false)}
				onPick={(mode) => {
					setOpen(false);
					router.push(newSessionHref(mode));
				}}
			/>
		</>
	);
}
