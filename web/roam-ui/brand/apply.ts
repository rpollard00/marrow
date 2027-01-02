// Run inside the temporary archive, before Chord hashes any web assets.
import { readFileSync, writeFileSync } from "node:fs";
import { cell, colorAt, palette } from "./home/cell.ts";

const app = "apps/roam/";
function patch(file: string, edit: (source: string) => string) {
	const source = readFileSync(app + file, "utf8");
	const result = edit(source);
	if (result !== source) writeFileSync(app + file, result);
}

function buildPiMarkModule() {
	const size = cell.length;
	if (size !== 20 || cell.some(row => row.length !== size || [...row].some(c => c !== "." && !colorAt(c)))) {
		throw new Error("Expected a 20×20 Ribo sprite in brand/home/cell.ts");
	}
	const used = new Set<string>();
	const cells: [string, number, number, number, number][] = [];
	for (let y = 0; y < size; y++) {
		const row = cell[y]!;
		let x = 0;
		while (x < size) {
			const code = row[x]!;
			const fill = colorAt(code);
			if (!fill) {
				x += 1;
				continue;
			}
			let end = x + 1;
			while (end < size && row[end] === code) end += 1;
			used.add(fill);
			cells.push([fill, end - x, 1, x, y]);
			x = end;
		}
	}
	for (const hex of Object.values(palette)) {
		if (!used.has(hex)) throw new Error(`Expected palette color ${hex} in Ribo PiMark sprite`);
	}
	const lines = cells.map(([fill, w, h, x, y]) => `\t["${fill}", ${w}, ${h}, ${x}, ${y}],`);
	return [
		"// Blood-red Concept C pixel cell mark, generated from web/roam-ui/brand/home/cell.ts.",
		'// Written with `createElement`: `/v1/web` loads as plain modules (Node strips types but runs no JSX).',
		"",
		'import { createElement } from "react";',
		"",
		"/** The mark's horizontal pixel runs: fill, width, height, x, y. */",
		"const CELLS = [",
		...lines,
		"] as const;",
		"",
		"/** The Ribo mark at `size` px; decorative (its control names it). */",
		"export function PiMark({ size }: { readonly size: number }) {",
		"\treturn createElement(",
		'\t\t"svg",',
		"\t\t{",
		'\t\t\t"aria-hidden": "true",',
		"\t\t\theight: size,",
		'\t\t\tshapeRendering: "crispEdges",',
		`\t\t\tviewBox: "0 0 ${size} ${size}",`,
		"\t\t\twidth: size,",
		'\t\t\txmlns: "http://www.w3.org/2000/svg",',
		"\t\t},",
		"\t\t// Children as arguments, not a list: they need no keys.",
		'\t\t...CELLS.map(([fill, width, height, x, y]) => createElement("rect", { fill, height, width, x, y })),',
		"\t);",
		"}",
		"",
	].join("\n");
}

function product(source: string) {
	return source.replace(/(originEarendil: [^\n]*?)Pi Roam/g, "$1Marrow").replaceAll("Pi Roam", "Ribo");
}

// Restrict standalone name substitutions to copy. @Pi is a working chat
// mention. Identifiers like thisPi, pi.json and the package paths stay intact.
function english(source: string) {
	return product(source)
		.replace("what Pi and Ribo are", "how Ribo works")
		.replaceAll("Sign in with Radius", "Sign in remotely")
		.replace(/(?<!@)\bPi(s?)\b/g, "Ribo$1");
}

for (const file of new Bun.Glob("plugins/*/{messages.ts,plugin.json}").scanSync(app)) {
	patch(file, english);
}
for (const file of new Bun.Glob("plugins/translations/catalogs/*/*.ts").scanSync(app)) {
	patch(file, product);
}
patch("src/web/messages.ts", english);
patch("src/things/messages.ts", english);
patch("plugins/things/page-messages.ts", english);
patch("src/api/v1/shared/config-report.ts", source => source.replace('"this Pi"', '"this Ribo"'));
for (const file of ["plugins/sign-in/link-page.ts", "plugins/sign-in/relayed.ts", "src/server.ts", "src/web/public/sw.js"]) {
	patch(file, product);
}
patch("src/installable.ts", source => product(source).replace("#1b1b1b", "#0a0a0a"));
patch("plugins/onboarding/frame.tsx", source => {
	if (!source.includes("<Hero />")) throw new Error("Onboarding hero changed");
	return source.replace("<Hero />", "<Hero animate />");
});
patch("src/api/v1/web/pi-mark.ts", () => buildPiMarkModule());
