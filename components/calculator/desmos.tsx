"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

/** Desmos's own calculator, in the version College Board tests use. It is
 *  their page, so it needs the internet and keeps its own work. */

const PAGES = { graphing: "https://www.desmos.com/testing/collegeboard/graphing", scientific: "https://www.desmos.com/testing/collegeboard/scientific" };

export function Desmos({ kind }: { kind: keyof typeof PAGES }) {
	const [state, setState] = useState<"checking" | "ready" | "failed">("checking");
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let live = true;
		// A frame can't tell that its page never came, so ask first.
		fetch(PAGES[kind], { mode: "no-cors", referrerPolicy: "no-referrer", credentials: "omit", signal: AbortSignal.timeout(12_000) })
			.then(() => { if (live) setState("ready"); }, () => { if (live) setState("failed"); });
		return () => { live = false; };
	}, [kind, attempt]);
	return (
		<div className="relative size-full bg-white text-neutral-700">
			<div className="absolute inset-0 grid place-content-center justify-items-center gap-3 px-6 text-center text-sm">
				{state === "failed" ? (
					<>
						<p>Desmos couldn’t load. It needs an internet connection.<br />The TI-84 works without one.</p>
						<Button type="button" size="sm" onClick={() => { setState("checking"); setAttempt((n) => n + 1); }}>Try again</Button>
					</>
				) : <p>Loading Desmos…</p>}
			</div>
			{state === "ready" && <iframe title={kind === "graphing" ? "Desmos graphing calculator" : "Desmos scientific calculator"} src={PAGES[kind]} referrerPolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms" className="absolute inset-0 size-full border-0" />}
		</div>
	);
}
