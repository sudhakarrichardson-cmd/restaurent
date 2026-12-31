// The payment company behind online payment.
//
// None is connected: that needs an account and KYC, which are the owner's
// decision. For the local demo there is a stand-in that behaves like one: it
// opens a payment, and later sends a signed message about it. It exists only
// with ALLOW_DEV_AUTH=1, so it can never take an order for free on a server.
//
// A real one is a new object with the same four functions:
//   open({ attemptId, amountPaise, orderNumber })  -> { ref, checkout }
//   refund({ partId, paymentRef, amountPaise })    -> { ref, message? }
//     partId is the idempotency key: asking twice must refund once.
//   read(headers, rawBody) -> { eventId, kind, ref, paymentRef, amountPaise, failure }
//     must check the signature over the raw body, and throw when it is wrong.
//     kind: payment_paid | payment_failed | refund_done | refund_failed
//   name, testMode
import { createHmac, randomUUID } from "node:crypto";
import { ApiError, allowDevAuth, safeEqualHex } from "./auth.mjs";

const secret = () => process.env.PAYMENT_WEBHOOK_SECRET || "dev-only-payment-secret-change-me";
const sign = (rawBody) => createHmac("sha256", secret()).update(rawBody).digest("hex");

export const standIn = {
  name: "standin",
  testMode: true,
  async open({ attemptId }) {
    return { ref: `test_order_${attemptId}`, checkout: { type: "standin" } };
  },
  async refund({ partId }) {
    // A test payment that should fail to refund: PAYMENT_STANDIN_REFUND=fail.
    const failed = process.env.PAYMENT_STANDIN_REFUND === "fail";
    return { ref: `test_refund_${partId}`, message: this.message({
      kind: failed ? "refund_failed" : "refund_done", ref: partId,
      ...(failed ? { failure: "test refusal" } : {}) }) };
  },
  read(headers, rawBody) {
    if (!safeEqualHex(String(headers["x-payment-signature"] ?? ""), sign(rawBody))) {
      throw new ApiError("UNAUTHENTICATED", "invalid payment signature", 401);
    }
    return JSON.parse(rawBody);
  },
  /** What the payment company would send. */
  message(event) {
    const rawBody = JSON.stringify({ eventId: `test_event_${randomUUID()}`, ...event });
    return { headers: { "x-payment-signature": sign(rawBody) }, rawBody };
  },
};

export function paymentProvider() {
  const wanted = process.env.PAYMENT_PROVIDER || (allowDevAuth() ? "standin" : "");
  if (!wanted || wanted === "off") return null;
  if (wanted === "standin" && allowDevAuth()) return standIn;
  throw new Error(`PAYMENT_PROVIDER=${wanted} is not available; no payment company is connected yet`);
}
