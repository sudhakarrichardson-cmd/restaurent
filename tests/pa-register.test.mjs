// npm run pa:register: afterwards Core answers a signed PA request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo } from "../services/core-mcp/src/seed.mjs";
import { createCoreServer } from "../services/core-mcp/src/server.mjs";
import { checkPa, registerPa } from "../scripts/pa-register.mjs";

test("registering a restaurant switches the PA Connector on", async () => {
  process.env.ALLOW_DEV_AUTH = "1";
  delete process.env.DATABASE_URL;
  delete process.env.CORE_APP_DATABASE_URL;
  const db = await createDb();
  await db.migrate();
  await seedDemo(db);
  const core = createCoreServer({ db });
  await new Promise((r) => core.listen(0, "127.0.0.1", r));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  try {
    await assert.rejects(registerPa(db, "nobody"), /no restaurant/);
    const made = await registerPa(db, "demo-dosa-house");
    const ask = (secret) => checkPa({ coreUrl, appId: made.appId, secret, dish: made.dish });
    process.env[made.secretEnv] = "test-secret-of-this-run-0123456789abcdef";
    const answer = await ask(process.env[made.secretEnv]);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal((await ask("wrong")).error.code, "PA_UNAUTHENTICATED");
    // Twice keeps the app id and secret name PA already has.
    assert.deepEqual(await registerPa(db, "demo-dosa-house"), made);
    delete process.env[made.secretEnv];
  } finally {
    core.close(); core.closeAllConnections();
    await db.close();
  }
});
