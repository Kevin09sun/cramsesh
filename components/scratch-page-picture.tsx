"use client";

import { useState } from "react";

import { scratchPageUrl } from "@/lib/scratch-page";
import { cn } from "@/lib/utils";

/** The scratch page the learner sent, on the answered problem. A long page
 *  starts cropped; a tap shows all of it. */
export function ScratchPagePicture({ path }: { path: string }) {
	const [whole, setWhole] = useState(false);
	const [missing, setMissing] = useState(false);
	const url = scratchPageUrl(path);
	return (
		<div data-testid="scratch-page-picture" className="my-3">
			<div className="mb-1.5 text-xs font-medium text-muted-foreground">Your scratch page</div>
			{url === null || missing ? (
				<p className="text-sm text-muted-foreground">The picture is no longer on this computer.</p>
			) : (
				<button
					type="button"
					aria-expanded={whole}
					aria-label={whole ? "Show less of your scratch page" : "Show all of your scratch page"}
					onClick={() => setWhole(!whole)}
					className={cn("block max-w-full overflow-hidden rounded-lg border border-border", !whole && "max-h-64")}
				>
					{/* eslint-disable-next-line @next/next/no-img-element -- a local file served by the app's own route */}
					<img src={url} alt="Your handwritten work" className="block h-auto max-w-full" onError={() => setMissing(true)} />
				</button>
			)}
		</div>
	);
}
