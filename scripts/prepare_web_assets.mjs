import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
for (const name of readdirSync(join(root, "assets"))) {
  if (!/^\d+\.[\da-f]+\.js$/.test(name)) continue;
  const file = join(root, "assets", name);
  const source = readFileSync(file, "utf8");
  // DEV builds format all modules first. Match both builds and count the
  // public paths separately so a surviving dotnet import cannot mask a miss.
  const updated = source
    .replace(
      /\.p\s*=\s*"\/"(?=\)?\s*,\s*\(?\w+\.j\s*=\s*"\d+")/g,
      () => {
        runtimes++;
        return '.p=new URL("../",import.meta.url).pathname';
      },
    )
    .replaceAll('import("/assets/dotnet.js")', 'import("./dotnet.js")');
  if (updated !== source) writeFileSync(file, updated);
}
if (runtimes !== 2) {
  throw new Error(`Expected two Desktop asset loaders, found ${runtimes}`);
}
