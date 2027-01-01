# Customer web — Ruchi Counter Shopfront

Dependency-light static SPA (no build step, no npm install) for customer
ordering: browse as guest, OTP to order, no customer app install.
Design: §19 "Ruchi Counter" Shopfront density — warm paper `#FFF8F0`, ink
`#1C1917`, terracotta `#9A3412` (tenant seed colour from config, contrast-
guarded), Noto Sans Telugu fallback stack, FSSAI veg/non-veg marks, ≥48px
touch targets, mobile-first, Telugu/English toggle.

## Run

```bash
# from repo root; Core expected on http://localhost:8787
node apps/web/server.mjs                 # http://localhost:8080/
WEB_PORT=8090 CORE_URL=http://localhost:8787 node apps/web/server.mjs
```

Open a restaurant by slug: `http://localhost:8080/r/<tenantSlug>`
(or `?tenant=<tenantSlug>`; default slug is `demo-dosa-house` (seeded fictional restaurant)). The slug can also be
changed in the footer "Restaurant code" box.

`server.mjs` serves the static files and proxies `/api/*` to `CORE_URL`
(default `http://localhost:8787`) so the browser stays same-origin (no CORS).
`GET /health` returns `{status:"ok", service:"web", coreUrl}`.

## Public website

`/site/<tenantSlug>` (`?lang=te` for Telugu) shows the restaurant's story, menu,
opening hours, address, phone and delivery area, with a link to the shop.
`site.mjs` renders it on the server from `get_tenant_config` and `menu_browse`,
so search engines and link previews can read it and no JavaScript is needed.
Prices and sold-out marks are always the shop's. Not set means not shown.

The owner-only tool `config_update` saves the content. There is no screen for it yet.

| `changes` | Shown as |
|---|---|
| `website.tagline`, `story`, `address` (+ `taglineTe`, `storyTe`, `addressTe`) | Text; an empty line starts a new paragraph. Without Telugu, English shows |
| `website.mapUrl` | "Get directions"; without it, a Google Maps search for the address |
| `website.heroPhotoUrl`, `storyPhotoUrl` | `https://...` or `/photos/<file>` (put the file in `apps/web/photos/`). Without a first photo, the first four dish photos show together, or else a drawn meal |
| `phone` | Call button, on the shop too. Format `+919876543210` |
| `website.morePhones` | More numbers under "Phone" |
| `website.nameTe` | The restaurant's name on the Telugu page |
| `website.dishes` | `[{name, name_te, photo_url}]`. Shown without prices until the menu has dishes. After that only those with a photo; the shop uses the photo for the dish with the same name |
| `modules.website` | `false` switches the website off |

A real restaurant starts as a file in `restaurants/`, which `npm run local:setup`
adds or updates (its fields are the stored, snake_case names). Online ordering
stays off until the file has a `menu` (prices in rupees, meal times, delivery).
The file wins over changes to the name, phone and website each time setup runs.
The menu, hours and delivery details are written once, and then the owner's
changes count.

**`menu.sample`** marks a made-up menu; `restaurants/rkdhaba.json` has one now.
The website and the shop show a "Test page" notice. While it is there, editing
the file and running setup again replaces the menu. To go live, correct the
values, delete the `sample` line and run setup: the notice goes away, and
earlier test orders stay as they were. Do this before the site gets a public address.

Opening hours are the enabled meal sessions. One address per restaurant for
now, also when it has several branches. Heading font: Baloo Tammudu 2
(`fonts/`, SIL Open Font License).

## SAMPLE mode

If the Core API is unreachable on first load, the app automatically falls
back to clearly-labelled **SAMPLE** data (banner + header toggle) so the full
flow can be demoed: menu → cart quote with GST breakup → OTP (dev OTP
`123456`, shown in the dialog) → order → tracking → cancel. Force it with
`?sample=1` or the SAMPLE header button; "Try live" switches back.
No real order is placed in SAMPLE mode.

## What it does

- Header/branding from `get_tenant_config` (name, description, logo, seed
  colour, open/closed, delivery minimum/free-above/radius, call button).
  Closed = banner, menu still browsable, ordering disabled.
- Session tabs (breakfast/lunch/dinner/snacks, only enabled ones, current
  session pre-selected), veg/non-veg filter, search, category chips.
- Menu cards: veg/non-veg mark, price (variants show "from"), sold-out state,
  in-place qty stepper; variants/add-ons in a customise sheet.
- Cart drawer: line steppers, `cart_quote` bill with GST (CGST/SGST/IGST as
  returned, included/excluded wording), delivery charge/FREE, free-delivery
  progress, minimum-order note.
- Checkout: delivery/pickup, ASAP or scheduled slot picker (date chips +
  slot grid, full/closed slots disabled) via `get_available_slots`,
  landmark-first address, cash/UPI on delivery or at counter.
