// The restaurant next to other apps in one self-hosted Supabase: it works
// there, and nothing the other apps use changes.
//
// Needs a disposable container of Supabase's own Postgres image:
//   TEST_SUPABASE_URL=postgres://postgres:...@127.0.0.1:5432/postgres
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo } from "../services/core-mcp/src/seed.mjs";
import { actorFromToken, dispatchTool, otpRequest, otpVerify } from "../services/core-mcp/src/tools.mjs";
import { verifyToken } from "../services/core-mcp/src/auth.mjs";
import { setupDatabase } from "../scripts/setup-database.mjs";

const adminUrl = process.env.TEST_SUPABASE_URL;

test("own schemas beside other apps", { skip: !adminUrl }, async () => {
  process.env.ALLOW_DEV_AUTH = "1";
  const as = (user, password) => {
    const url = new URL(adminUrl);
    url.username = user; url.password = password;
    return url.href;
  };
  const other = await createDb({ databaseUrl: adminUrl });
  const open = [other];
  try {
    // Another app, with table names that clash with ours.
    await other.exec(`CREATE TABLE public.customer (id int PRIMARY KEY, note text);
      CREATE TABLE public.orders (id int PRIMARY KEY);
      INSERT INTO public.customer VALUES (1, 'other app')`);
    const snapshot = async () => ({
      objects: await other.query(`SELECT n.nspname, c.relname, c.relkind, c.relowner::regrole::text AS owner,
          c.relacl::text AS acl, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT LIKE 'restaurent%' ORDER BY 1, 2`),
      functions: await other.query(`SELECT oid::regprocedure::text AS f, proacl::text AS acl FROM pg_proc
          WHERE pronamespace NOT IN (SELECT oid FROM pg_namespace
            WHERE nspname = 'pg_catalog' OR nspname LIKE 'restaurent%') ORDER BY 1`),
      schemas: await other.query("SELECT nspname, nspacl::text AS acl FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT LIKE 'restaurent%' ORDER BY 1"),
      defaults: await other.query("SELECT defaclrole::regrole::text AS r, defaclnamespace, defaclobjtype, defaclacl::text AS a FROM pg_default_acl WHERE defaclnamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname LIKE 'restaurent%') ORDER BY 1, 2, 3"),
      extensions: await other.query("SELECT extname, extversion FROM pg_extension ORDER BY 1"),
      roles: await other.query(`SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolbypassrls,
          rolconnlimit, rolconfig::text AS config FROM pg_roles WHERE rolname NOT LIKE 'restaurent%' ORDER BY 1`),
      memberships: await other.query(`SELECT roleid::regrole::text AS r, member::regrole::text AS m FROM pg_auth_members
          WHERE roleid::regrole::text NOT LIKE 'restaurent%' ORDER BY 1, 2`),
      databases: await other.query("SELECT datname, datacl::text AS acl FROM pg_database ORDER BY 1"),
      rows: await other.query("SELECT * FROM public.customer"),
    });
    const before = await snapshot();

    const password = randomBytes(24).toString("hex");
    await assert.rejects(setupDatabase({ adminUrl, password: "short" }), /24 or more/);
    const first = await setupDatabase({ adminUrl, password });
    assert.equal(first.created, true);
    const again = await setupDatabase({ adminUrl, password });
    assert.deepEqual(again, { created: false, applied: [] });

    const seed = await seedDemo(other);
    const core = await createDb({ databaseUrl: as("restaurent_core", password) });
    open.push(core);
    const session = async (phone) => {
      const who = { phone, tenantSlug: seed.tenantSlug };
      const { devOtp } = await otpRequest(core, who);
      return actorFromToken(verifyToken((await otpVerify(core, { ...who, code: devOtp })).token));
    };
    const customer = await session(seed.phones.customer);
    const cashier = await session(seed.phones.cashier);
    const { items } = await dispatchTool(core, customer, "menu_browse");
    const order = await dispatchTool(core, customer, "order_place", { orderType: "takeaway",
      paymentMethod: "pay_at_counter", lines: [{ itemId: items[0].id, qty: 1 }] });
    const accepted = await dispatchTool(core, cashier, "order_accept", { orderId: order.orderId });
    assert.ok(accepted.invoice.number);

    // The other apps are exactly as they were.
    assert.deepEqual(await snapshot(), before);

    // Supabase's API keys act as these roles; none can reach our schemas.
    for (const role of ["anon", "authenticated", "service_role"]) {
      for (const table of ["orders", "customer", "membership"]) {
        await assert.rejects(other.withAdmin(async (q) => {
          await q(`SET LOCAL ROLE ${role}`);
          await q(`SELECT * FROM restaurent.${table}`);
        }), /permission denied for schema restaurent/, `${role} ${table}`);
      }
    }
    const [{ grants }] = await other.query(`SELECT count(*)::int AS grants FROM information_schema.role_table_grants
      WHERE table_schema LIKE 'restaurent%' AND grantee NOT IN ('postgres', 'restaurent_core', 'restaurent_definer')`);
    assert.equal(grants, 0);
    // And our login cannot read the other app.
    await assert.rejects(core.query("SELECT * FROM public.customer"), /permission denied/);
    await assert.rejects(core.query("SELECT * FROM auth.users"), /permission denied/);
  } finally {
    for (const db of open) await db.close();
  }
});

test("setup stops when its names are already taken", { skip: !adminUrl }, async () => {
  const db = await createDb({ databaseUrl: adminUrl });
  try {
    // Runs after the test above; pretend the schema is someone else's.
    await db.exec("ALTER TABLE restaurent.schema_migrations RENAME TO something_else");
    await assert.rejects(setupDatabase({ adminUrl, password: "a".repeat(24) }), /already exists/);
    await db.exec("ALTER TABLE restaurent.something_else RENAME TO schema_migrations");
  } finally { await db.close(); }
});
