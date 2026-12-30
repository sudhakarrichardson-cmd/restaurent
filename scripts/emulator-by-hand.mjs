// The normal staff app on an emulator, used from outside with adb: no test
// code inside the app. Checks what phone_flow.dart can't: a restart, Android's
// own permission question, the dialler, the map and a lost connection.
//   node scripts/emulator-by-hand.mjs <apk> <results folder>
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [apk, out] = process.argv.slice(2);
const APP = "com.plotfarms.restaurent";
const CORE = "http://127.0.0.1:8787", HELPER = "http://127.0.0.1:8790";
const MAIL = "staff@example.com", SLUG = "demo-dosa-house";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const adb = (...args) => execFileSync("adb", args, { encoding: "utf8", maxBuffer: 5e7 });
const shot = (name) => writeFileSync(join(out, `${name}.png`),
  execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 5e7 }));

// ---- the screen as Android's accessibility service sees it ---------------
function screen() {
  try {
    adb("shell", "uiautomator", "dump", "/sdcard/ui.xml");
  } catch {
    return [];
  }
  const plain = (s) => s.replace(/&#10;/g, "\n").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return [...adb("shell", "cat", "/sdcard/ui.xml").matchAll(/<node [^>]*>/g)].map(([node]) => {
    const at = (name) => plain(new RegExp(` ${name}="([^"]*)"`).exec(node)?.[1] ?? "");
    const [x1, y1, x2, y2] = (at("bounds").match(/-?\d+/g) ?? [0, 0, 0, 0]).map(Number);
    return { text: [at("text"), at("content-desc"), at("hint")].join("\n"), pkg: at("package"),
      field: at("class").endsWith("EditText"), x: (x1 + x2) >> 1, y: (y1 + y2) >> 1 };
  });
}
async function find(match, { seconds = 25, scroll = false } = {}) {
  const stop = Date.now() + seconds * 1000;
  for (;;) {
    const nodes = screen();
    const found = nodes.find(match);
    if (found) return found;
    if (Date.now() > stop) {
      throw new Error(`not on the screen: ${match}. There was: ${
        nodes.map((n) => n.text.trim()).filter(Boolean).join(" | ").slice(0, 600)}`);
    }
    if (scroll) adb("shell", "input", "swipe", "500", "1700", "500", "900", "300");
    await sleep(500);
  }
}
const see = (text, options) => find((n) => n.text.includes(text), options);
async function tap(what, options) {
  const n = typeof what === "string"
    ? await find((x) => !x.field && x.text.trim().split("\n")[0].trim() === what, options)
    : await find(what, options);
  adb("shell", "input", "tap", String(n.x), String(n.y));
  await sleep(1200);
}
// The labels of text fields are not in what uiautomator prints, so count them.
async function fieldCount(n) {
  const stop = Date.now() + 25000;
  while (screen().filter((x) => x.field).length < n) {
    if (Date.now() > stop) throw new Error(`fewer than ${n} text fields`);
    await sleep(500);
  }
}
async function type(index, text) {
  const fields = screen().filter((n) => n.field);
  if (!fields[index]) throw new Error(`no text field ${index}`);
  adb("shell", "input", "tap", String(fields[index].x), String(fields[index].y));
  await sleep(700);
  adb("shell", "input", "keyevent", "123", ...Array(40).fill("67"));
  adb("shell", "input", "text", text);
  await sleep(700);
}

// ---- the server, for the order that the delivery person gets --------------
async function post(path, body, token) {
  const res = await fetch(CORE + path, { method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) } });
  const { ok, data, error } = await res.json();
  if (!ok) throw new Error(`${path}: ${error?.code} ${error?.message}`);
  return data;
}
const mailed = async () => (await (await fetch(`${HELPER}/code?to=${MAIL}&wait=15000`)).json()).code;
async function loginAs(phone) {
  await post("/api/auth/otp/request", { phone, tenantSlug: SLUG, email: MAIL });
  const { token } = await post("/api/auth/otp/verify", { phone, tenantSlug: SLUG, code: await mailed() });
  return (name, args = {}) => post(`/api/tools/${name}`, args, token);
}

let failed = 0;
async function part(name, work) {
  let error;
  try {
    await work();
  } catch (e) {
    error = String(e.message ?? e).slice(0, 900);
    failed++;
    shot(`FAILED-${name}`);
  }
  const line = JSON.stringify({ name, ok: !error, ...(error && { error }) });
  appendFileSync(join(out, "results.jsonl"), `${line}\n`);
  console.log(line);
}
const start = () => adb("shell", "am", "start", "-W", "-n", `${APP}/.MainActivity`);
const inFront = () => adb("shell", "dumpsys", "activity", "activities")
  .split("\n").filter((l) => /ResumedActivity/.test(l)).join("\n");

