"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { StatusBadge, totalOf, useRefreshWhile, type SpeedTestRunItem } from "@/components/speed-test/speed-test-view";
import { formatSpan, type TimelineJob } from "@/src/core";

function money(cost: number | null): string {
	return cost === null ? "—" : `$${cost.toFixed(cost < 0.1 ? 3 : 2)}`;
}

function JobLine({ label, job }: { label: string; job: TimelineJob }) {
	return (
		<li className="flex flex-wrap justify-between gap-x-4 gap-y-0.5">
			<span>
				{label}
				{job.model && <span className="text-muted-foreground"> · {job.model}</span>}
				{job.thinking && <span className="text-muted-foreground"> · thinking {job.thinking}</span>}
			</span>
			<span className="tabular-nums text-muted-foreground">
				{job.steps !== undefined && `${job.steps} steps · `}
				{job.tokens && `${Math.round((job.tokens.input + job.tokens.cacheRead) / 1000)}k in, ${Math.round(job.tokens.output / 1000)}k out · `}
				{money(job.cost)}
			</span>
		</li>
	);
}

/**
 * One speed-test run: its timeline from prompt to plan, the models and cost
 * of each job, every browser action with its time, and any errors. The page
 * re-reads itself while the run is going. Delete removes the run with its
 * session, test and downloaded files.
 */
