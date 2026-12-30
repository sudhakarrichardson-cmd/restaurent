// RLS isolation suite runner (npm run test:rls).
//
// Applies every migration to a fresh in-process PGlite (real Postgres
// WASM) and runs supabase/tests/rls_isolation_test.sql
// statement-by-statement — the same way psql would. (Sending the whole
// file as one simple-query string would wrap it in one implicit
// transaction, so its BEGIN/ROLLBACK blocks would roll back the seed.)
// Any failed assertion RAISEs and this script exits non-zero.
//
// With DATABASE_URL set it instead runs against that Postgres (must be a
// disposable DB where the login can SET ROLE restaurent_core/anon and seed rows).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDb } from "../services/core-mcp/src/db.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Split SQL into statements respecting $$ bodies, quotes and comments.
export function splitSql(sql) {
  const statements = [];
  let current = "";
  let i = 0;
  while (i < sql.length) {
    const rest = sql.slice(i);
    if (rest.startsWith("--")) {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      current += sql.slice(i, stop);
      i = stop;
    } else if (rest.startsWith("/*")) {
      const end = sql.indexOf("*/", i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      current += sql.slice(i, stop);
      i = stop;
    } else if (/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.test(rest)) {
      const tag = rest.match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)[0];
      const end = sql.indexOf(tag, i + tag.length);
      const stop = end === -1 ? sql.length : end + tag.length;
      current += sql.slice(i, stop);
      i = stop;
    } else if (sql[i] === "'" || sql[i] === '"') {
      const quote = sql[i];
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) { j += 2; continue; }
          j++;
          break;
        }
        j++;
      }
      current += sql.slice(i, j);
      i = j;
    } else if (sql[i] === ";") {
      current += ";";
      if (current.replace(/--.*$/gm, "").trim().length > 1) statements.push(current);
      current = "";
      i++;
    } else {
      current += sql[i];
      i++;
    }
  }
  if (current.trim()) statements.push(current);
  return statements;
}

async function main() {
  // The suite writes and deletes rows: never on a server's database.
  const url = process.env.CORE_APP_DATABASE_URL ?? process.env.DATABASE_URL;
  if (url && !["localhost", "127.0.0.1"].includes(new URL(url).hostname)) {
    throw new Error("test:rls runs only against a disposable database on this machine");
  }
  const db = await createDb();
  console.log(`test:rls backend=${db.kind}`);
  const migrations = await db.migrate();
  console.log(
    `migrations: applied=[${migrations.applied.join(", ")}] ` +
    `adopted=[${migrations.adopted.join(", ")}] ` +
    `skipped=[${migrations.skipped.join(", ")}]`,
  );

  const sql = readFileSync(join(root, "supabase/tests/rls_isolation_test.sql"), "utf8")
    .replace(/^\\set.*$/m, ""); // psql meta-command, not SQL
  const statements = splitSql(sql);
  let executed = 0;
  for (const statement of statements) {
    try {
      await db.query(statement);
      executed++;
    } catch (err) {
      console.error(`FAIL at statement ${executed + 1}/${statements.length}:`);
      console.error(statement.slice(0, 600));
      console.error(err.message);
      await db.close();
      process.exit(1);
    }
  }
  console.log(`rls_isolation_test.sql: ${executed} statements executed, all assertions passed`);
  await db.close();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
