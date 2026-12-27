/** Sync between the learner's computers, as Settings shows it
 *  (src/server/sync.ts → GET /api/sync). */
export type SyncStatus =
	/** This build has no Google client: nothing to offer. */
	| { state: "unavailable" }
	| { state: "signed-out"; error?: "cancelled" | "failed" | "no-access" | "expired" }
	| { state: "signing-in"; url: string }
	| {
			state: "on";
			email: string | null;
			syncing: boolean;
			/** ISO time of the last complete pass. */
			lastSyncedAt: string | null;
			problem?: "offline" | "full" | "busy" | "failed" | "update-app";
	  };

export type SyncAction = "sign-in" | "cancel" | "sign-out" | "sync";