- OTP login only to order (`/api/auth/otp/request|verify`, dev OTP shown when
  the API returns one); token kept in `localStorage` per tenant.
- `order_place` with one idempotency key per checkout (reused on retry of the
  same payload, regenerated when cart/orderType/slot changes).
- Tracking: status stepper, 10s polling with "Updated just now /
  Reconnecting…" states, cancel request via `order_cancel_request`.
- API errors are shown plainly (envelope `error.message`).

## API contract (aligned with `services/core-mcp/src/tools.mjs`)

All shapes live in `core-api.js` (payload builders + normalisers + client),
shared by `app.js` and the smoke test. Canonical backend camelCase at the
tool boundary; nested public-config JSON and the quote snapshot keep their
snake_case keys. Requests: `POST /api/tools/:tool` JSON,
`Authorization: Bearer <token>` when logged in, envelope
`{ok, data, error:{code,message}}`.

| Tool | Sent | Read |
|---|---|---|
| `get_tenant_config` | `{tenantSlug}` | `{branchId, branches:[{id,name,status}], public:{name, branding:{logo_url,primary_color}, order_types:["delivery","takeaway"], payment_methods, modules:{scheduled_orders}, gst:{enabled,prices_include_tax}, delivery:{radius_km,free_above_paise,bands:[{charge_paise}]}, minimum_order_paise, prep_minutes}}` |
| `menu_browse` | `{tenantSlug, session}` | `{sessions:[{name,startsAt,endsAt,isEnabled}], items:[{id,name,category,isVeg,pricePaise,isAvailable,sessions,variants/addons:[{id,name,pricePaise,isAvailable}]}]}` (grouped by `category` client-side; session tabs from `sessions`) |
| `cart_quote` | `{tenantSlug, branchId?, lines:[{itemId,variantId?,addonIds?,qty}], orderType}` | `{orderType, quote:{merchandise_total_paise, discount:{amount_paise}, delivery:{total_paise,free_delivery_applied}\|null, cgst/sgst/igst/tax_total_paise, grand_total_paise, gst_enabled, prices_include_tax}, lines}` |
| `get_available_slots` | `{tenantSlug, branchId?}` (no date input) | `{branchId, slots:[{id,session,startsAt,endsAt,capacity,bookedCount,remaining,isBookable}]}` — filtered to the selected date chip client-side; `isBookable` honoured as returned |
| `order_place` | `{lines, orderType, paymentMethod, address?{line1,landmark,city,pincode}, customerName, slotId?, idempotencyKey, channel:"web"}` | orderSummary `{orderId, orderNumber, state, orderType, paymentMethod, totalPaise, collectAmountPaise, scheduledFor, items:[{name,variantName,addons:[{name}],qty,lineTotalPaise,note}]}` |
| `order_status` / `order_cancel_request` | `{orderId}` | orderSummary (+ `statusHistory`, `payments` on status) |
| OTP | `POST /api/auth/otp/request {phone, tenantSlug}` → `{sent, phone, tenantSlug, expiresInMinutes, devOtp?}`; `POST /api/auth/otp/verify {phone, tenantSlug, code}` → `{token, expiresAt, role, tenantSlug, branchId, actorId, customerId}` | field is `code`, never `otp`; no customer object is returned |

`orderType` is `"delivery" | "takeaway"` (UI "Pickup"). `paymentMethod` is
one of the enabled values in `public.payment_methods`:
`cash_on_delivery` / `upi_on_delivery` for delivery, `pay_at_counter` for
takeaway (cash or UPI); choices whose method is not enabled are disabled in
the UI and never submitted. Kitchen note rides on the first cart line
(`lines[].note`). Money is integer paise in every backend field.

## Files

- `index.html` — shell, dialogs (cart drawer, customise sheet, OTP)
- `styles.css` — Ruchi Counter tokens/components
- `app.js` — state, rendering, i18n (en/te)
- `core-api.js` — backend payload builders, response normalisers, API client
- `sample-data.js` — SAMPLE-mode tool/auth implementation (same shapes as Core)
- `site.mjs`, `site-picture.mjs`, `site.css` — public website
- `brand.js` — readable colours from the restaurant's own colour
- `server.mjs` — static server + `/api` proxy (`CORE_URL`, `WEB_PORT`)
- `smoke.test.mjs`, `site.test.mjs` — zero-dependency tests

## Test

```bash
node --test apps/web/smoke.test.mjs
```

Covers: shell/assets/tenant route/health, proxy body + Authorization +
envelope passthrough, 502 envelope when Core is down, path-traversal guard,
the SAMPLE flow in backend shapes, and live-core fixtures through a mock
fetch asserting the exact OTP-verify (`code`), `cart_quote`
(`lines`/`orderType`) and `order_place` (`paymentMethod`, address,
`customerName`, `slotId`) payloads plus `public.*` config, nested
`quote.*_paise`, slot `isBookable`/date filtering.
