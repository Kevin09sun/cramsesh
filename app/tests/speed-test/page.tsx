import Link from "next/link";

import { SidebarToggle } from "@/components/sidebar";
import { SpeedTestView } from "@/components/speed-test/speed-test-view";
import { speedTestPrompt, speedTestRuns } from "@/src/server";

/**
 * /tests/speed-test — the speed test (owner, 2026-12-14): run the saved
 * prompt as a real test prep session and time it from prompt to plan; every
 * run is listed with its total and where the time went.
 */

export const dynamic = "force-dynamic";

export default function SpeedTestPage() {
	const prompt = speedTestPrompt();
	return (
		<div className="relative flex h-dvh flex-col">
			<header className="flex h-15 shrink-0 items-center gap-2 border-b border-border px-3">
				<SidebarToggle />
				<Link href="/tests" className="text-sm text-muted-foreground hover:text-foreground">
					Tests
				</Link>
				<span className="text-muted-foreground">/</span>
				<h1 className="font-title text-xl tracking-tight">Speed test</h1>
			</header>
			<main className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto w-full max-w-3xl px-6 py-8">
					<SpeedTestView prompt={{ text: prompt.text, version: prompt.version }} runs={speedTestRuns()} />
				</div>
			</main>
		</div>
	);
}
