import { type RefObject, useEffect, useRef } from "react";
import { duration, fit, landing, paint } from "./intro-blocks.ts";
import styles from "./intro.module.css";
import { reducedMotion } from "./motion.ts";

export function RoamIntro({ view, onDone }: {
	readonly view: RefObject<HTMLElement | null>;
	readonly onDone: (skipped: boolean) => void;
}) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const done = useRef(onDone);
	done.current = onDone;
	const ended = useRef(false);

	useEffect(() => {
		const root = view.current;
		const element = canvas.current;
		const ctx = element?.getContext("2d");
		let frame = 0;
		const end = (skipped: boolean) => {
			if (ended.current) return;
			ended.current = true;
			cancelAnimationFrame(frame);
			if (root) {
				root.dataset.introSymbol = "";
				root.dataset.introLetters = "4";
			}
			done.current(skipped);
		};
		if (!root || !element || !ctx || reducedMotion()) {
			end(false);
			return;
		}

		let start: number | undefined;
		let held = 0;
		const tick = (now: number) => {
			if (reducedMotion()) return end(false);
			start ??= now;
			const elapsed = now - start;
			const { rect, scale } = fit(element);
			const target = root.querySelector("[data-home-hero] svg")?.getBoundingClientRect();
			// Hold the spindle for a slow first run, never trapping a guest.
			if (!target && elapsed > landing) {
				held = elapsed - landing;
				if (held >= 4000) return end(false);
			}
			const time = elapsed - held;
			if (time >= duration) return end(false);
			paint(ctx, time, target ? {
				left: (target.left - rect.left) * scale,
				top: (target.top - rect.top) * scale,
				width: target.width * scale,
			} : { left: 0, top: 0, width: element.width }, true);
			frame = requestAnimationFrame(tick);
		};
		const skip = (event: Event) => {
			event.preventDefault();
			end(true);
		};
		const key = (event: KeyboardEvent) => {
			if (event.key !== "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) skip(event);
		};
		frame = requestAnimationFrame(tick);
		addEventListener("keydown", key);
		element.addEventListener("pointerdown", skip);
		return () => {
			cancelAnimationFrame(frame);
			removeEventListener("keydown", key);
			element.removeEventListener("pointerdown", skip);
			delete root.dataset.introSymbol;
			delete root.dataset.introLetters;
		};
	}, [view]);

	return <canvas aria-label="Ribo" style={{ imageRendering: "pixelated" }} className={styles.canvas} data-home-intro="" ref={canvas} role="img" />;
}
