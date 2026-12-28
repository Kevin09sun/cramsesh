import Link from "next/link";
import { notFound } from "next/navigation";

import { TopBar } from "@/components/top-bar";
import { SpeedTestRunView } from "@/components/speed-test/speed-test-run-view";
import { speedTestRun } from "@/src/server";

/** /tests/speed-test/[id] — one speed-test run: timeline, actions, errors, cost. */

export const dynamic = "force-dynamic";

export default async function SpeedTestRunPage({ params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const item = speedTestRun(id);
	if (!item) notFound();
	return (
		<div className="relative flex h-dvh flex-col">
			<TopBar>
				<Link href="/tests/speed-test" className="text-sm text-muted-foreground hover:text-foreground">
					Speed test
				</Link>
				<span className="text-muted-foreground">/</span>
				<h1 className="font-title text-xl tracking-tight">
					{new Date(item.run.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
				</h1>
			</TopBar>
			<main className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto w-full max-w-3xl px-6 py-8">
					<SpeedTestRunView item={item} />
				</div>
			</main>
		</div>
	);
}
