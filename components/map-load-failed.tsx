import { Button } from "@/components/ui/button";

/** In place of the map when it could not be fetched: saying "start a session"
 *  there would tell a learner their work is gone. */
export function MapLoadFailed({ onRetry }: { onRetry: () => void }) {
	return (
		<div role="alert" data-testid="map-load-failed" className="flex h-full w-full flex-col items-center justify-center gap-3 px-8 pb-40 text-center">
			<p className="text-sm text-muted-foreground">Your map couldn’t be loaded.</p>
			<Button type="button" size="sm" variant="outline" onClick={onRetry}>Try again</Button>
		</div>
	);
}
