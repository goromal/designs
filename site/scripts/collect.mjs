// Collects every design file in the repository into public/ and writes the
// manifest the viewer navigates by. Fails on malformed Excalidraw files so CI
// catches them before they reach master.
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const siteDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = join(siteDir, "..");
const publicDir = join(siteDir, "public");
const filesDir = join(publicDir, "files");

const KINDS = {
  ".excalidraw": "excalidraw",
  ".md": "markdown",
  ".svg": "image",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".gif": "image",
  ".webp": "image",
  ".drawio": "drawio",
};
const SKIP_DIRS = new Set(["site", "node_modules"]);

function walk(dir, out) {
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".")) continue;
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) {
      if (dir === repoDir && SKIP_DIRS.has(name)) continue;
      walk(abs, out);
    } else {
      const kind = KINDS[extname(name).toLowerCase()];
      if (kind) out.push({ abs, path: relative(repoDir, abs).split(sep).join("/"), kind });
    }
  }
  return out;
}

function validateExcalidraw(file) {
  let data;
  try {
    data = JSON.parse(readFileSync(file.abs, "utf8"));
  } catch (err) {
    return `invalid JSON: ${err.message}`;
  }
  if (data.type !== "excalidraw") return `"type" is ${JSON.stringify(data.type)}, expected "excalidraw"`;
  if (!Array.isArray(data.elements)) return `"elements" is not an array`;
  return null;
}

const files = walk(repoDir, []);
const errors = files
  .filter((f) => f.kind === "excalidraw")
  .map((f) => [f.path, validateExcalidraw(f)])
  .filter(([, err]) => err);
if (errors.length) {
  for (const [path, err] of errors) console.error(`${path}: ${err}`);
  process.exit(1);
}

rmSync(filesDir, { recursive: true, force: true });
for (const f of files) {
  const dest = join(filesDir, f.path);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(f.abs, dest);
}

// Excalidraw fetches its fonts from EXCALIDRAW_ASSET_PATH; self-host them.
const fonts = join(siteDir, "node_modules/@excalidraw/excalidraw/dist/prod/fonts");
rmSync(join(publicDir, "excalidraw-assets"), { recursive: true, force: true });
cpSync(fonts, join(publicDir, "excalidraw-assets/fonts"), { recursive: true });

const manifest = {
  repo: process.env.GITHUB_REPOSITORY || "goromal/designs",
  branch: process.env.GITHUB_REF_NAME || "master",
  commit: process.env.GITHUB_SHA || null,
  generated: new Date().toISOString(),
  files: files.map(({ path, kind }) => ({ path, kind })),
};
writeFileSync(join(publicDir, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`collected ${files.length} design files`);
