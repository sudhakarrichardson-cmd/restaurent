// Repo sanity checks run after ESLint in `npm run lint`: JS syntax
// (node --check), JSON parse, basic YAML sanity, secret-pattern tripwire.
// (typescript + eslint are pinned devDeps since Phase 0 close-out;
// `npm run typecheck` is real tsc, `npm run lint` is real ESLint + this.)
import { fileURLToPath } from "node:url";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, extname } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const skip = new Set(["node_modules", ".git", "build", "dist", ".local", ".cache"]);
const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
})(root);

let failures = 0;
const fail = (msg) => { failures++; console.error("FAIL", msg); };

for (const p of files) {
  const rel = p.slice(root.length);
  const ext = extname(p);
  if (ext === ".mjs" || ext === ".js") {
    try { execFileSync(process.execPath, ["--check", p], { stdio: "pipe" }); }
    catch (e) { fail(`${rel}: syntax\n${e.stderr}`); }
  } else if (ext === ".json") {
    try { JSON.parse(readFileSync(p, "utf8")); }
    catch (e) { fail(`${rel}: invalid JSON: ${e.message}`); }
  } else if (ext === ".yml" || ext === ".yaml") {
    const text = readFileSync(p, "utf8");
    if (!text.trim()) fail(`${rel}: empty YAML`);
    if (/\t/.test(text)) fail(`${rel}: YAML contains tab indentation`);
  }
  // Secret tripwire: obvious live-key shapes must never land in the repo.
  // (.env.example placeholders use <angle-brackets> and do not match.)
  // Exempt the two files that define the secret patterns themselves:
  // this checker and the CI secret-scan job (which grep-excludes both).
  if (!rel.endsWith("scripts/check.mjs") && !rel.endsWith(".github/workflows/ci.yml")
      && !/\.(png|jpe?g|gif|webp|ico|pdf|zip|wasm|apk|aab|woff2?)$/i.test(rel)) {
    const text = readFileSync(p, "utf8");
    if (/(sk-live|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(text))
      fail(`${rel}: possible live secret — remove and rotate`);
  }
}

const mode = "check";
if (failures) { console.error(`${mode}: ${failures} failure(s)`); process.exit(1); }
console.log(`${mode}: OK (${files.length} files scanned)`);
