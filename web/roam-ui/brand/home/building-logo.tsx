import { type CSSProperties, useEffect, useRef, useState } from "react";
import { duration, fit, paint } from "./intro-blocks.ts";
import { color, height, letters, pixels, width } from "./lockup.ts";
import styles from "./hero.module.css";
import { reducedMotion } from "./motion.ts";

export type BuildingLogoProps = {
	readonly built: boolean;
	readonly pace?: number;
	readonly onBuilt: () => void;
};

const shell = pixels.map(({ x, y, code }) =>
	<rect key={y * width + x} x={x} y={y} width="1" height="1" fill={color(code, false)} />);
const wordmark = letters.map(({ x, y, code }) =>
	<rect key={y * width + x} x={x} y={y} width="1" height="1" fill={color(code, false)}
		style={{ "--ribo-light": color(code, true) } as CSSProperties} />);

export function Lockup({ building = false }: { building?: boolean }) {
	return (
		<svg viewBox={`0 0 ${width} ${height}`} className={styles.logo} role="img" aria-label="Ribo"
			shapeRendering="crispEdges" data-home-building-logo={building ? "" : undefined}>
			<g data-symbol="">{shell}</g>
			<g data-wordmark="">{wordmark}</g>
		</svg>
	);
}

export function BuildingLogo({ built, pace = 1, onBuilt }: BuildingLogoProps) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const initialPace = useRef(pace);
	const done = useRef(onBuilt);
	done.current = onBuilt;
	const told = useRef(false);
	const [settled, setSettled] = useState(() => built || reducedMotion());

	useEffect(() => {
		if (settled) {
			if (!told.current) {
				told.current = true;
				done.current();
			}
			return;
		}
		const element = canvas.current;
		const ctx = element?.getContext("2d");
		if (!element || !ctx) {
			setSettled(true);
			return;
		}
		let start: number | undefined;
		let frame = 0;
		const tick = (now: number) => {
			start ??= now;
			const time = (now - start) / initialPace.current;
			if (time >= duration || reducedMotion()) return setSettled(true);
			fit(element);
			paint(ctx, time, { left: 0, top: 0, width: element.width });
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [settled]);

	return settled ? <Lockup building /> : (
		<canvas aria-label="Ribo" data-home-building-logo="" ref={canvas} role="img" className={styles.logo} />
	);
}
