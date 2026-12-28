"use client";

import { useEffect, useRef, useSyncExternalStore, type PointerEvent } from "react";
import { ARROWS, KEYS, type Key } from "@/lib/calculator/keys";
import type { Calculator } from "@/lib/calculator/machine";
import { Screen } from "./screen";

/** The TI-84-style handset: screen on top, keys below. Keys act the moment
 *  they are touched, and fast two-thumb presses all count. */

const REPEATS = new Set(["up", "down", "left", "right", "del"]);

export function Ti84({ calc }: { calc: Calculator }) {
	useSyncExternalStore(calc.subscribe, () => calc.version, () => 0);
	const repeat = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const stop = () => { clearTimeout(repeat.current); calc.held = 0; };
	useEffect(() => () => clearTimeout(repeat.current), []);

	const down = (event: PointerEvent<HTMLButtonElement>, id: string) => {
		if (event.button !== 0) return;
		// Keeps keyboard focus on the calculator as a whole, not on one key.
		event.preventDefault();
		event.currentTarget.closest<HTMLElement>("[data-calculator]")?.focus({ preventScroll: true });
		const el = event.currentTarget;
		el.setPointerCapture(event.pointerId);
		el.classList.add("down");
		const plain = calc.shift === null;
		stop();
		calc.press(id);
		if (!REPEATS.has(id) || !plain) return;
		const again = () => { calc.held++; calc.press(id); repeat.current = setTimeout(again, 55); };
		repeat.current = setTimeout(again, 380);
	};
	const up = (event: PointerEvent<HTMLButtonElement>) => { event.currentTarget.classList.remove("down"); stop(); };

	const cap = (key: Key, className = "") => {
		const lit = (key.id === "2nd" && calc.shift === "second") || (key.id === "alpha" && calc.shift === "alpha");
		const said = [key.name ?? key.label, key.second && `second: ${key.second}`, key.alpha && `alpha: ${key.alpha === "␣" ? "space" : key.alpha}`].filter(Boolean).join(", ");
		return (
			<button
				key={key.id}
				type="button"
				data-key={key.id}
				aria-label={said}
				aria-pressed={key.look === "second" || key.look === "alpha" ? lit : undefined}
				className={`ti-key ${key.look}${"÷×−+".includes(key.id) ? " op" : ""}${lit ? " lit" : ""} ${className}`}
				onPointerDown={(e) => down(e, key.id)}
				onPointerUp={up}
				onPointerCancel={up}
				onContextMenu={(e) => e.preventDefault()}
				// Screen readers and switch controls click without a pointer.
				onClick={(e) => { if (e.detail === 0) calc.press(key.id); }}
			>
				{className ? null : <span className="legend" aria-hidden><span className="b">{key.second}</span><span className="g">{key.alpha}</span></span>}
				<span className="cap" aria-hidden>{key.label}</span>
			</button>
		);
	};
	const side = { up: "up", down: "down-key", left: "left", right: "right" } as Record<string, string>;
	return (
		<div className="ti" data-shift={calc.shift ?? undefined}><div className="ti-face">
			<div className="ti-top"><div className="ti-brand" aria-hidden>Cramsesh</div><Screen calc={calc} /></div>
			<div className="ti-keys">
				{KEYS.map((key, i) => <div key={key.id} style={{ display: "grid", minHeight: 0, gridRow: rowOf(i), gridColumn: colOf(i) }}>{cap(key)}</div>)}
				<div className="ti-arrows">{ARROWS.map((key) => cap(key, side[key.id]))}</div>
			</div>
		</div></div>
	);
}
/** Rows two and three hold three keys each; the arrows fill the rest. */
const rowOf = (i: number) => (i < 5 ? 1 : i < 8 ? 2 : i < 11 ? 3 : 4 + Math.floor((i - 11) / 5));
const colOf = (i: number) => (i < 5 ? i + 1 : i < 8 ? i - 4 : i < 11 ? i - 7 : ((i - 11) % 5) + 1);
