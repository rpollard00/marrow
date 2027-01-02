import { height, letters, pixels, width } from "./lockup.ts";

// Units are sprite pixels and seconds. Only the fixed-step solver mutates
// particles. Replays and backward seeks read the same cached palette indices.
const dt = 1 / 60;
const snap = 65;
const rupture = 69;
const settle = 111;
const last = 165;
export const duration = last * 1000 / 60;
const area = width * height;
const final = new Uint8Array(area);
for (const { x, y, code } of [...pixels, ...letters]) final[y * width + x] = code.charCodeAt(0);

function ramp(n: number, a: number, b: number) {
	const u = Math.max(0, Math.min(1, (n - a) / (b - a)));
	return u * u * (3 - 2 * u);
}

function body(x: number, y: number) {
	return { x, y, vx: 0, vy: 0 };
}
type Body = ReturnType<typeof body>;

function spring(p: Body, x: number, y: number, stiffness: number, drag: number) {
	p.vx += dt * (stiffness * (x - p.x) - drag * p.vx);
	p.vy += dt * (stiffness * (y - p.y) - drag * p.vy);
	p.x += p.vx * dt;
	p.y += p.vy * dt;
}

// Equal and opposite pair impulses. The inner pressure term resists
// compression, the outer well binds neighbours, and shear dissipates energy.
function interact(points: Body[], spacing: number, tension: number) {
	const range = 2.1 * spacing;
	for (let i = 0; i < points.length; i++) {
		const p = points[i]!;
		for (let j = i + 1; j < points.length; j++) {
			const q = points[j]!;
			const dx = q.x - p.x, dy = q.y - p.y;
			const d2 = dx * dx + dy * dy;
			if (!d2 || d2 >= range * range) continue;
			const d = Math.sqrt(d2);
			const falloff = dt * tension * (1 - d / range);
			const force = falloff * (d - spacing) * (d < spacing ? 640 : 62) / d;
			const ix = force * dx + 2 * falloff * (q.vx - p.vx);
			const iy = force * dy + 2 * falloff * (q.vy - p.vy);
			p.vx += ix;
			p.vy += iy;
			q.vx -= ix;
			q.vy -= iy;
		}
	}
}

// Compact metaball kernel. Only integer cell centres are ever sampled.
function deposit(field: Float32Array, p: Body, radius: number, mass = 1) {
	const r2 = radius * radius;
	for (let y = Math.max(0, Math.ceil(p.y - radius)); y <= Math.min(height - 1, p.y + radius); y++) {
		for (let x = Math.max(0, Math.ceil(p.x - radius)); x <= Math.min(width - 1, p.x + radius); x++) {
			const w = 1 - ((x - p.x) ** 2 + (y - p.y) ** 2) / r2;
			if (w > 0) field[y * width + x]! += mass * w * w;
		}
	}
}

