"use client";
import { useRouter } from "next/navigation";
import { useServerEvent } from "@/components/server-events";

/** Records arrived from another computer: pages rendered by the server and the
 *  knowledge map have no event of their own, so they are fetched again here. */
export function SyncRefresh() {
	const router = useRouter();
	useServerEvent("synced", () => {
		router.refresh();
		window.dispatchEvent(new CustomEvent("lh:graph-revision"));
	});
	return null;
}
