import { cell, palette } from "./cell.ts";

export const width = 64;
export const height = cell.length;

// One grid unit per stem, including the stepped bowls and diagonal leg.
// The 12-row cap height leaves four rows of air above and below the type.
// F marks a highlight, R the body and D a shadow.
const rows = [
	"FFFFFR...  FFFFF  FFFFFR..  ..FFFR..",
	"F.....R..  ..R..  F.....R.  .R....R.",
	"R......R.  ..R..  R......R  R......R",
	"R......R.  ..R..  R......R  R......R",
	"R......R.  ..R..  R.....R.  R......R",
	"R.....R..  ..R..  FFFRRR..  R......R",
	"RRRRRR...  ..R..  R.....R.  R......R",
	"R...R....  ..R..  R......R  R......R",
	"R....R...  ..R..  R......R  R......R",
	"R.....R..  ..R..  R......R  R......R",
	"R......R.  ..R..  R.....R.  .R....R.",
	"D.......D  RRRRD  DRRRRR..  ..RRRD..",
];

export const pixels = cell.flatMap((row, y) => [...row].flatMap((code, x) =>
	code === "." ? [] : [{ x, y, code }]));

const starts = [25, 37, 45, 56];
export const letters = rows.flatMap((row, y) => row.split("  ").flatMap((glyph, letter) =>
	[...glyph].flatMap((code, x) => code === "." ? [] : [{ x: starts[letter]! + x, y: y + 4, letter, code }])));

const dark = { ...palette, F: palette.f, R: palette.r, D: palette.d };
const light = { ...palette, F: palette.r, R: "#b8142c", D: "#b8142c" };
export function color(code: string, isLight: boolean) {
	return (isLight ? light : dark)[code as keyof typeof dark];
}
