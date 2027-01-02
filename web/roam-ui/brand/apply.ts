// Run inside the temporary archive, before Chord hashes any web assets.
import { readFileSync, writeFileSync } from "node:fs";

const app = "apps/roam/";
function patch(file: string, edit: (source: string) => string) {
	const source = readFileSync(app + file, "utf8");
	const result = edit(source);
	if (result !== source) writeFileSync(app + file, result);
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
