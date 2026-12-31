// Stand-ins for the staff app test on an emulator (apps/android/integration_test):
// a mail server on 2525 that never sends anything on, and a small HTTP server
// on 8790 that hands out login codes, takes pictures of the emulator with adb
// and keeps printed tickets. Test computers only.
//   node scripts/phone-test-helper.mjs <results folder>
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createMailServer } from "node:net";
import { join } from "node:path";

const out = process.argv[2] ?? "phone-test-results";
mkdirSync(out, { recursive: true });
const codes = new Map(); // address -> codes not yet handed out
let mails = 0;

createMailServer((socket) => {
  let body = null, to = "", buffer = "";
  socket.on("error", () => {});
  socket.write("220 test\r\n");
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf("\r\n")) >= 0;) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (body) {
        if (line !== ".") { body.push(line); continue; }
        const raw = body.join("\n").replace(/=\n/g, "");
        const encoded = /base64\n\n([\s\S]+)/.exec(raw);
        const text = encoded ? Buffer.from(encoded[1], "base64").toString() : raw;
        const code = /\b\d{6}\b/.exec(text.slice(text.indexOf("\n\n")))?.[0];
        codes.set(to, [...(codes.get(to) ?? []), code]);
        mails++;
        writeFileSync(join(out, "last-email.txt"), raw);
        body = null;
        socket.write("250 ok\r\n");
      } else if (/^EHLO/i.test(line)) socket.write("250-test\r\n250 AUTH PLAIN\r\n");
      else if (/^AUTH/i.test(line)) socket.write("235 ok\r\n");
      else if (/^RCPT/i.test(line)) { to = /<(.+)>/.exec(line)[1]; socket.write("250 ok\r\n"); }
      else if (/^DATA/i.test(line)) { body = []; socket.write("354 go\r\n"); }
      else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
      else socket.write("250 ok\r\n");
    }
  });
}).listen(2525, "127.0.0.1");

const safe = (name) => (name ?? "x").replace(/[^a-z0-9-]/gi, "-").slice(0, 80);
createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  let body = "";
  for await (const chunk of req) body += chunk;
  const reply = (data) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(data)); };
  if (url.pathname === "/code") {
    const until = Date.now() + Number(url.searchParams.get("wait") ?? 10000);
    const list = () => codes.get(url.searchParams.get("to")) ?? [];
    while (!list().length && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    return reply({ code: list().shift() ?? null, mails });
  }
  if (url.pathname === "/shot") {
    return execFile("adb", ["exec-out", "screencap", "-p"], { encoding: "buffer", maxBuffer: 5e7 },
      (err, png) => {
        if (!err) writeFileSync(join(out, `${safe(url.searchParams.get("name"))}.png`), png);
        reply({ ok: !err });
      });
  }
  if (url.pathname === "/ticket") {
    writeFileSync(join(out, `${safe(url.searchParams.get("name"))}.txt`), body);
    return reply({ ok: true });
  }
  if (url.pathname === "/result") {
    appendFileSync(join(out, "results.jsonl"), `${body}\n`);
    console.log(body);
    return reply({ ok: true });
  }
  res.statusCode = 404;
  reply({});
}).listen(8790, () => console.log("phone test helper ready"));
