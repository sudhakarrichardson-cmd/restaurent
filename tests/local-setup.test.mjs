// npm run local:setup must never write into another project's database: on
// one computer several local Supabase projects can run at the same time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { refuseOtherProject } from "../scripts/setup-database.mjs";

delete process.env.DATABASE_URL;
delete process.env.CORE_APP_DATABASE_URL;

test("a new database is accepted, another project's is refused and not changed", async () => {
  const db = await createDb();
  try {
    await refuseOtherProject(db);
    await db.exec("CREATE TABLE public.homes (id int PRIMARY KEY)");
    await assert.rejects(refuseOtherProject(db), /another project/);
    const [{ schemas }] = await db.query(
      "SELECT count(*)::int AS schemas FROM pg_namespace WHERE nspname LIKE 'restaurent%'");
    assert.equal(schemas, 0);
  } finally { await db.close(); }
});

test("the restaurant's own database is accepted again", async () => {
  const db = await createDb();
  try {
    await db.migrate();
    await db.exec("CREATE TABLE public.extra (id int PRIMARY KEY)");
    await refuseOtherProject(db);
  } finally { await db.close(); }
});
