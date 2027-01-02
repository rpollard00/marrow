import { ground } from "./cell.ts";
import { color, height, width } from "./lockup.ts";
import { frameAt } from "./mitosis.ts";

export { duration } from "./mitosis.ts";
export const landing = 650;

export function fit(canvas: HTMLCanvasElement) {
	const rect = canvas.getBoundingClientRect();
	const scale = window.devicePixelRatio || 1;
	const w = Math.max(1, Math.round(rect.width * scale));
	const h = Math.max(1, Math.round(rect.height * scale));
	if (canvas.width !== w) canvas.width = w;
	if (canvas.height !== h) canvas.height = h;
	return { rect, scale };
}

function lightTheme() {
	const scheme = document.documentElement.dataset.colorScheme;
	return scheme ? scheme === "light" : matchMedia("(prefers-color-scheme: light)").matches;
}

type Box = { left: number; top: number; width: number };

export function paint(ctx: CanvasRenderingContext2D, time: number, box: Box, home = false, isLight = lightTheme()) {
	const w = ctx.canvas.width, h = ctx.canvas.height;
	ctx.clearRect(0, 0, w, h);
	const t = home ? Math.max(0, Math.min(1, (time - landing) / 500)) : 1;
	const glide = t * t * (3 - 2 * t);
	if (home && glide < 1) {
		ctx.fillStyle = isLight ? "#fcfcfc" : ground;
		ctx.globalAlpha = 1 - glide;
		ctx.fillRect(0, 0, w, h);
		ctx.globalAlpha = 1;
	}
	const unit = (1 - glide) * Math.min(w / 42, h / 22, box.width / 36) + glide * box.width / width;
	const left = (1 - glide) * (w - width * unit) / 2 + glide * box.left;
	const top = (1 - glide) * (h - height * unit) / 2 + glide * box.top;
	const frame = frameAt(time);
	// Round shared edges once in device space to avoid seams at fractional DPR.
	for (let y = 0; y < height; y++) {
		const y0 = Math.round(top + y * unit);
		const y1 = Math.round(top + (y + 1) * unit);
		for (let x = 0; x < width; x++) {
			const index = frame[y * width + x]!;
			if (!index) continue;
			const x0 = Math.round(left + x * unit);
			const x1 = Math.round(left + (x + 1) * unit);
			ctx.fillStyle = color(String.fromCharCode(index), isLight);
			ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
		}
	}
}
