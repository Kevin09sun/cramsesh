import { TopBar } from "@/components/top-bar";
import { StudyTimeView } from "@/components/study-time-view";
import { stores } from "@/src/server";

/**
 * /time — the Study time tracker (issue #16). One server read folds every
 * session's per-day log; `force-dynamic` keeps a navigation from serving a
 * stale calendar. The clock that writes those logs lives in the chat page
 * (components/study-clock.tsx).
 */

export const dynamic = "force-dynamic";

export default function StudyTimePage() {
	const days = stores.chatStore.studyTimeByDay();
	return (
		<div className="relative flex h-dvh flex-col">
			<TopBar>
				<h1 className="font-title text-xl tracking-tight">Study time</h1>
			</TopBar>
			<main className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto w-full max-w-3xl px-6 py-8">
					<StudyTimeView days={days} today={new Date()} />
				</div>
			</main>
		</div>
	);
}