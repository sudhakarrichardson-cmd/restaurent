// Gateway Phase 0 hello stub. No webhooks, no provider keys — by design.
console.log(JSON.stringify({
  ts: new Date().toISOString(), level: "info", service: "gateway",
  msg: "phase-0 hello: WhatsApp/Telegram webhooks arrive in Phase 2; transport only, no table writes",
}));
