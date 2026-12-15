"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { SessionStarter } from "@/components/start-session";
import { formatSpan, type PlanTimeline } from "@/src/core";

/** One run as the pages get it from the server. */
export interface SpeedTestRunItem {
	run: {
		id: string;
		createdAt: string;
		chatId: string;
		testId: string;
		prompt: { text: string; version: number };
		app?: { commit: string; subject?: string };
	};
	timeline: PlanTimeline | null;
	tutorModel?: string;
	tutorCost?: number | null;
}

/** While a run is going, re-read the page every few seconds. */
export function useRefreshWhile(active: boolean): void {
	const router = useRouter();
	useEffect(() => {
		if (!active) return;
		const timer = setInterval(() => router.refresh(), 3000);
		return () => clearInterval(timer);
	}, [active, router]);
}

export function StatusBadge({ timeline }: { timeline: PlanTimeline | null }) {
	const status = timeline?.status;
	const label = !timeline ? "Removed" : status === "done" ? "Plan ready" : status === "failed" ? "Stopped" : "Running";
	const tone =
		status === "done"
			? "text-green-700 dark:text-green-400"
			: status === "failed" || !timeline
				? "text-destructive"
				: "text-amber-700 dark:text-amber-400";
	return <span className={`text-xs font-medium ${tone}`}>{label}</span>;
}

/** Prompt → plan, or the time so far while it runs. */
export function totalOf(timeline: PlanTimeline, now: number): number {
	return (timeline.endedAt ?? now) - timeline.startedAt;
}

function shortCommit(app: SpeedTestRunItem["run"]["app"]): string | null {
	return app ? app.commit.slice(0, 7) : null;
}

function speedTestTitle(now: Date): string {
	return `Speed test ${now.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
}

/**
 * The /tests/speed-test body: the saved prompt, the Run button and every
 * run. Running creates a test prep session the ordinary way, registers it as
 * a speed test (its files go to local app data, it stays off the Tests list
 * and sidebar), then opens it with the prompt sent, so the run is watched
 * like any session.
 */
export function SpeedTestView({
	prompt,
	runs,
}: {
	prompt: { text: string; version: number };
	runs: SpeedTestRunItem[];
}) {
	const router = useRouter();
	const [text, setText] = useState(prompt.text);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const running = runs.some((item) => item.timeline?.status === "running");
	useRefreshWhile(running);
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!running) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [running]);

	const edited = text.trim() !== prompt.text;

	async function savePrompt(): Promise<boolean> {
		const response = await fetch("/api/speed-tests/prompt", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text }),
		});
		if (!response.ok) {
			const body = (await response.json().catch(() => null)) as { error?: string } | null;
			setError(body?.error ?? "The prompt could not be saved.");
			return false;
		}
		return true;
	}

	async function run(): Promise<void> {
		setBusy(true);
		setError(null);
		try {
			if (edited && !(await savePrompt())) return;
			const promptText = text.trim();
			const target = await new SessionStarter().start(
				{ title: promptText, kind: "testprep", testTitle: speedTestTitle(new Date()) },
				fetch,
			);
			const chatId = target.slice("/chat/".length);
			const response = await fetch("/api/speed-tests", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId }),
			});
			if (!response.ok) {
				// The server removes the session it refused, so nothing stray stays.
				const body = (await response.json().catch(() => null)) as { error?: string } | null;
				setError(body?.error ?? "The speed test could not start.");
				return;
			}
			router.push(target);
		} catch {
			setError("The speed test could not start.");
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="space-y-8">
			<section className="space-y-3">
				<p className="text-sm text-muted-foreground">
					Runs this prompt as a new test prep session and times it from the prompt to a finished plan. You
					watch it like any session. Runs don&apos;t appear in your Tests list or sidebar, and their files go
					to a separate folder.
				</p>
				<label className="block text-sm font-medium" htmlFor="speed-test-prompt">
					Prompt <span className="font-normal text-muted-foreground">(version {edited ? prompt.version + 1 : prompt.version})</span>
				</label>
				<textarea
					id="speed-test-prompt"
					data-testid="speed-test-prompt"
					value={text}
					onChange={(event) => setText(event.target.value)}
					rows={3}
					className="w-full resize-y rounded-md border bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
				/>
				{edited && (
					<p className="text-xs text-muted-foreground">
						Changing the prompt starts a new version; runs are only compared within the same version.
					</p>
				)}
				<div className="flex flex-wrap items-center gap-3">
					<Button
						type="button"
						data-testid="speed-test-run"
						disabled={busy || running || text.trim() === ""}
						onClick={() => void run()}
					>
						{busy ? "Starting…" : "Run speed test"}
					</Button>
					{running && <span className="text-sm text-muted-foreground">A run is going. Wait for it to finish.</span>}
				</div>
				{error && (
					<p role="alert" className="text-sm text-destructive">
						{error}
					</p>
				)}
			</section>

			<section className="space-y-3">
				<h2 className="text-sm font-medium">Runs</h2>
				{runs.length === 0 ? (
					<p className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">No runs yet.</p>
				) : (
					<ul className="space-y-2">
						{runs.map((item) => (
							<RunRow key={item.run.id} item={item} now={now} />
						))}
					</ul>
				)}
			</section>
		</div>
	);
}

function RunRow({ item, now }: { item: SpeedTestRunItem; now: number }) {
	const { run, timeline } = item;
	const browse = timeline?.browses.filter((entry) => entry.status !== "failed").at(-1);
	const commit = shortCommit(run.app);
	return (
		<li>
			<Link
				href={`/tests/speed-test/${run.id}`}
				data-testid={`speed-test-row-${run.id}`}
				className="block rounded-lg border bg-card p-4 transition-colors hover:bg-accent"
			>
				<div className="flex items-start justify-between gap-3">
					<div className="min-w-0 space-y-1">
						<div className="flex flex-wrap items-baseline gap-x-2">
							<span className="text-sm font-medium">
								{new Date(run.createdAt).toLocaleString(undefined, {
									month: "short",
									day: "numeric",
									hour: "numeric",
									minute: "2-digit",
								})}
							</span>
							<StatusBadge timeline={timeline} />
						</div>
						<div className="text-xs text-muted-foreground">
							Prompt v{run.prompt.version}
							{commit && (
								<>
									{" · "}
									<span title={run.app?.subject}>app {commit}</span>
								</>
							)}
						</div>
						{timeline && (
							<div className="text-xs text-muted-foreground tabular-nums">
								Browser agent {browse ? formatSpan(browse.endedAt - browse.startedAt) : "—"}
								{" · "}
								Plan building {timeline.sweep ? formatSpan(timeline.sweep.endedAt - timeline.sweep.startedAt) : "—"}
							</div>
						)}
					</div>
					{timeline && (
						<span className="shrink-0 text-lg font-semibold tabular-nums" title="Prompt to plan">
							{formatSpan(totalOf(timeline, now))}
						</span>
					)}
				</div>
			</Link>
		</li>
	);
}
