// Run inside the pinned Pi archive with Bun's "source" export condition.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { KINDS } from "./apps/roam/src/app.ts";
import { WEB_ENTRY, PLUGIN_API } from "./apps/roam/src/install.ts";
import { THEME_HEAD_SCRIPT } from "./apps/roam/plugins/chrome/theme-head.ts";
import { SIGNED_OUT_SCRIPT } from "./apps/roam/plugins/host-bridge/signed-out.generated.ts";
import { BACKGROUND_CONTEXT as context } from "./packages/chord/src/context/index.ts";
import { discoverPlugins } from "./packages/chord/src/node/plugins/discover.ts";
import { buildFacet } from "./packages/chord/src/node/plugins/build.ts";
import { buildHere } from "./packages/chord/src/node/surfaces/bundle.ts";
import { PublishedScripts } from "./packages/chord/src/node/surfaces/published.ts";
import { WEB_PREFIX as prefix } from "./packages/chord/src/node/surfaces/web.ts";

// Use the overlaid HTML and stable files without loading its Node SQLite server.
const server = readFileSync("apps/roam/src/server.ts", "utf8");
const helpers = server.match(/function pageHtml\([\s\S]*?export async function pageAssets\([\s\S]*?\n}/);
if (!helpers) throw new Error("Pi page helpers changed");
writeFileSync("apps/roam/src/static-page.ts", `
import { createRequire } from "node:module";
import { readFile, readdir } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { HEAD_SIGNED_OUT, INVITE_PATH, SIGN_IN_STORAGE } from "./app.ts";
import { A_DAY, installableFiles, INSTALLABLE_HEAD } from "./installable.ts";
import { pageScripts } from "@earendil-works/chord/surfaces";
${helpers[0]}
export { pageHtml, headScripts };
`);
const { pageHtml, headScripts, pageAssets } = await import("./apps/roam/src/static-page.ts");
const base = await buildHere({ kind: "build", entry: WEB_ENTRY, prefix,
  platform: "browser", resolution: { tsconfig: resolve("tsconfig.json"), conditions: ["source"] } });
const { plugins } = await discoverPlugins([resolve("apps/roam/plugins")], { kinds: Object.keys(KINDS) }, context);
const scripts = [];
for (const plugin of plugins) {
  // Keep Radius contracts resolvable for static imports, without publishing its UI.
  if (!plugin.facets.web || plugin.name === "radius") continue;
  const built = await buildFacet(plugin, "web", {
    hostPackages: KINDS.web.hostPackages, platform: "browser", api: PLUGIN_API, publicPath: prefix + "assets/",
  }, context);
  if (built.kind === "failed") throw new Error(plugin.name + ": " + built.errors.join("\n"));
  scripts.push({ plugin, built });
}
if (scripts.length !== 41) throw new Error("Expected 40 web facets and Labs, got " + scripts.length);
const published = new PublishedScripts(prefix, base.hash);
published.publish(scripts);
const set = published.set;
const LOGO_SYMBOL_LIGHT: Record<string, string> = {
  "1": "#7a0d1e",
  "2": "#b8152e",
  "3": "#dc1f3a",
  "4": "#f05a72",
};

const LOGO_SYMBOL_DARK: Record<string, string> = {
  "1": "#9e1429",
  "2": "#dc1f3a",
  "3": "#ff4d63",
  "4": "#ff9aab",
};

function rethemeLogoTokens(css: string): string {
  const lines = css.split("\n");
  const stack: string[] = [];
  let pending = "";
  let replaced = 0;
  const out = lines.map(line => {
    const trimmed = line.trim();
    const match = trimmed.match(/^--semantic-color-logo-symbol-([1-4]):\s*[^;]+;$/);
    if (match) {
      const idx = match[1]!;
      const isDark = stack.some(sel => sel.includes("prefers-color-scheme: dark") || sel.includes('data-color-scheme="dark"'));
      const value = (isDark ? LOGO_SYMBOL_DARK : LOGO_SYMBOL_LIGHT)[idx]!;
      replaced += 1;
      return line.replace(/:\s*[^;]+;/, `: ${value};`);
    }
    const openIdx = line.indexOf("{");
    if (openIdx !== -1) {
      const header = (pending + " " + line.slice(0, openIdx)).trim();
      stack.push(header);
      pending = "";
      if (line.includes("}")) stack.pop();
    } else if (trimmed.includes("}")) {
      stack.pop();
      pending = "";
    } else if (trimmed && !trimmed.startsWith("/*") && !trimmed.startsWith("*") && !trimmed.startsWith("--")) {
      pending = (pending + " " + trimmed).trim();
    }
    return line;
  });
  if (replaced !== 12) {
    throw new Error(`Expected 12 --semantic-color-logo-symbol-* declarations in tokens.css, replaced ${replaced}`);
  }
  return out.join("\n");
}

const files = new Map([...base.files, ...await pageAssets()]);
const tokensFile = files.get("/tokens.css");
if (!tokensFile) throw new Error("Missing /tokens.css in page assets");
const rethemedTokens = rethemeLogoTokens(new TextDecoder().decode(tokensFile.bytes));
files.set("/tokens.css", { ...tokensFile, bytes: new TextEncoder().encode(rethemedTokens) });
for (const path of [set.combined, ...set.plugins.flatMap(p => p.css ? [p.url, p.css] : [p.url]),
  ...scripts.flatMap(s => s.built.assets.map(a => prefix + "assets/" + a.name))]) {
  files.set(path, published.file(path)!);
}
for (const [path, file] of files) await Bun.write("out" + path, file.bytes);
const head = headScripts([
  { when: "always", source: THEME_HEAD_SCRIPT },
  { when: "signedOut", source: SIGNED_OUT_SCRIPT },
]);
const { pageBootstrap } = await import("./packages/chord/src/node/surfaces/web.ts");
const html = pageHtml("__MARROW_NONCE__", {
  bootstrap: pageBootstrap(base.hash, set), script: base.script, preload: base.preload,
  plugins: set.combined, styles: [base.style, ...set.plugins.map(p => p.css)].filter(Boolean),
}, head);
await Bun.write("out/index.html", html);
await Bun.write("out" + prefix + "base", JSON.stringify(base.hash));
const rows = set.plugins.map(({ name: plugin }) => {
  const metadata = JSON.parse(readFileSync(`apps/roam/plugins/${plugin}/plugin.json`, "utf8"));
  const { name, title, description, icon = null, version = "1.12.0" } = metadata;
  return { plugin, root: "roam-web", origin: plugin === "marrow-labs" ? "yours" : "earendil",
    rootRequired: true, manifest: { name, title, description, icon, version },
    warnings: 0, needs: metadata.requires?.length ?? 0, state: { kind: "loaded" }, switch: null };
});
await Bun.write("out/manifest.json", JSON.stringify({
  set, assets: [...files.keys()].sort(), plugins: { rows, moreAfter: false },
}));
console.log("Built", scripts.length, "Roam web facets and", files.size, "files", base.hash);