let number;
await part("app-installs-and-starts", async () => {
  try { adb("uninstall", APP); } catch { /* not there */ }
  adb("install", "-r", apk);
  start();
  await see("Activate this device", { seconds: 90 });
});

await part("app-login-by-hand", async () => {
  const guest = await loginAs("+919000000021");
  const { items } = await guest("menu_browse");
  const dosa = items.find((i) => i.name === "Masala Dosa");
  const order = await guest("order_place", { orderType: "delivery", paymentMethod: "cash_on_delivery",
    lines: [{ itemId: dosa.itemId ?? dosa.id, qty: 1,
      ...(dosa.variants?.length && { variantId: dosa.variants[0].variantId ?? dosa.variants[0].id }) }],
    address: { line1: "12 Demo Street", area: "Kavali", city: "Kavali", pincode: "524201" },
    customer: { name: "Ravi (demo)" }, idempotencyKey: randomUUID() });
  number = order.orderNumber;
  const boss = await loginAs("+919000000012");
  const orderId = order.orderId;
  await boss("order_accept", { orderId });
  await boss("order_kitchen_update", { orderId, state: "preparing" });
  await boss("order_kitchen_update", { orderId, state: "ready" });
  const { staff } = await boss("delivery_staff_list");
  await boss("order_assign_delivery", { orderId,
    deliveryMembershipId: staff.find((s) => s.phoneLast4 === "0015").membershipId });

  await tap("Already activated? Log in with OTP", { scroll: true });
  await see("Owner / staff login");
  await type(0, SLUG);
  await type(1, "+919000000015");
  await tap("Send OTP");
  await fieldCount(3); // slug, phone, and now the email for the code
  await type(2, MAIL);
  await tap("Send OTP");
  await see("Verify & login");
  await type(3, await mailed());
  await tap("Verify & login");
  await see(`#${number}`);
  shot("30-installed-app-delivery");
});

await part("call-button-opens-dialler", async () => {
  await tap((n) => n.text.trim().startsWith("Call "));
  await sleep(2500);
  if (!/dial/i.test(inFront())) throw new Error(`in front: ${inFront()}`);
  shot("31-dialler");
  adb("shell", "am", "force-stop", "com.google.android.dialer");
  start();
  await see(`#${number}`);
});

await part("map-button-opens-map", async () => {
  await tap((n) => n.text.includes("Open map"));
  await sleep(4000);
  if (inFront().includes(APP)) throw new Error("the map did not open");
  shot("32-map");
  adb("shell", "am", "force-stop", "com.google.android.apps.maps");
  start();
  await see(`#${number}`);
});

await part("stays-logged-in-after-restart", async () => {
  adb("shell", "am", "force-stop", APP);
  start();
  await see(`#${number}`, { seconds: 60 });
});

await part("saved-login-is-encrypted", async () => {
  const files = adb("shell", `run-as ${APP} sh -c 'grep -rlE "${SLUG}|eyJ" shared_prefs files 2>/dev/null; ls shared_prefs files'`);
  if (/^(shared_prefs|files)\/.+/m.test(files)) throw new Error(`readable: ${files}`);
});

await part("lost-connection-warning", async () => {
  adb("shell", "cmd", "connectivity", "airplane-mode", "enable");
  try {
    await see("Not up to date", { seconds: 60 });
    await see(`#${number}`);
    shot("33-no-connection");
  } finally {
    adb("shell", "cmd", "connectivity", "airplane-mode", "disable");
  }
  const stop = Date.now() + 90000;
  while (screen().some((n) => n.text.includes("Not up to date"))) {
    if (Date.now() > stop) throw new Error("the warning stays after the connection is back");
    await sleep(1000);
  }
});

await part("bluetooth-permission", async () => {
  await tap((n) => n.text.trim() === "Settings");
  await tap("Choose", { scroll: true });
  await see("Allow");
  shot("34-bluetooth-question");
  await tap((n) => /^don.t allow$/i.test(n.text.trim()));
  await see("Allow Nearby devices");
  shot("35-bluetooth-refused");
  await tap("Choose");
  await tap((n) => n.text.trim() === "Allow");
  await find((n) => /No paired printer|This phone has no Bluetooth|Bluetooth is off/.test(n.text));
  shot("36-no-printer");
});
process.exit(failed ? 1 : 0);
