// Signed calls to Core's channel API. The gateway's only way to Core.
import { createHmac } from "node:crypto";

export function connectChannel({ coreUrl, secret, fetch: f = fetch }) {
  const call = (action) => async (input) => {
    const raw = JSON.stringify(input);
    const at = Math.floor(Date.now() / 1000);
    const res = await f(new URL(`/channel/${action}`, coreUrl), {
      method: "POST", body: raw, signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/json", "x-chat-timestamp": String(at),
        "x-chat-signature": `sha256=${createHmac("sha256", secret).update(`${at}.${action}.${raw}`).digest("hex")}` },
    });
    const body = await res.json();
    if (!body.ok) throw Object.assign(new Error(body.error?.message ?? "core error"), { code: body.error?.code, status: res.status });
    return body.data;
  };
  return { inbound: call("inbound"), reply: call("reply"), outbox: call("outbox"), sent: call("sent") };
}
