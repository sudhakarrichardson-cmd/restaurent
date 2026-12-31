// Who sends login codes: LOGIN_CODE_SENDER. Only email is connected today.
// The other three names are reserved so that choosing one is a setting, not
// a rebuild; until one is connected, Core refuses to start with it.
import nodemailer from "nodemailer";
import { ApiError, allowDevAuth } from "./auth.mjs";

export const LOGIN_CODE_SENDERS = ["email", "whatsapp", "msg91", "message_central"];
const CONNECTED = ["email"];

/** The chosen sender, or null when none is set. Throws on a bad setting. */
export function loginCodeSender(env = process.env) {
  const name = (env.LOGIN_CODE_SENDER ?? "").trim().toLowerCase();
  if (!name) return null;
  if (!LOGIN_CODE_SENDERS.includes(name)) {
    throw new Error(`LOGIN_CODE_SENDER must be one of: ${LOGIN_CODE_SENDERS.join(", ")}`);
  }
  if (!CONNECTED.includes(name)) {
    throw new Error(`LOGIN_CODE_SENDER=${name} is not connected yet; use email`);
  }
  const missing = ["SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD", "EMAIL_FROM"]
    .filter((key) => !env[key]);
  if (missing.length) {
    throw new Error(`LOGIN_CODE_SENDER=email also needs ${missing.join(", ")}`);
  }
  return name;
}

/** Codes are shown in the reply only in local test mode with no sender. */
export const showsTestCodes = () => allowDevAuth() && loginCodeSender() === null;

export function normalizeEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(email)) {
    throw new ApiError("VALIDATION_ERROR", "enter a valid email address");
  }
  return email;
}

let transport;
function mailer() {
  const port = Number(process.env.SMTP_PORT ?? 465);
  const local = ["127.0.0.1", "localhost"].includes(process.env.SMTP_HOST);
  transport ??= nodemailer.createTransport({
    host: process.env.SMTP_HOST, port, secure: port === 465,
    // Never send a code or the password in clear text over the network.
    requireTLS: port !== 465 && !local,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD },
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000,
  });
  return transport;
}

export async function sendLoginCode({ email, code, restaurant, minutes }) {
  const name = String(restaurant ?? "").replace(/[\r\n"<>]/g, " ").trim() || "the restaurant";
  try {
    await mailer().sendMail({
      from: process.env.EMAIL_FROM,
      to: { name: "", address: email },
      subject: `Your login code for ${name}`,
      text: [
        `Your login code for ${name} is ${code}`,
        `It works for ${minutes} minutes. Do not share it with anyone.`,
        "",
        `${name} లాగిన్ కోడ్: ${code}`,
        `ఇది ${minutes} నిమిషాలు పనిచేస్తుంది. ఎవరికీ చెప్పకండి.`,
        "",
        "If you did not ask for this code, ignore this email.",
      ].join("\n"),
    });
  } catch (err) {
    // The reason only: never the code or the address.
    console.error(JSON.stringify({ level: "error", msg: "login code email failed",
      reason: err?.code ?? err?.responseCode ?? "unknown" }));
    throw new ApiError("LOGIN_CODE_NOT_SENT",
      "the code could not be emailed; try again in a few minutes", 502);
  }
}
