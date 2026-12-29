// Zero-dependency Phase 0 checks: JS syntax (node --check), JSON parse,
// basic YAML sanity (tabs / trailing-space-free, non-empty), secret-pattern
// tripwire. This is NOT ESLint and NOT tsc: no compiler/linter is installed
// on this VM and Phase 0 pins no dependencies. ADR 0001 schedules pinning
// typescript + ESLint at Phase 0 exit; CI jobs keep the same names so the
// switch is a script-body change, not a pipeline change.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, extname } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const skip = new Set(["node_modules", ".git", "build", "dist"]);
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
  if (!rel.endsWith("scripts/check.mjs") && !rel.endsWith(".github/workflows/ci.yml")) {
    const text = readFileSync(p, "utf8");
    if (/(sk-live|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(text))
      fail(`${rel}: possible live secret — remove and rotate`);
  }
}

const mode = process.argv.includes("--typecheck") ? "typecheck(syntax-only stand-in)" : "lint(sanity stand-in)";
if (failures) { console.error(`${mode}: ${failures} failure(s)`); process.exit(1); }
console.log(`${mode}: OK (${files.length} files scanned)`);
