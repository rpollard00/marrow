// The source sprite for both the app icons and the live cell. Run
// bun web/roam-ui/brand/icons.ts after changing the palette or pixels.
export const ground = "#0a0a0a";
export const palette = {
	a: "#160408", b: "#22060c", c: "#5e0c1a", d: "#8f1125",
	r: "#dc1f3a", f: "#ff4057", h: "#ff5c77", w: "#ffc7d0",
};

export const cell = [
	".......hffrrr.......",
	".....hhccbbccrr.....",
	"....hfcbaaaaabcdr...",
	"...hfcaaaaaaaaabdr..",
	"..fhbaaaaaaaaaaadr..",
	".fcbaaraaaaaaaaaacr.",
	".rcaaaaaaaabbbbaacr.",
	".rbaaaaaabbccccbabr.",
	"rcaaaaaabccrrrrcbacr",
	"rbaaaaaabdrffffrdabr",
	"raaaraaacrfwhffrdabr",
	"raaaaaaacrfhhffrdacr",
	"rbaaaaaabcrfffrrcacr",
	".raaaaaaabcrrrrcbcr.",
	".rbaaaraabbccccbcdr.",
	"..rdaaaaaaabbbbcdr..",
	"...rdbaaaaaaabcdr...",
	"....rrbaaaaabcdr....",
	".....rrrccccrrr.....",
	".......rrrrrr.......",
];

export function colorAt(code: string) {
	return palette[code as keyof typeof palette];
}
