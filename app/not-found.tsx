import Link from "next/link";

import { TopBar } from "@/components/top-bar";
import { buttonVariants } from "@/components/ui/button";

/** A link to something that is gone (a deleted test, course or session). */
export default function NotFound() {
	return (
		<div className="relative flex h-dvh flex-col">
			<TopBar />
			<main className="mx-auto w-full max-w-3xl px-6 py-8">
				<h1 className="font-title text-2xl tracking-tight">This page isn&apos;t here</h1>
				<p className="mt-2 text-sm text-muted-foreground">It may have been deleted.</p>
				<Link href="/" className={buttonVariants({ variant: "outline", size: "sm", className: "mt-4" })}>
					Go to Home
				</Link>
			</main>
		</div>
	);
}
