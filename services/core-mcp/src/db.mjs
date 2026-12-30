// DB layer for core-mcp.
//
// Two backends, same SQL:
//   * DATABASE_URL / CORE_APP_DATABASE_URL set -> `pg` driver (hosted
//     Supabase / any Postgres). Core's login must be the restricted
//     `core_app` role (or a role allowed to SET ROLE core_app); every
//     request transaction runs SET LOCAL ROLE core_app + app.* claims.
//   * otherwise -> in-process PGlite (real Postgres WASM) for local demo
//     and tests. Migrations are applied on boot; seed separately
//     (scripts/seed-demo.mjs / createCore({seedDemo:true})).
//
// migrate() is tracked, never replayed: public.schema_migrations records
// each applied file (name + sha256 checksum) in the SAME transaction as
// the migration itself, and boot applies only unapplied files, in order.
// (Replaying 0001 after 0002/0003 extended its views crashed persistent
// PGlite restarts with 42P16 "cannot drop columns from view".) A database
// created before tracking existed (schema present, no tracking rows) is
// adopted: each known migration whose marker object exists is recorded as
// applied, stopping at the first missing marker, then the rest apply
// normally. Applied files are immutable — a checksum mismatch fails boot.
//
// Tools NEVER query outside withClaims(): tenant/role/actor come from the
// verified token, are set as transaction-local claims, and RLS (forced,
// migrations 0001+0002) is the enforcement layer. withAdmin() exists only
// for migrations + demo seed (provisioning path), never request handling.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..", "..", "..", "supabase", "migrations",
);

export function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => join(MIGRATIONS_DIR, f));
}

// One marker object per pre-tracking migration, created by that migration
// and by no earlier one. Used only to adopt a database that already has
// the schema but no schema_migrations rows (see runMigrations). New
// migrations do not need a marker: tracking exists from their first boot.
const LEGACY_MARKERS = {
  "0001_phase0_core.sql": "to_regclass('public.tenant') IS NOT NULL",
  "0002_vertical_slice.sql": "to_regclass('public.menu_session') IS NOT NULL",
  "0003_reviewer_fixes.sql":
    "to_regprocedure('app.record_payment_amount(uuid, bigint)') IS NOT NULL",
};

// 0001 was corrected before any hosted database existed: it used
// ALTER ROLE ... NOSUPERUSER, which a hosted Supabase owner may not run. A
// local database that applied the first version has the same schema, so its
// recorded checksum is still accepted. Do not add to this list for a
// migration that has reached a hosted database.
const ACCEPTED_OLD_CHECKSUMS = {
  "0001_phase0_core.sql": ["0dfb5c9c21fd04c14371c6d83139e058cd36ff446fae06bb552bd5f17a7cacd7"],
};

// Migration files carry exactly one outer BEGIN;/COMMIT; pair (so they
// also run standalone via psql / Supabase CLI). The runner strips that
// pair and wraps the body in its own transaction together with the
// schema_migrations insert, so a migration and its tracking row commit
// atomically. Convention for new migrations: transactional DDL only (no
// CREATE INDEX CONCURRENTLY), no other top-level BEGIN;/COMMIT; lines.
function stripOuterTransaction(sql) {
  return sql
    .replace(/^[ \t]*BEGIN[ \t]*;[ \t]*\r?$/m,
      "-- outer BEGIN stripped by migration runner (db.mjs)")
    .replace(/^[ \t]*COMMIT[ \t]*;[ \t]*\r?$/m,
      "-- outer COMMIT stripped by migration runner (db.mjs)");
}

/**
 * Apply unapplied migrations in filename order on ONE session
 * ({ query(sql, params) -> rows, exec(sql) } bound to a single
 * connection). Returns { applied, adopted, skipped } file-name lists.
 */
