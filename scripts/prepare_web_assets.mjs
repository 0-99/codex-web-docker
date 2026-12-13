import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, sep } from "node:path";

// Rspack's public path is shared by lazy CSS, fonts and other assets. Resolve
// it from each entry module so one image serves both root and nested installs.
const root = "scratch/asar/webview";
const index = join(root, "index.html");
const html = readFileSync(index, "utf8");
// Desktop also reads the primary module URL from a meta element.
const relative = html.replaceAll(/(src|content)="\/assets\//g, '$1="./assets/');
if (relative === html) throw new Error("Desktop entry scripts changed");
writeFileSync(index, relative);
let runtimes = 0;
const assets = join(root, "assets");
for (const name of readdirSync(assets, { recursive: true })) {
  const css = name.endsWith(".css");
  if (!css && !/^\d+\.[\da-f]+\.js$/.test(basename(name))) continue;
  const file = join(assets, name);
  const source = readFileSync(file, "utf8");

  // Stylesheets and dynamic imports resolve against the containing file,
  // even in workers without a document. Always emit URL separators.
  const depth = name.split(sep).length - 1;
  const prefix = depth ? "../".repeat(depth) : "./";
  let updated = css
    ? source.replace(/(url\(\s*["']?)\/assets\//g, "$1" + prefix)
    : source
        .replace(/(import\(\s*["'])\/assets\//g, "$1" + prefix)
        // The remaining UI asset URLs use the document's configured <base>.
        .replace(/(["'])\/assets\//g, "$1./assets/");

  // Only the entry modules own Rspack's public path. Count those assignments
  // separately so changes to a lazy chunk cannot mask a missing loader.
  if (!css && depth === 0) {
    updated = updated.replace(
      /\.p\s*=\s*"\/"(?=\)?\s*,\s*\(?\w+\.j\s*=\s*"\d+")/g,
      () => {
        runtimes++;
        return '.p=new URL("../",import.meta.url).pathname';
      },
    );
  }
  if (updated !== source) writeFileSync(file, updated);
}
if (runtimes !== 2) {
  throw new Error(`Expected two Desktop asset loaders, found ${runtimes}`);
}
