"use client";
import { useSyncExternalStore } from "react";
import { loopbackHost } from "@/lib/loopback-host";

/** This page is open on another device (the owner's phone over Tailscale,
 *  src/server/phone-access.ts), not on the computer running Cramsesh: the
 *  computer's file dialogs and sign-in windows would open there, not here. */
export function onOtherDevice(host: string | undefined = globalThis.location?.host): boolean {
	return host !== undefined && !loopbackHost(host);
}

const noSubscribe = () => () => {};
/** The device is fixed for the page's life. The server render assumes the
 *  computer, so hydration only changes the other-device branch. */
export function useOnOtherDevice(): boolean {
	return useSyncExternalStore(noSubscribe, () => onOtherDevice(), () => false);
}
