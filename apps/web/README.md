# Customer web (+ minimal owner web later)

Customers browse as guests and OTP to order (D9); no customer app install.
Shopfront density of Ruchi Counter (§19): tenant logo/seed colour, food
first, Telugu + English. Full owner console is deferred (D19) — owner web,
if any in v1, is minimal config/reports pages on this same stack.

**Phase 0 status:** static hello page only, zero dependencies. Target stack
(ADR 0001): React + TypeScript + Vite SPA/PWA, talking to core-mcp over
HTTPS; public menu via RLS-guarded public views / MCP read tools, never
cost fields. Framework pinning happens at Phase 0 exit with the rest of the
toolchain; nothing here pretends to be that app yet.

Run it:

```bash
node apps/web/server.mjs            # http://localhost:8080/
# or, equivalently:
python3 -m http.server 8080 --directory apps/web
```
