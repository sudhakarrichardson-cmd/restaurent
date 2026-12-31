// Creates or updates the restaurant's part of a self-hosted Supabase that
// other apps also use (npm run db:setup).
//
// Everything goes into two schemas, restaurent and restaurent_app, and two
// database roles, restaurent_core (Core's login) and restaurent_definer (no
// login). `public`, other schemas, extensions, Supabase's own roles and its
// Auth settings are not changed.
//
//   MIGRATION_DATABASE_URL  the `postgres` login, straight to the database
//                           container and not through the pooler:
//                           postgres://postgres:...@db:5432/postgres
//   CORE_APP_DB_PASSWORD    new password for restaurent_core
//
// Safe to run again: it applies new migrations and sets the password.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createDb } from "../services/core-mcp/src/db.mjs";

// The server receives only this verifier, so the password cannot end up in
// its statement log.
function scramVerifier(password) {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256");
  const hmac = (text) => createHmac("sha256", salted).update(text).digest();
  const storedKey = createHash("sha256").update(hmac("Client Key")).digest("base64");
  return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${storedKey}:${hmac("Server Key").toString("base64")}`;
}

const SCHEMAS = ["restaurent", "restaurent_app"];
const ROLES = ["restaurent_core", "restaurent_definer"];

// For a computer with several local Supabase projects (npm run local:setup).
// A new one has nothing in `public`; tables there mean that another project
// answers on this port. Reads only. A shared server does not call this.
export async function refuseOtherProject(db) {
  const [{ ours, others }] = await db.query(`SELECT
    to_regclass('restaurent.schema_migrations') IS NOT NULL AS ours,
    (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public') AS others`);
  if (!ours && others) {
    throw new Error("the database in .env belongs to another project on this computer. Nothing was "
      + "changed. Give the restaurant its own ports: docs/local-setup-windows.md, step 2.");
  }
}

export async function setupDatabase({ adminUrl, password }) {
  if (!/^[A-Za-z0-9]{24,}$/.test(password ?? "")) {
    throw new Error("CORE_APP_DB_PASSWORD needs 24 or more letters and digits (openssl rand -hex 24)");
  }
  const db = await createDb({ databaseUrl: adminUrl });
  try {
    const ours = (await db.query("SELECT to_regclass('restaurent.schema_migrations') AS t"))[0].t;
    if (!ours) {
      // The names are free, or they belong to something else: then stop.
      const taken = await db.query(`SELECT nspname AS name FROM pg_namespace WHERE nspname = ANY($1)
        UNION ALL SELECT rolname FROM pg_roles WHERE rolname = ANY($2)`, [SCHEMAS, ROLES]);
      if (taken.length) {
        throw new Error(`${taken.map((r) => r.name).join(", ")} already exists; `
          + "check who uses it before going on. Nothing was changed.");
      }
    }
    const { applied } = await db.migrate();
    // The limit keeps connections free for the other apps on this server.
    await db.exec(`ALTER ROLE restaurent_core LOGIN CONNECTION LIMIT 25 PASSWORD '${scramVerifier(password)}'`);
    return { created: !ours, applied };
  } finally { await db.close(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const adminUrl = process.env.MIGRATION_DATABASE_URL;
    if (!adminUrl) throw new Error("MIGRATION_DATABASE_URL is not set");
    const { created, applied } = await setupDatabase({
      adminUrl, password: process.env.CORE_APP_DB_PASSWORD });
    console.log(`${created ? "Created" : "Updated"} the restaurent schemas. `
      + `New migrations: ${applied.join(", ") || "none"}.`);
  } catch (err) {
    console.error(`Setup stopped: ${err.message}`);
    process.exitCode = 1;
  }
}
