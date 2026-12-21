// Builds the external CIF widget and packages it for the "CIF EXTERNAL" widget in Creator
// (internal hosting, index file /widget.html). Run: npm run pack:cif
import { copyFileSync } from "node:fs";
import { execFileSync, execSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
execSync("npx vite build --config vite.cif.config.js", { cwd: root, stdio: "inherit" });
copyFileSync(resolve(root, "dist-cif/index.html"), resolve(root, "cif-external-widget/widget.html"));
// Python because Windows has no zip binary and Compress-Archive writes backslash paths.
execFileSync("python", ["-I", "-c",
  "import zipfile\nz=zipfile.ZipFile('cif-external-widget.zip','w',zipfile.ZIP_DEFLATED)\nz.write('plugin-manifest.json','plugin-manifest.json')\nz.write('cif-external-widget/widget.html','app/widget.html')\nz.close()"
], { cwd: root, stdio: "inherit" });
console.log("Widget package created: cif-external-widget.zip");
