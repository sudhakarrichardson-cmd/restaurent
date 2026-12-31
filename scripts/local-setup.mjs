// First setup on your own computer (npm run local:setup), Windows included.
// Guide: docs/local-setup-windows.md.
//
// Needs the restaurant's own local Supabase running (`npx supabase start`) on
// ports 5532x: Supabase's usual 5432x often belong to another project on the
// same computer, whose database this refuses to touch. Writes .env with new
// secrets if there is none, creates the restaurant's schemas, and adds the
// fictional demo restaurant. Safe to run again. `-- --reset` replaces the
// demo restaurant with a fresh one.
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo } from "../services/core-mcp/src/seed.mjs";
import { addTestStaff, restaurantFiles, saveRestaurant } from "./restaurants.mjs";
import { refuseOtherProject, setupDatabase } from "./setup-database.mjs";

const envFile = fileURLToPath(new URL("../.env", import.meta.url));

// Only for a new .env file. The automatic checks use a throwaway database on 54322.
const dbPort = Number(process.env.LOCAL_DB_PORT || 55322);

function newEnv() {
  const password = randomBytes(24).toString("hex");
  return `# This computer only. Never copy it to a server or into chat.
MIGRATION_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:${dbPort}/postgres
CORE_APP_DB_PASSWORD=${password}
CORE_APP_DATABASE_URL=postgres://restaurent_core:${password}@127.0.0.1:${dbPort}/postgres
CORE_TOKEN_SECRET=${randomBytes(32).toString("hex")}
ACTIVATION_CODE_PEPPER=${randomBytes(32).toString("hex")}
CHAT_GATEWAY_SECRET=${randomBytes(32).toString("hex")}

# Login codes by email. While LOGIN_CODE_SENDER is empty, codes are shown on
# the screen. To send real emails, set it to email, fill in the last three
# lines, run npm run local:setup again and restart npm run dev:core.
LOGIN_CODE_SENDER=
SMTP_HOST=smtp.zeptomail.com
SMTP_PORT=465
SMTP_USER=emailapikey
SMTP_PASSWORD=
EMAIL_FROM=
DEMO_LOGIN_EMAIL=

# Chat (docs/chat-and-agents.md). All optional: the chat test page needs none.
TELEGRAM_BOT_TOKEN=
SARVAM_API_KEY=
`;
}

try {
  if (existsSync(envFile)) console.log("Using the existing .env file.");
  else {
    writeFileSync(envFile, newEnv(), { flag: "wx", mode: 0o600 });
    console.log("Created the .env file with new secrets.");
  }
  loadEnvFile(envFile);
  const adminUrl = process.env.MIGRATION_DATABASE_URL;
  if (!adminUrl || !["127.0.0.1", "localhost"].includes(new URL(adminUrl).hostname)) {
    throw new Error("MIGRATION_DATABASE_URL in .env must point to this computer (127.0.0.1)");
  }
  process.env.ALLOW_DEV_AUTH = "1"; // demo data is allowed: this computer only

  const target = await createDb({ databaseUrl: adminUrl });
  try { await refuseOtherProject(target); } finally { await target.close(); }

  const { created, applied } = await setupDatabase({
    adminUrl, password: process.env.CORE_APP_DB_PASSWORD });
  console.log(`${created ? "Created" : "Checked"} the restaurent schemas. New migrations: ${applied.length}.`);

  const real = [];
  const db = await createDb({ databaseUrl: adminUrl });
  try {
    for (const r of restaurantFiles()) {
      real.push(await saveRestaurant(db, r));
      await addTestStaff(db, r.slug);
    }
    const seed = await seedDemo(db, { force: process.argv.includes("--reset") });
    if (seed.alreadySeeded) console.log("The demo restaurant is already there.");
    else {
      console.log("Added the demo restaurant. Write these codes down, they are shown once:");
      console.log(`  new owner:   ${seed.activationCode}  (phone ${seed.phones.activationOwner})`);
      console.log(`  new cashier: ${seed.staffInviteCode}  (phone ${seed.phones.inviteCashier})`);
    }
    console.log("Demo phone numbers:");
    for (const [who, phone] of Object.entries(seed.phones)) console.log(`  ${who.padEnd(16)} ${phone}`);
  } finally { await db.close(); }
  console.log("\nNext: npm run dev:core, and in a second window npm run dev:web.");
  console.log("Chat assistant: npm run dev:chat in a third window, then http://localhost:8788");
  console.log("Web shop: http://localhost:8080/r/demo-dosa-house");
  console.log("Website:  http://localhost:8080/site/demo-dosa-house");
  for (const r of real) {
    console.log(`\n${r.name}: http://localhost:8080/site/${r.slug}`);
    console.log(`  Web shop: http://localhost:8080/r/${r.slug}`);
    console.log(`  Staff log in with the same demo phone numbers, restaurant ${r.slug}.`);
    if (r.sample) console.log("  Its menu, prices, hours and delivery charges are samples, not the real ones.");
  }
} catch (err) {
  const offline = err.code === "ECONNREFUSED" || err.errors?.some((e) => e.code === "ECONNREFUSED");
  console.error(`\nSetup stopped: ${offline
    ? "the local Supabase is not running. Start Docker Desktop, then run npx supabase start in its folder."
    : err.message}`);
  process.exitCode = 1;
}