export function SpeedTestRunView({ item }: { item: SpeedTestRunItem }) {
	const router = useRouter();
	const { run, timeline } = item;
	const running = timeline?.status === "running";
	useRefreshWhile(running);
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!running) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [running]);
	const [confirming, setConfirming] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function remove(): Promise<void> {
		setDeleting(true);
		setError(null);
		const response = await fetch(`/api/speed-tests/${run.id}`, { method: "DELETE" });
		if (response.ok) {
			router.push("/tests/speed-test");
			router.refresh();
			return;
		}
		const body = (await response.json().catch(() => null)) as { error?: string } | null;
		setError(body?.error ?? "The run could not be deleted.");
		setDeleting(false);
	}

	const actions = timeline?.browses.flatMap((browse, index) =>
		browse.log.map((entry, step) => ({ ...entry, key: `${index}-${step}`, at: browse.startedAt + entry.at * 1000 })),
	) ?? [];

	return (
		<div className="space-y-8">
			<section className="space-y-2">
				<div className="flex flex-wrap items-baseline justify-between gap-3">
					<div className="flex items-baseline gap-3">
						<span className="text-3xl font-semibold tabular-nums" title="Prompt to plan">
							{timeline ? formatSpan(totalOf(timeline, now)) : "—"}
						</span>
						<StatusBadge timeline={timeline} />
					</div>
					<div className="flex flex-wrap items-center gap-2">
						{timeline && (
							<Link href={`/chat/${run.chatId}`} className={buttonVariants({ variant: "outline", size: "sm" })}>
								{running ? "Watch the session" : "Open the session"}
							</Link>
						)}
						{!confirming ? (
							<Button type="button" variant="ghost" size="sm" disabled={running} onClick={() => setConfirming(true)}>
								Delete
							</Button>
						) : (
							<div role="group" aria-label="Confirm delete" className="flex items-center gap-2">
								<span className="text-sm">Delete this run, its session and files?</span>
								<Button type="button" variant="destructive" size="sm" disabled={deleting} onClick={() => void remove()}>
									{deleting ? "Deleting…" : "Delete"}
								</Button>
								<Button type="button" variant="ghost" size="sm" disabled={deleting} onClick={() => setConfirming(false)}>
									Cancel
								</Button>
							</div>
						)}
					</div>
				</div>
				{error && (
					<p role="alert" className="text-sm text-destructive">
						{error}
					</p>
				)}
				<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
					<dt className="text-muted-foreground">Prompt v{run.prompt.version}</dt>
					<dd className="break-words">{run.prompt.text}</dd>
					<dt className="text-muted-foreground">App version</dt>
					<dd>{run.app ? `${run.app.commit.slice(0, 7)}${run.app.subject ? ` · ${run.app.subject}` : ""}` : "unknown"}</dd>
				</dl>
			</section>

			{!timeline ? (
				<p className="text-sm text-muted-foreground">This run&apos;s session or test was removed.</p>
			) : (
				<>
					{timeline.errors.length > 0 && (
						<section className="space-y-1">
							<h2 className="text-sm font-medium text-destructive">Errors</h2>
							<ul className="space-y-1 text-sm">
								{timeline.errors.map((message) => (
									<li key={message} className="break-words">
										{message}
									</li>
								))}
							</ul>
						</section>
					)}

					<section className="space-y-2">
						<h2 className="text-sm font-medium">Timeline</h2>
						<ol data-testid="speed-test-timeline" className="space-y-1.5 font-mono text-xs">
							{timeline.rows.map((row) => (
								<li key={`${row.at}-${row.text}`}>
									<div className="flex gap-3">
										<span className="w-14 shrink-0 text-right tabular-nums text-muted-foreground">
											{formatSpan(row.at - timeline.startedAt)}
										</span>
										<span className="break-words">{row.text}</span>
									</div>
									{row.details.map((detail) => (
										<div key={detail} className="ml-[4.25rem] whitespace-pre-wrap text-muted-foreground">
											{detail}
										</div>
									))}
								</li>
							))}
							{running && (
								<li className="flex gap-3 text-muted-foreground">
									<span className="w-14 shrink-0 text-right tabular-nums">{formatSpan(now - timeline.startedAt)}</span>
									<span>…</span>
								</li>
							)}
						</ol>
					</section>

					<section className="space-y-2">
						<h2 className="text-sm font-medium">Models and cost</h2>
						<ul className="space-y-1 text-sm">
							<li className="flex flex-wrap justify-between gap-x-4 gap-y-0.5">
								<span>
									Tutor
									{item.tutorModel && <span className="text-muted-foreground"> · {item.tutorModel}</span>}
								</span>
								<span className="tabular-nums text-muted-foreground">{money(item.tutorCost ?? null)}</span>
							</li>
							{timeline.browses.map((browse, index) => (
								<JobLine
									key={browse.id}
									label={timeline.browses.length > 1 ? `Browser agent (try ${index + 1})` : "Browser agent"}
									job={browse}
								/>
							))}
							{timeline.sweep && <JobLine label="Plan building" job={timeline.sweep} />}
						</ul>
						<p className="text-xs text-muted-foreground">
							The readers that run alongside the browser agent are counted in its cost. — means it can&apos;t be
							priced, e.g. a subscription model.
						</p>
					</section>

					{actions.length > 0 && (
						<section className="space-y-2">
							<h2 className="text-sm font-medium">Browser agent actions ({actions.length})</h2>
							<div className="overflow-x-auto rounded-lg border">
								<table className="w-full text-left text-xs">
									<thead className="bg-muted/50 text-muted-foreground">
										<tr>
											<th className="px-2 py-1.5 font-medium">At</th>
											<th className="px-2 py-1.5 font-medium">Took</th>
											<th className="px-2 py-1.5 font-medium">Action</th>
											<th className="px-2 py-1.5 font-medium">What happened</th>
										</tr>
									</thead>
									<tbody>
										{actions.map((action) => (
											<tr key={action.key} className="border-t align-top">
												<td className="px-2 py-1.5 tabular-nums text-muted-foreground">{formatSpan(action.at - timeline.startedAt)}</td>
												<td className="px-2 py-1.5 tabular-nums text-muted-foreground">{action.seconds.toFixed(1)}s</td>
												<td className="px-2 py-1.5">
													<div className="font-medium">{action.tool}</div>
													<div className="max-w-56 break-words text-muted-foreground">{action.input}</div>
												</td>
												<td className="max-w-md px-2 py-1.5 break-words whitespace-pre-wrap">{action.outcome}</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>
						</section>
					)}
				</>
			)}
		</div>
	);
}
