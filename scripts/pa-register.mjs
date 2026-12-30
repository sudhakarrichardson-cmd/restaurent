// Connects one restaurant to the PlotFarms Personal Assistant (PA):
//   npm run pa:register -- <restaurant slug>            set it up here
//   npm run pa:register -- <restaurant slug> --check    ask Core as PA would
// The secret goes into .env and is never printed. PA's side is set up by hand
// with the app id, the address and that secret (docs/pa-connector.md).
import { createHmac, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDb } from "../services/core-mcp/src/db.mjs";

/** Config changes only; the caller stores the secret. */
export async function registerPa(db, slug) {
  return db.withAdmin(async (q) => {
    const [t] = await q(
      `SELECT t.id, c.public_config, c.owner_config FROM restaurent.tenant t
         JOIN restaurent.tenant_config c ON c.tenant_id = t.id WHERE t.slug = $1 FOR UPDATE OF c`, [slug]);
    if (!t) throw new Error(`no restaurant with the code "${slug}"`);
    const [branch] = await q(
      "SELECT id FROM restaurent.branch WHERE tenant_id = $1 AND status = 'active' ORDER BY created_at LIMIT 1", [t.id]);
    if (!branch) throw new Error("this restaurant has no active branch");
    const before = t.owner_config?.pa_connector ?? {};
    const connector = {
      app_id: before.app_id ?? `${slug}-pa`,
      secret_env: before.secret_env ?? `PA_${slug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_SECRET`,
      branch_id: before.branch_id ?? branch.id,
      service_pincodes: before.service_pincodes ?? t.public_config.delivery?.service_pincodes ?? [],
      rate_limit_per_minute: before.rate_limit_per_minute ?? 60,
    };
    const module = t.public_config.modules?.pa_connector;
    await q(
      `UPDATE restaurent.tenant_config SET config_version = config_version + 1, updated_at = now(),
              owner_config = $2::jsonb, public_config = $3::jsonb WHERE tenant_id = $1`,
      [t.id, JSON.stringify({ ...t.owner_config, pa_connector: connector }),
       JSON.stringify({ ...t.public_config, modules: { ...t.public_config.modules, pa_connector: {
         capabilities: { check_availability: true, place_order: true, order_status: true, cancel: true },
         cancel_window_minutes: 10, ...(module && typeof module === "object" ? module : {}), enabled: true } } })]);
    const [dish] = await q(
      "SELECT name FROM restaurent.menu_item WHERE tenant_id = $1 AND status = 'active' AND is_available ORDER BY sort_order LIMIT 1", [t.id]);
    return { appId: connector.app_id, secretEnv: connector.secret_env, dish: dish?.name ?? null };
  });
}

export async function checkPa({ coreUrl, appId, secret, dish }) {
  const raw = JSON.stringify({ app_id: appId, action: "check_availability", order_type: "takeaway", items: [{ name: dish, qty: 1 }] });
  const at = Math.floor(Date.now() / 1000);
  const res = await fetch(new URL("/pa/inbound", coreUrl), { method: "POST", body: raw, headers: {
    "content-type": "application/json", "x-pa-timestamp": String(at),
    "x-pa-signature": `sha256=${createHmac("sha256", secret).update(`${at}.${raw}`).digest("hex")}` } });
  return res.json();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const envFile = fileURLToPath(new URL("../.env", import.meta.url));
  try {
    const args = process.argv.slice(2);
    const slug = args.find((a) => !a.startsWith("--"));
    if (!slug) throw new Error("give the restaurant's code, for example: npm run pa:register -- demo-dosa-house");
    const url = process.env.MIGRATION_DATABASE_URL;
    if (!url) throw new Error("MIGRATION_DATABASE_URL is missing; run npm run local:setup first");
    if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname) && !args.includes("--server")) {
      throw new Error("the database is not on this computer. If that is really what you want, add --server");
    }
    const db = await createDb({ databaseUrl: url });
    let made;
    try { made = await registerPa(db, slug); } finally { await db.close(); }
    const coreUrl = process.env.CORE_MCP_URL || "http://127.0.0.1:8787";
    if (args.includes("--check")) {
      const answer = await checkPa({ coreUrl, appId: made.appId, secret: process.env[made.secretEnv] ?? "", dish: made.dish });
      if (!answer.ok) throw new Error(`Core answered ${answer.error?.code}: ${answer.error?.message}. Was dev:core restarted after registering?`);
      console.log(`Works: Core answered a signed PA request about "${made.dish}".`);
    } else {
      const text = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
      const isNew = !process.env[made.secretEnv] && !new RegExp(`^${made.secretEnv}=.+`, "m").test(text);
      if (isNew) appendFileSync(envFile, `${text && !text.endsWith("\n") ? "\n" : ""}${made.secretEnv}=${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
      console.log(`The PA Connector is on for ${slug}.`);
      console.log(`  app id:   ${made.appId}\n  address:  ${coreUrl}/pa/inbound (PA needs a public https address)`);
      console.log(`  secret:   in .env as ${made.secretEnv}${isNew ? " (new)" : ""}. Never send it in a chat.`);
      console.log(`Next: restart npm run dev:core, then npm run pa:register -- ${slug} --check`);
    }
  } catch (err) {
    console.error(`Stopped: ${err.message}`);
    process.exitCode = 1;
  }
}
