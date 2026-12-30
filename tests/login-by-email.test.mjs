// Login codes by email, against a small local SMTP server.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo, DEMO_PHONES } from "../services/core-mcp/src/seed.mjs";
import { loginCodeSender } from "../services/core-mcp/src/login-codes.mjs";
import { verifyToken } from "../services/core-mcp/src/auth.mjs";
import {
  actorFromToken, dispatchTool, otpRequest, otpVerify, redeemActivationCode,
} from "../services/core-mcp/src/tools.mjs";

let db, seed, smtp;
let refuse = false;
const mails = [];
const KEYS = ["LOGIN_CODE_SENDER", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD",
  "EMAIL_FROM", "DEMO_LOGIN_EMAIL", "ALLOW_DEV_AUTH"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

before(async () => {
  smtp = createServer((socket) => {
    let body = null, to = "";
    socket.on("error", () => {});
    socket.write("220 test\r\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        if (body !== null) {
          if (line !== ".") { body.push(line); continue; }
          const raw = body.join("\n").replace(/=\n/g, ""); body = null;
          const b64 = /base64\n\n([\s\S]+)/.exec(raw);
          mails.push({ to, raw, text: b64 ? Buffer.from(b64[1], "base64").toString() : raw });
          socket.write("250 ok\r\n");
        } else if (/^EHLO/i.test(line)) socket.write("250-test\r\n250 AUTH PLAIN\r\n");
        else if (/^AUTH/i.test(line)) socket.write("235 ok\r\n");
        else if (/^RCPT/i.test(line)) {
          to = /<(.+)>/.exec(line)[1];
          socket.write(refuse ? "550 no\r\n" : "250 ok\r\n");
        } else if (/^DATA/i.test(line)) { body = []; socket.write("354 go\r\n"); }
        else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  await new Promise((r) => smtp.listen(0, "127.0.0.1", r));
  Object.assign(process.env, {
    ALLOW_DEV_AUTH: "1", LOGIN_CODE_SENDER: "email", SMTP_HOST: "127.0.0.1",
    SMTP_PORT: String(smtp.address().port), SMTP_USER: "u", SMTP_PASSWORD: "p",
    EMAIL_FROM: "login@example.com", DEMO_LOGIN_EMAIL: "staff@example.com",
  });
  db = await createDb({});
  if (db.kind === "pglite" || process.env.RUN_MIGRATIONS === "1") await db.migrate();
  seed = await seedDemo(db, { force: true });
});
after(async () => {
  smtp.close(); await db.close?.();
  for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : process.env[k] = saved[k];
});

const ask = (phone, email, extra = {}) =>
  otpRequest(db, { phone, email, tenantSlug: seed.tenantSlug, ...extra });
const lastCode = () => /\b(\d{6})\b/.exec(mails.at(-1).text)[1];
const enter = (phone, code) => otpVerify(db, { phone, tenantSlug: seed.tenantSlug, code });
const code = (c) => (err) => err.code === c;

test("staff get the code at their saved email and log in; the reply never shows it", async () => {
  const reply = await ask(DEMO_PHONES.owner, " Staff@Example.com ");
  assert.equal(reply.devOtp, undefined);
  assert.equal(reply.sentBy, "email");
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "staff@example.com");
  assert.equal((await enter(DEMO_PHONES.owner, lastCode())).role, "owner");
});

test("another person's email gets nothing for a staff phone, and is not told why", async () => {
  const before = mails.length;
  const reply = await ask(DEMO_PHONES.manager, "thief@example.com");
  assert.equal(reply.sent, true);
  assert.equal(mails.length, before);
});

test("a new customer's email is saved, and only that email works afterwards", async () => {
  const phone = "+919000000077";
  await ask(phone, "ravi@example.com");
  assert.equal((await enter(phone, lastCode())).role, "customer");
  const before = mails.length;
  await ask(phone, "other@example.com");
  assert.equal(mails.length, before);
  await ask(phone, "ravi@example.com");
  assert.equal(mails.length, before + 1);
});

test("a code is refused if the account appeared after it was sent", async () => {
  const phone = "+919000000078";
  await ask(phone, "early@example.com");
  await db.withAdmin((q) => q(
    "INSERT INTO restaurent.customer (tenant_id, phone_e164) VALUES ($1,$2)", [seed.tenantId, phone]));
  await assert.rejects(enter(phone, lastCode()), code("OTP_INVALID"));
});

test("activation saves the email; its code cannot be used for a normal login", async () => {
  const phone = seed.phones.inviteCashier;
  await ask(phone, "new.cashier@example.com", { purpose: "activation" });
  await assert.rejects(enter(phone, lastCode()), code("OTP_INVALID"));
  const joined = await redeemActivationCode(db, { code: seed.staffInviteCode, phone,
    otp: lastCode(), deviceInstallationId: "d1" });
  assert.equal(joined.role, "cashier");
  await ask(phone, "new.cashier@example.com");
  assert.equal((await enter(phone, lastCode())).role, "cashier");
});

test("the owner can change a login email; bad addresses are refused", async () => {
  await ask(DEMO_PHONES.owner, "staff@example.com");
  const owner = actorFromToken(verifyToken((await enter(DEMO_PHONES.owner, lastCode())).token));
  const { staff } = await dispatchTool(db, owner, "staff_list");
  const chef = staff.find((m) => m.role === "chef");
  assert.equal(chef.email, "staff@example.com");
  const updated = await dispatchTool(db, owner, "staff_update",
    { membershipId: chef.membershipId, email: "Chef@example.com" });
  assert.equal(updated.email, "chef@example.com");
  for (const bad of ["", "x", "a@b", "a@b.c, d@e.f", "a@b.c\r\nBcc: d@e.f"]) {
    await assert.rejects(dispatchTool(db, owner, "staff_update",
      { membershipId: chef.membershipId, email: bad }), code("VALIDATION_ERROR"), bad);
  }
  await assert.rejects(ask(DEMO_PHONES.chef, ""), code("EMAIL_REQUIRED"));
});

test("one mailbox cannot be flooded by changing the phone number", async () => {
  // The higher limit of a test computer must not apply on a server.
  delete process.env.ALLOW_DEV_AUTH;
  process.env.CORE_TOKEN_SECRET ??= "test"; process.env.ACTIVATION_CODE_PEPPER ??= "test";
  for (let i = 0; i < 5; i++) await ask(`+91900000010${i}`, "victim@example.com");
  await assert.rejects(ask("+919000000109", "victim@example.com"), code("OTP_RATE_LIMITED"));
  process.env.ALLOW_DEV_AUTH = "1";
});

test("a failed send is reported, not hidden", async () => {
  refuse = true;
  await assert.rejects(ask("+919000000079", "gone@example.com"), code("LOGIN_CODE_NOT_SENT"));
  refuse = false;
});

test("the setting: four names, only email connected, none means off", async () => {
  const smtpEnv = { SMTP_HOST: "h", SMTP_USER: "u", SMTP_PASSWORD: "p", EMAIL_FROM: "f" };
  assert.equal(loginCodeSender({ LOGIN_CODE_SENDER: "Email", ...smtpEnv }), "email");
  for (const name of ["whatsapp", "msg91", "message_central"]) {
    assert.throws(() => loginCodeSender({ LOGIN_CODE_SENDER: name }), /not connected yet/);
  }
  assert.throws(() => loginCodeSender({ LOGIN_CODE_SENDER: "sms" }), /must be one of/);
  assert.throws(() => loginCodeSender({ LOGIN_CODE_SENDER: "email" }), /SMTP_HOST/);
  delete process.env.LOGIN_CODE_SENDER; delete process.env.ALLOW_DEV_AUTH;
  process.env.CORE_TOKEN_SECRET ??= "test"; process.env.ACTIVATION_CODE_PEPPER ??= "test";
  await assert.rejects(ask("+919000000080", "a@example.com"), code("LOGIN_CODES_OFF"));
  process.env.ALLOW_DEV_AUTH = "1";
});