function simulation() {
	let seed = 0x5249424f;
	function random() {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 4294967296;
	}

	// Equal-area spiral samples. Each half of the parent rounds out as its
	// pole pulls away. Rest coordinates also identify the organelles.
	const count = Math.ceil(letters.length / 2);
	const fluid = Array.from({ length: count * 2 }, (_, i) => {
		const side = i < count ? -1 : 1;
		const radius = Math.sqrt((i % count + 0.5) / count);
		const angle = i * 2.39996323;
		const u = radius * Math.cos(angle), v = radius * Math.sin(angle);
		const half = (side * Math.sqrt(1 - v * v) + u) / 2;
		return { ...body(31.5 + 8 * half, 9.5 + 8 * v), side, half, u, v, radius };
	});
	const neck = Array.from({ length: 9 }, (_, i) => ({ ...body(31.5, 9.5), t: (i - 4) / 4 }));
	const dye = letters.map(target => ({
		...body(0, 0), target, hit: -1,
		pull: 73 + 14 * target.letter + 12 * random(),
		spin: random() * 2 - 1,
	}));
	const density = new Float32Array(area);
	const nuclei = new Float32Array(area);
	const drops = new Float32Array(area);
	const heat = new Float32Array(area);
	const left = fluid.slice(0, count);
	const right = fluid.slice(count);

	function divide(n: number, frame: Uint8Array) {
		const pull = ramp(n, 9, 58);
		const separate = ramp(n, 17, 61);
		const pulse = 0.57 * Math.sin(Math.PI * ramp(n, 0, 24));
		const recoil = n >= snap;
		const centre = 31.5 - 8 * separate;
		const span = 12.4 * separate;
		const live = n < rupture ? fluid : left;
		density.fill(0);
		nuclei.fill(0);
		interact(live, 1.47 + 0.48 * pull, 1);
		for (const p of live) {
			const isLeft = p.side < 0;
			const pole = recoil ? (isLeft ? 9.5 : 36.5) : centre + p.side * span;
			const radius = isLeft ? 7.6 + 1.05 * ramp(n, snap, 86) : 7;
			const x = (8 + pulse) * p.half * (1 - pull) + radius * p.u * pull;
			const y = (8 + pulse + (radius - 8) * pull) * p.v;
			if (n === snap) {
				p.vx += p.side * 22 - 20 * p.u;
				p.vy += 19 * p.v;
			}
			spring(p, pole + x, 9.5 + y, recoil ? 285 : 430, recoil ? 10 : 26);
			deposit(density, p, 2.7 + pull * 0.32);
			// Two initially adjacent groups of nuclear particles track the poles.
			const offset = -p.side * 0.74 * (1 - ramp(n, 8, 32)) + (isLeft ? 0.34 * ramp(n, 45, 92) : 0);
			const distance = (p.u - offset) ** 2 + (p.v - 0.1) ** 2;
			if (distance < 0.22) deposit(nuclei, p, 2.7, 1 - ramp(distance, 0.02, 0.22));
		}

		// A thread of fluid under tension links the two receding inner
		// walls. At rupture the end beads recoil and three beads fly free.
		for (const p of neck) {
			if (!recoil) {
				const wave = 0.38 * Math.sin(n * 0.53 + p.t * 2);
				spring(p, centre + p.t * span * 0.52, 9 + wave, 650, 32);
				deposit(density, p, 4.3 - 3.12 * ramp(n, 37, 64) + 1.1 * p.t ** 2);
			} else if (n < 84) {
				const free = Math.abs(p.t) <= 0.25;
				if (n === snap) {
					p.vx = 55 * p.t;
					p.vy = free ? (p.t === 0 ? 47 : -36 + 38 * p.t) : 0;
				}
				const side = p.t < 0 ? -1 : 1;
				spring(p, 23 + side * 13, 9.5, free ? 170 * ramp(n, snap, 73) : 340, 17);
				if (free && n < 79) {
					deposit(drops, p, 1.22);
					deposit(heat, p, 1);
				} else if (n < rupture) deposit(density, p, 1.7);
			}
		}

		for (let i = 0; i < area; i++) {
			const d = density[i]!;
			if (d < 0.5) continue;
			const above = density[i - width] ?? 0, below = density[i + width] ?? 0;
			const edge = Math.min(above, below, density[i - 1]!, density[i + 1]!);
			const core = nuclei[i]!;
			const code = edge < 0.5 ? (above < 0.5 && i % width < centre ? "f" : "r")
				: core > 3.1 ? "w" : core > 2.2 ? "h" : core > 1 ? "f" : core > 0.44 ? "r"
				: core > 0.16 ? "d" : core > 0.04 ? "c"
				: edge < 1 ? "d" : edge < 1.6 ? "c" : edge < 2 ? "b" : "a";
			frame[i] = code.charCodeAt(0);
		}
		for (const p of live) {
			if (p.radius < 0.65 || p.radius > 0.72 || p.u > 0.25) continue;
			const i = Math.round(p.y) * width + Math.round(p.x);
			if (frame[i] === "a".charCodeAt(0)) frame[i] = "r".charCodeAt(0);
		}

		// Pin the relaxed surface to the original sprite a ring at a time,
		// beginning with the nucleus. No colour interpolation at the handoff.
		if (n >= 87) {
			for (let y = 0; y < height; y++) {
				for (let x = 0; x < 22; x++) {
					const i = y * width + x;
					if (Math.hypot(x - 12, y - 10) <= (n - 87) * 0.75) frame[i] = final[i]!;
				}
			}
		}
	}

	function stream(n: number, frame: Uint8Array) {
		if (n === rupture) {
			// Each right-hand sample releases two pigment particles. Sort by
			// longitude so the leading edge carries the furthest letters.
			right.sort((a, b) => a.x - b.x);
			const ordered = [...dye].sort((a, b) => a.target.x - b.target.x);
			for (const [i, p] of ordered.entries()) {
				const source = right[i >> 1]!;
				p.x = source.x;
				p.y = source.y;
				p.vx = source.vx + 43 + 3 * (p.x - 36) - 2 * (p.y - 9.5);
				p.vy = source.vy + 0.7 * (p.y - 9.5) + 19 * p.spin;
			}
		}
		if (n < 116) interact(dye, 1.05, 1 - ramp(n, 80, 116));
		for (const p of dye) {
			if (p.hit >= 0) continue;
			const pull = ramp(n, p.pull, p.pull + 10);
			const swirl = (1 - pull) * (p.target.letter % 2 ? 1 : -1);
			p.vx -= dt * 18 * swirl * (p.y - 9.5);
			p.vy += dt * (125 * swirl - 48 * (1 - pull) * (p.y - 9.5));
			const { x, y } = p.target;
			spring(p, x, y, 275 * pull, 4 + 22 * pull);
			if (pull === 1 && Math.hypot(p.x - x, p.y - y) < 0.46) {
				p.hit = n;
				p.x = x;
				p.y = y;
				p.vx = p.vy = 0;
			} else {
				deposit(drops, p, 1.18 + 1.12 * (1 - ramp(n, rupture, 81)) + 0.18 * (1 - pull));
				const speed = Math.hypot(p.vx, p.vy);
				if (speed > 40) deposit(heat, p, 0.95, speed / 65);
			}
		}
		for (const { target: { x, y, code }, hit } of dye) {
			if (hit < 0) continue;
			frame[y * width + x] = (n - hit < 2 ? "w" : n - hit < 6 ? "h" : code).charCodeAt(0);
		}
	}

	return (n: number) => {
		const frame = new Uint8Array(area);
		drops.fill(0);
		heat.fill(0);
		if (n < settle) divide(n, frame);
		else for (const { x, y } of pixels) frame[y * width + x] = final[y * width + x]!;
		if (n >= rupture) stream(n, frame);
		for (let i = 0; i < area; i++) {
			const d = drops[i]!;
			if (d <= 0.38 || frame[i]) continue;
			const code = heat[i]! > 1.4 ? "w" : heat[i]! > 0.6 ? "h"
				: d > 4.8 ? "d" : d > 2.8 ? "r" : d > 1.6 ? "f" : "r";
			frame[i] = code.charCodeAt(0);
		}
		return frame;
	};
}

const frames: Uint8Array[] = [];
let step: ReturnType<typeof simulation> | undefined;
export function frameAt(ms: number) {
	const index = Math.max(0, Math.round(ms / (dt * 1000)));
	if (index >= last) return final;
	step ??= simulation();
	while (frames.length <= index) frames.push(step(frames.length));
	return frames[index]!;
}
