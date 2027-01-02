// Offline asset export. Sampling the centre of each output pixel keeps the
// palette exact even when the output size isn't a multiple of the grid.
import { deflateSync } from "node:zlib";
import { cell, colorAt, ground, palette } from "./home/cell.ts";

const assets = import.meta.dir + "/../../../assets/";
const size = cell.length;
if (size !== 20 || cell.some(row => row.length !== size || [...row].some(c => c !== "." && !colorAt(c)))) {
	throw new Error("Expected a 20×20 Ribo sprite");
}

function sprite(x: number, y: number) {
	return colorAt(cell[y]?.[x] ?? ".");
}

function tile(x: number, y: number) {
	const inset = [5, 3, 2, 1, 1];
	const edge = (x: number, y: number) => Math.min(x, 23 - x) < (inset[Math.min(y, 23 - y)] ?? 0);
	if (edge(x, y)) return;
	if (x === 0 || y === 0 || x === 23 || y === 23 ||
		edge(x - 1, y) || edge(x + 1, y) || edge(x, y - 1) || edge(x, y + 1)) return palette.b;
	return sprite(x - 2, y - 2) ?? ground;
}

type Pixel = (x: number, y: number) => string | undefined;

function svg(grid: number, pixel: Pixel) {
	const groups = new Map<string, string[]>();
	for (let y = 0; y < grid; y++) {
		for (let x = 0; x < grid; x++) {
			const fill = pixel(x, y);
			if (!fill) continue;
			if (!groups.has(fill)) groups.set(fill, []);
			groups.get(fill)!.push(`    <rect x="${x}" y="${y}" width="1" height="1"/>`);
		}
	}
	return [
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${grid} ${grid}" shape-rendering="crispEdges">`,
		"  <title>Ribo</title>",
		...[...groups].map(([fill, pixels]) => `  <g fill="${fill}">\n${pixels.join("\n")}\n  </g>`),
		"</svg>\n",
	].join("\n");
}

function u32(n: number) {
	const bytes = Buffer.alloc(4);
	bytes.writeUInt32BE(n);
	return bytes;
}

function chunk(type: string, data = Buffer.alloc(0)) {
	const body = Buffer.concat([Buffer.from(type), data]);
	return Buffer.concat([u32(data.length), body, u32(Bun.hash.crc32(body))]);
}

function png(width: number, grid: number, pixel: Pixel) {
	const sample = (n: number) => Math.floor((n + 0.5) * grid / width);
	const stride = width * 4 + 1;
	const rows = Buffer.alloc(width * stride);
	for (let y = 0; y < width; y++) {
		for (let x = 0; x < width; x++) {
			const fill = pixel(sample(x), sample(y));
			if (fill) rows.writeUInt32BE(Number.parseInt(fill.slice(1) + "ff", 16), y * stride + x * 4 + 1);
		}
	}
	const header = Buffer.concat([u32(width), u32(width), Buffer.from([8, 6, 0, 0, 0])]);
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
		chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND"),
	]);
}

await Bun.write(assets + "ribo-favicon.svg", svg(size, sprite));
await Bun.write(assets + "ribo.svg", svg(24, tile));
await Bun.write(assets + "icons/ribo-256.png", png(256, 24, tile));
// The 512px icon also serves as the maskable icon. Keep the cell inside its safe circle.
for (const [name, width] of [["apple-touch-icon", 180], ["icon-192", 192], ["icon-512", 512]] as const) {
	await Bun.write(assets + "icons/" + name + ".png", png(width, 26, (x, y) => sprite(x - 3, y - 3) ?? ground));
}
