// Demo seed CLI (npm run demo:seed [-- --force]).
//
// Seeds the fictional demo restaurant into a persistent local PGlite dir
// (default node_modules/.cache/plotfarms-pglite, override PGLITE_DATA_DIR)
// and prints phones + activation/invite codes ONCE (dev only; the DB
// stores HMACs). Then run the API against the same data:
//   PGLITE_DATA_DIR=<same dir> npm run dev:core
// Or skip persistence entirely: `npm run dev:core` alone boots in-memory
// PGlite, migrates, seeds and prints the same details.
// Demo seed is gated on explicit ALLOW_DEV_AUTH=1 (npm run demo:seed sets
// it; running this file directly must set it too).
import { join } from "node:path";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo } from "../services/core-mcp/src/seed.mjs";

if (process.env.ALLOW_DEV_AUTH !== "1") {
  console.error("demo seed requires explicit ALLOW_DEV_AUTH=1 (local demo only); use `npm run demo:seed`");
  process.exit(1);
}
const dataDir = process.env.PGLITE_DATA_DIR
  ?? join(process.cwd(), "node_modules", ".cache", "plotfarms-pglite");
const force = process.argv.includes("--force");

const db = await createDb({ dataDir });
await db.migrate();
const paConnector = process.argv.includes("--pa")
  || process.env.PA_CONNECTOR_DEMO === "1";
const seed = await seedDemo(db, { force, paConnector });
console.log(`PGlite data dir: ${dataDir}`);
if (seed.alreadySeeded) {
  console.log(`Demo tenant '${seed.tenantSlug}' already seeded (codes are shown only on first seed).`);
  console.log("Re-run with --force to wipe and re-seed with fresh codes.");
  console.log(`phones: ${JSON.stringify(seed.phones)}`);
} else {
  console.log("\n=== Demo restaurant (fictional, dev only) ===");
  console.log(`tenantSlug:        ${seed.tenantSlug}`);
  console.log(`branchId:          ${seed.branchId}`);
  console.log(`phones:            ${JSON.stringify(seed.phones)}`);
  console.log(`activation code:   ${seed.activationCode}  (owner, phone ${seed.phones.activationOwner})`);
  console.log(`staff invite code: ${seed.staffInviteCode}  (cashier, phone ${seed.phones.inviteCashier})`);
  console.log(`PA connector:      ${seed.paConnector.enabled ? "ENABLED" : "off (default; re-seed with --pa to enable)"} app_id=${seed.paConnector.appId} secret_env=${seed.paConnector.secretEnv}`);
  console.log("\nRun the API on this data:");
  console.log(`  PGLITE_DATA_DIR=${dataDir} npm run dev:core  # sets ALLOW_DEV_AUTH=1`);
}
await db.close();
