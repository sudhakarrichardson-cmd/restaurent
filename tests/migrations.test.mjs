// Migration-runner regression tests (reviewer blocker): migrate() used to
// replay every migration on every boot, so restarting against a persistent
// PGlite data dir crashed with 42P16 "cannot drop columns from view"
// (0002/0003 extended the 0001 views; replaying 0001 then failed).
// migrate() now tracks applied files in restaurent.schema_migrations and
// applies only unapplied ones; pre-tracking databases are adopted via
// per-migration marker objects.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createDb, migrationFiles } from "../services/core-mcp/src/db.mjs";
import { seedDemo } from "../services/core-mcp/src/seed.mjs";

// PGlite-only suite: a stray DATABASE_URL must not redirect these boots
// (each test file runs in its own process under node --test).
delete process.env.DATABASE_URL;
delete process.env.CORE_APP_DATABASE_URL;
process.env.ALLOW_DEV_AUTH = "1";

const ALL = migrationFiles().map((f) => basename(f));
// The pre-tracking migrations with legacy-adoption markers in db.mjs.
const LEGACY = [
  "0001_phase0_core.sql",
  "0002_vertical_slice.sql",
  "0003_reviewer_fixes.sql",
];

function tempDir() {
  return mkdtempSync(join(tmpdir(), "plotfarms-migrations-"));
}

// Simulate a database created before schema_migrations existed (old
// migrate() replay, or psql/Supabase CLI): apply files raw, no tracking.
async function applyRaw(db, names) {
  for (const file of migrationFiles()) {
    if (names.includes(basename(file))) {
      await db.exec(readFileSync(file, "utf8"));
    }
  }
}

async function trackingRows(db) {
  const rows = await db.query(
    "SELECT name FROM restaurent.schema_migrations ORDER BY name",
  );
  return rows.map((r) => r.name);
}

test("persistent PGlite dir: migrate + demo seed survive restarts", async () => {
  const dataDir = tempDir();
  try {
    // Boot 1: fresh dir applies everything once and seeds the demo.
    let db = await createDb({ dataDir });
    const first = await db.migrate();
    assert.deepEqual(first.applied, ALL);
    assert.deepEqual(first.adopted, []);
    assert.deepEqual(first.skipped, []);
    const seed = await seedDemo(db);
    assert.equal(seed.alreadySeeded, false);
    await db.close();

    // Boots 2 and 3 (the old code crashed on boot 2 with 42P16):
    // nothing re-applies, demo seed is a no-op, data is still there.
    for (let boot = 2; boot <= 3; boot++) {
      db = await createDb({ dataDir });
      const again = await db.migrate();
      assert.deepEqual(again.applied, [], `boot ${boot} applied`);
      assert.deepEqual(again.adopted, [], `boot ${boot} adopted`);
      assert.deepEqual(again.skipped, ALL, `boot ${boot} skipped`);
      const reseeded = await seedDemo(db);
      assert.equal(reseeded.alreadySeeded, true, `boot ${boot} seed`);
      assert.deepEqual(await trackingRows(db), ALL);
      const tenants = await db.query(
        "SELECT slug FROM restaurent.tenant WHERE slug = $1", [seed.tenantSlug],
      );
      assert.equal(tenants.length, 1, `boot ${boot} demo tenant`);
      await db.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("pre-tracking DB (0001-0003 applied, no tracking) is adopted, not replayed", async () => {
  const dataDir = tempDir();
  try {
    let db = await createDb({ dataDir });
    await applyRaw(db, LEGACY);
    const seed = await seedDemo(db);
    assert.equal(seed.alreadySeeded, false);
    await db.close();

    // First boot with tracking: adopt 0001-0003 via markers, apply only
    // anything newer; seed restart path stays a no-op.
    db = await createDb({ dataDir });
    const adoptedRun = await db.migrate();
    assert.deepEqual(adoptedRun.adopted, LEGACY);
    assert.deepEqual(adoptedRun.applied, ALL.filter((n) => !LEGACY.includes(n)));
    assert.equal((await seedDemo(db)).alreadySeeded, true);
    await db.close();

    // Next boot: plain tracked no-op.
    db = await createDb({ dataDir });
    const again = await db.migrate();
    assert.deepEqual(again.applied, []);
    assert.deepEqual(again.adopted, []);
    assert.deepEqual(again.skipped, ALL);
    assert.deepEqual(await trackingRows(db), ALL);
    await db.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("partial pre-tracking DB adopts the prefix and applies the rest", async () => {
  const dataDir = tempDir();
  try {
    let db = await createDb({ dataDir });
    await applyRaw(db, LEGACY.slice(0, 2)); // 0001+0002 only, no tracking
    await db.close();

    db = await createDb({ dataDir });
    const run = await db.migrate();
    assert.deepEqual(run.adopted, LEGACY.slice(0, 2));
    assert.deepEqual(run.applied, ALL.slice(2));
    // 0003 really landed (its orders.notes column), not just recorded.
    const cols = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'restaurent' AND table_name = 'orders'
          AND column_name = 'notes'`,
    );
    assert.equal(cols.length, 1);
    await db.close();

    db = await createDb({ dataDir });
    const again = await db.migrate();
    assert.deepEqual(again.applied, []);
    assert.deepEqual(again.skipped, ALL);
    await db.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("editing an applied migration fails boot (checksum mismatch)", async () => {
  const db = await createDb({});
  try {
    await db.migrate();
    await db.query(
      "UPDATE restaurent.schema_migrations SET checksum = 'tampered' WHERE name = $1",
      [LEGACY[1]],
    );
    await assert.rejects(() => db.migrate(), /checksum mismatch/);
  } finally {
    await db.close();
  }
});
