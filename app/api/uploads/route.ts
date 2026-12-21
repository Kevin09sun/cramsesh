import { uploadResponse } from "@/src/server";

/** Saves one file uploaded from a phone and returns its local path. */
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
	return uploadResponse(request);
}