async function runMigrations(session) {
  const files = migrationFiles().map((path) => {
    const sql = readFileSync(path, "utf8");
    return {
      name: basename(path),
      sql,
      checksum: createHash("sha256").update(sql).digest("hex"),
    };
  });

  // Tracking table: migration-owner only. No grants to core_app /
  // anon / authenticated / PUBLIC (roles may not exist yet on a fresh
  // DB — 0001 creates them — hence the conditional revokes).
  await session.exec(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      name       text PRIMARY KEY,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
    REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'core_app') THEN
        REVOKE ALL ON TABLE public.schema_migrations FROM core_app;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON TABLE public.schema_migrations FROM anon;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON TABLE public.schema_migrations FROM authenticated;
      END IF;
    END $$;
  `);

  const recorded = new Map(
    (await session.query("SELECT name, checksum FROM public.schema_migrations"))
      .map((r) => [r.name, r.checksum]),
  );
  const record = (file) => session.query(
    "INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)",
    [file.name, file.checksum],
  );

  // Adopt a pre-tracking database: no rows recorded, but schema already
  // present. Record each known migration whose marker exists, in order,
  // stopping at the first missing marker (prefix only — anything after a
  // gap applies normally below). One transaction, so a crash mid-adoption
  // cannot leave a partial record that would replay the rest.
  const adopted = [];
  if (recorded.size === 0) {
    await session.exec("BEGIN");
    try {
      for (const file of files) {
        const marker = LEGACY_MARKERS[file.name];
        if (!marker) break;
        const rows = await session.query(`SELECT (${marker}) AS present`);
        if (!rows[0]?.present) break;
        await record(file);
        recorded.set(file.name, file.checksum);
        adopted.push(file.name);
      }
      await session.exec("COMMIT");
    } catch (err) {
      try { await session.exec("ROLLBACK"); } catch { /* already aborted */ }
      throw err;
    }
  }

  const applied = [];
  const skipped = [];
  for (const file of files) {
    if (recorded.has(file.name)) {
      if (recorded.get(file.name) !== file.checksum
          && !ACCEPTED_OLD_CHECKSUMS[file.name]?.includes(recorded.get(file.name))) {
        throw new Error(
          `migration ${file.name} was already applied but its file has ` +
          "changed (checksum mismatch); applied migrations are immutable " +
          "— add a new migration instead, or wipe the local PGlite data " +
          "dir to start over",
        );
      }
      if (!adopted.includes(file.name)) skipped.push(file.name);
      continue;
    }
    await session.exec("BEGIN");
    try {
      await session.exec(stripOuterTransaction(file.sql));
      await record(file);
      await session.exec("COMMIT");
    } catch (err) {
      try { await session.exec("ROLLBACK"); } catch { /* already aborted */ }
      throw new Error(`migration ${file.name} failed: ${err.message}`, { cause: err });
    }
    applied.push(file.name);
  }
  return { applied, adopted, skipped };
}

// Claim name -> app.* GUC. Values null/undefined are set to '' (claim
// helpers map '' to NULL, so policies fail closed).
const CLAIM_GUCS = {
  tenantId: "app.tenant_id",
  branchId: "app.branch_id",
  actorId: "app.actor_id",
  actorUserId: "app.actor_user_id",
  customerId: "app.customer_id",
  role: "app.role",
  lookupPrefix: "app.lookup_prefix",
  inviteRole: "app.invite_role",
  phoneE164: "app.phone_e164",
};

async function setClaims(q, claims) {
  await q("SET LOCAL ROLE core_app");
  for (const [key, guc] of Object.entries(CLAIM_GUCS)) {
    const value = claims?.[key];
    await q("SELECT set_config($1, $2, true)", [guc, value == null ? "" : String(value)]);
  }
}

class PgliteDb {
  constructor(dataDir) {
    this.kind = "pglite";
    this.dataDir = dataDir; // undefined = in-memory
    this.db = null;
    this.queue = Promise.resolve(); // single connection: serialize txns
  }

  async init() {
    const { PGlite } = await import("@electric-sql/pglite");
    const { pgcrypto } = await import("@electric-sql/pglite/contrib/pgcrypto");
    if (this.dataDir) mkdirSync(this.dataDir, { recursive: true });
    this.db = this.dataDir
      ? new PGlite(this.dataDir, { extensions: { pgcrypto } })
      : new PGlite({ extensions: { pgcrypto } });
    await this.db.waitReady;
    return this;
  }

  #serialize(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(() => {}, () => {});
    return run;
  }

  async #tx(fn, claims) {
    return this.#serialize(async () => {
      await this.db.exec("BEGIN");
      try {
        const q = async (sql, params) => (await this.db.query(sql, params)).rows;
        if (claims) await setClaims(q, claims);
        const result = await fn(q);
        await this.db.exec("COMMIT");
        return result;
      } catch (err) {
        try { await this.db.exec("ROLLBACK"); } catch { /* already aborted */ }
        throw err;
      }
    });
  }

  withClaims(claims, fn) { return this.#tx(fn, claims); }
  withAdmin(fn) { return this.#tx(fn, null); }

  async query(sql, params) {
    return this.#serialize(async () => (await this.db.query(sql, params)).rows);
  }

  async exec(sql) {
    return this.#serialize(() => this.db.exec(sql));
  }

  migrate() {
    // Whole run inside the single-connection queue, on the raw handle
    // (this.query/this.exec would re-queue and deadlock).
    return this.#serialize(() => runMigrations({
      query: async (sql, params) => (await this.db.query(sql, params)).rows,
      exec: (sql) => this.db.exec(sql),
    }));
  }

  async close() { await this.db?.close(); }
}

class PgDb {
  constructor(url) {
    this.kind = "pg";
    this.url = url;
    this.pool = null;
  }

  async init() {
    const pg = (await import("pg")).default;
    // Money columns are bigint paise; values fit in JS safe integers.
    pg.types.setTypeParser(20, (v) => Number(v));
    this.pool = new pg.Pool({ connectionString: this.url, max: 10 });
    // The database may drop an idle connection (restart, failover). The pool
    // replaces it; without this handler the event would stop the whole server.
    this.pool.on("error", (err) => console.error(`database connection lost: ${err.code ?? "unknown"}`));
    return this;
  }

  async #tx(fn, claims) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const q = async (sql, params) => (await client.query(sql, params)).rows;
      if (claims) await setClaims(q, claims);
      const result = await fn(q);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch { /* already aborted */ }
      throw err;
    } finally {
      client.release();
    }
  }

  withClaims(claims, fn) { return this.#tx(fn, claims); }
  withAdmin(fn) { return this.#tx(fn, null); }

  async query(sql, params) {
    return (await this.pool.query(sql, params)).rows;
  }

  async exec(sql) { await this.pool.query(sql); }

  async migrate() {
    // One dedicated client for the whole run (transaction + tracking
    // insert must share a connection), serialised across processes by
    // an advisory lock so concurrent boots cannot double-apply.
    const client = await this.pool.connect();
    const lockKey = "plotfarms-restaurent:schema_migrations";
    try {
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [lockKey]);
      try {
        return await runMigrations({
          query: async (sql, params) => (await client.query(sql, params)).rows,
          exec: (sql) => client.query(sql),
        });
      } finally {
        await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey]);
      }
    } finally {
      client.release();
    }
  }

  async close() { await this.pool?.end(); }
}

/**
 * options: { databaseUrl?, dataDir? }
 * databaseUrl defaults to CORE_APP_DATABASE_URL || DATABASE_URL.
 * dataDir (PGlite persistence) defaults to PGLITE_DATA_DIR; unset = memory.
 */
export async function createDb(options = {}) {
  const url = options.databaseUrl
    ?? process.env.CORE_APP_DATABASE_URL
    ?? process.env.DATABASE_URL
    ?? null;
  if (url) return new PgDb(url).init();
  return new PgliteDb(options.dataDir ?? process.env.PGLITE_DATA_DIR).init();
}
