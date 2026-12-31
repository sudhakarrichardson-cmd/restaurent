-- ============================================================================
-- PlotFarms-Restaurent — 0002_vertical_slice.sql
-- Vertical slice ("one restaurant, web order -> kitchen -> bill", design
-- §18.11) tables on top of the 0001 spine: menu sessions/items detail,
-- variants/addons, slots, order snapshot/status history, customer
-- addresses, OTP challenges, device credentials, idempotency keys.
--
-- Same security model as 0001: Core connects as restricted `restaurent_core`
-- (NOBYPASSRLS), sets app.* claims per transaction (SET LOCAL), RLS
-- enabled + FORCED on every table, no grants to anon/authenticated/PUBLIC,
-- no DELETE for restaurent_core. Chef stays price-free (chef_kot_view from 0001,
-- extended here with variant/addon snapshot text only — still no price
-- columns), delivery assigned-only (delivery_assigned_view), item_cost
-- owner-only (0001, unchanged).
--
-- Narrow SECURITY DEFINER functions (owner: NOLOGIN restaurent_definer) cover the
-- writes RLS cannot express safely:
--   * restaurent_app.reserve_slot / restaurent_app.release_slot — atomic slot capacity counter
--     (customer/guest-facing order_place must not hold UPDATE on slot).
--   * restaurent_app.apply_payment_state — delivery rider recording a collection
--     updates payment_state/collect_amount only, on assigned orders only.
--   * restaurent_app.resolve_membership_by_phone / restaurent_app.resolve_customer_by_phone —
--     OTP verify (preauth) resolves identity by phone+tenant, returning
--     only the binding fields Core needs; no table SELECT for preauth.
-- Money is integer paise (bigint). No real secrets in this file.
-- Idempotent-ish on a disposable dev DB like 0001 (IF NOT EXISTS /
-- DROP POLICY IF EXISTS / CREATE OR REPLACE). Apply after 0001.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- Extend 0001 tables for the slice (additive columns only).
-- ----------------------------------------------------------------------------
ALTER TABLE restaurent.menu_item
  ADD COLUMN IF NOT EXISTS category text,
  ADD COLUMN IF NOT EXISTS gst_rate_bp integer NOT NULL DEFAULT 500
    CHECK (gst_rate_bp BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS hsn_sac text,
  ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;

ALTER TABLE restaurent.customer
  ADD COLUMN IF NOT EXISTS user_id uuid;  -- auth identity once OTP-bound

-- Human order number: global sequence (display only; uniqueness per tenant
-- enforced below). Starts at 1001 so demo bills read R-1001, R-1002, ...
CREATE SEQUENCE IF NOT EXISTS restaurent.order_number_seq START WITH 1001;
GRANT USAGE ON SEQUENCE restaurent.order_number_seq TO restaurent_core;
REVOKE ALL ON SEQUENCE restaurent.order_number_seq FROM PUBLIC;
REVOKE ALL ON SEQUENCE restaurent.order_number_seq FROM anon;
REVOKE ALL ON SEQUENCE restaurent.order_number_seq FROM authenticated;

ALTER TABLE restaurent.orders
  ADD COLUMN IF NOT EXISTS order_number bigint
    NOT NULL DEFAULT nextval('restaurent.order_number_seq'),
  ADD COLUMN IF NOT EXISTS slot_id uuid,
  ADD COLUMN IF NOT EXISTS payment_method text
    CHECK (payment_method IS NULL
           OR payment_method IN ('cash_on_delivery','upi_on_delivery',
                                 'online_now','pay_at_counter')),
  ADD COLUMN IF NOT EXISTS quote_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS address_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS customer_name_snapshot text,
  ADD COLUMN IF NOT EXISTS idempotency_key text,
  ADD COLUMN IF NOT EXISTS cancel_reason text,
  ADD COLUMN IF NOT EXISTS accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS orders_tenant_number_uidx
  ON restaurent.orders (tenant_id, order_number);
-- One order per (tenant, customer, idempotency key): the DB backstop behind
-- Core's idempotency_record replay (duplicate submit = same order).
CREATE UNIQUE INDEX IF NOT EXISTS orders_idempotency_uidx
  ON restaurent.orders (tenant_id, customer_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND customer_id IS NOT NULL;

ALTER TABLE restaurent.order_item
  ADD COLUMN IF NOT EXISTS variant_id uuid,
  ADD COLUMN IF NOT EXISTS variant_name_snapshot text,
  ADD COLUMN IF NOT EXISTS addons_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS gst_rate_bp integer NOT NULL DEFAULT 500
    CHECK (gst_rate_bp BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS line_total_paise bigint NOT NULL DEFAULT 0
    CHECK (line_total_paise >= 0),
  ADD COLUMN IF NOT EXISTS taxable_paise bigint NOT NULL DEFAULT 0
    CHECK (taxable_paise >= 0),
  ADD COLUMN IF NOT EXISTS tax_paise bigint NOT NULL DEFAULT 0
    CHECK (tax_paise >= 0);

ALTER TABLE restaurent.payment
  ADD COLUMN IF NOT EXISTS recorded_by uuid,  -- membership id (staff/rider)
  ADD COLUMN IF NOT EXISTS reference text;     -- UPI ref etc, never a secret

-- ============================================================================
-- Menu structure: sessions, item<->session, variants, addons.
-- Selling prices only; bought price stays in item_cost (owner-only, 0001).
-- ============================================================================
CREATE TABLE IF NOT EXISTS restaurent.menu_session (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id   uuid,
  name        text NOT NULL CHECK (name IN ('breakfast','lunch','snacks','dinner')),
  starts_at   time NOT NULL,
  ends_at     time NOT NULL,
  is_enabled  boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS menu_session_tenant_idx
  ON restaurent.menu_session (tenant_id, is_enabled);

CREATE TABLE IF NOT EXISTS restaurent.menu_item_session (
  tenant_id    uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  menu_item_id uuid NOT NULL,
  session_id   uuid NOT NULL,
  PRIMARY KEY (tenant_id, menu_item_id, session_id),
  FOREIGN KEY (tenant_id, menu_item_id) REFERENCES restaurent.menu_item (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES restaurent.menu_session (tenant_id, id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS restaurent.menu_variant (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  menu_item_id  uuid NOT NULL,
  name          text NOT NULL,
  price_paise   bigint NOT NULL CHECK (price_paise >= 0),  -- absolute price
  is_available  boolean NOT NULL DEFAULT true,
  sort_order    integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, menu_item_id) REFERENCES restaurent.menu_item (tenant_id, id)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS menu_variant_item_idx
  ON restaurent.menu_variant (tenant_id, menu_item_id);

CREATE TABLE IF NOT EXISTS restaurent.menu_addon (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  menu_item_id  uuid,  -- NULL = tenant-wide addon
  name          text NOT NULL,
  price_paise   bigint NOT NULL CHECK (price_paise >= 0),  -- added per unit
  is_available  boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, menu_item_id) REFERENCES restaurent.menu_item (tenant_id, id)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS menu_addon_item_idx
  ON restaurent.menu_addon (tenant_id, menu_item_id);

-- ============================================================================
-- Scheduled slots. booked_count is the capacity counter; only the definer
-- functions below mutate it (restaurent_core has no UPDATE grant on slot).
-- ============================================================================
CREATE TABLE IF NOT EXISTS restaurent.slot (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id     uuid NOT NULL,
  session_id    uuid,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  capacity      integer NOT NULL CHECK (capacity >= 0),
  booked_count  integer NOT NULL DEFAULT 0 CHECK (booked_count >= 0),
  cutoff_minutes integer NOT NULL DEFAULT 30 CHECK (cutoff_minutes >= 0),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK (booked_count <= capacity),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES restaurent.menu_session (tenant_id, id)
    ON DELETE SET NULL (session_id)
);
CREATE INDEX IF NOT EXISTS slot_tenant_branch_time_idx
  ON restaurent.slot (tenant_id, branch_id, starts_at);

-- orders.slot_id composite FK (added now that slot exists).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_slot_fk') THEN
    ALTER TABLE restaurent.orders
      ADD CONSTRAINT orders_slot_fk
      FOREIGN KEY (tenant_id, slot_id) REFERENCES restaurent.slot (tenant_id, id)
      ON DELETE SET NULL (slot_id);
  END IF;
END $$;

-- ============================================================================
-- Order status history (polling + audit trail for the customer timeline).
-- ============================================================================
CREATE TABLE IF NOT EXISTS restaurent.order_status_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id   uuid NOT NULL,
  order_id    uuid NOT NULL,
  customer_id uuid,
  state       text NOT NULL,
  actor_role  text,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, branch_id, order_id)
    REFERENCES restaurent.orders (tenant_id, branch_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, customer_id) REFERENCES restaurent.customer (tenant_id, id)
    ON DELETE SET NULL (customer_id)
);
CREATE INDEX IF NOT EXISTS order_status_history_order_idx
  ON restaurent.order_status_history (tenant_id, order_id, created_at);

-- ============================================================================
-- Customer addresses (saved; order keeps its own snapshot).
-- ============================================================================
CREATE TABLE IF NOT EXISTS restaurent.customer_address (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  label       text,
  line1       text NOT NULL,
  line2       text,
  city        text,
  pincode     text,
  landmark    text,
  distance_km numeric(6,2) CHECK (distance_km IS NULL OR distance_km >= 0),
  is_default  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES restaurent.customer (tenant_id, id)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS customer_address_customer_idx
  ON restaurent.customer_address (tenant_id, customer_id);

-- ============================================================================
-- OTP challenges. Code stored only as HMAC (pepper server-side, like
-- activation codes). Preauth access is bound to tenant + phone claims.
-- ============================================================================
CREATE TABLE IF NOT EXISTS restaurent.otp_challenge (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  phone_e164  text NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  purpose     text NOT NULL DEFAULT 'login'
              CHECK (purpose IN ('login','activation','invite')),
  code_hmac   text NOT NULL,
  attempts    integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS otp_challenge_lookup_idx
  ON restaurent.otp_challenge (tenant_id, phone_e164, created_at DESC);

-- ============================================================================
-- Device credentials (activation binds a device installation to a
-- membership; credential stored only as HMAC, revocable).
-- ============================================================================
CREATE TABLE IF NOT EXISTS restaurent.device_credential (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id             uuid,
  membership_id         uuid NOT NULL,
  device_installation_id text NOT NULL,
  credential_hmac       text NOT NULL,
  status                text NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active','revoked')),
  last_seen_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  revoked_at            timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, membership_id, device_installation_id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES restaurent.membership (tenant_id, id)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS device_credential_member_idx
  ON restaurent.device_credential (tenant_id, membership_id, status);

-- ============================================================================
-- Idempotency records: one row per (tenant, actor, key); response replayed
-- for duplicate submits. request_hash detects key reuse with a new payload.
-- ============================================================================
CREATE TABLE IF NOT EXISTS restaurent.idempotency_record (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  actor_key     text NOT NULL,  -- customer_id or membership_id as text
  idempotency_key text NOT NULL,
  tool          text NOT NULL,
  request_hash  text NOT NULL,
  response      jsonb,
  order_id      uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, actor_key, idempotency_key),
  FOREIGN KEY (tenant_id, order_id) REFERENCES restaurent.orders (tenant_id, id)
    ON DELETE SET NULL (order_id)
);

-- ============================================================================
-- RLS enable + force, grants (restaurent_core only, no DELETE), policies.
-- ============================================================================
ALTER TABLE restaurent.menu_session         ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.menu_session         FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.menu_item_session    ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.menu_item_session    FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.menu_variant         ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.menu_variant         FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.menu_addon           ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.menu_addon           FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.slot                 ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.slot                 FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.order_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.order_status_history FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.customer_address     ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.customer_address     FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.otp_challenge        ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.otp_challenge        FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.device_credential    ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.device_credential    FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.idempotency_record   ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.idempotency_record   FORCE  ROW LEVEL SECURITY;

REVOKE ALL ON restaurent.menu_session, restaurent.menu_item_session, restaurent.menu_variant,
  restaurent.menu_addon, restaurent.slot, restaurent.order_status_history,
  restaurent.customer_address, restaurent.otp_challenge, restaurent.device_credential,
  restaurent.idempotency_record FROM PUBLIC;
REVOKE ALL ON restaurent.menu_session, restaurent.menu_item_session, restaurent.menu_variant,
  restaurent.menu_addon, restaurent.slot, restaurent.order_status_history,
  restaurent.customer_address, restaurent.otp_challenge, restaurent.device_credential,
  restaurent.idempotency_record FROM anon;
REVOKE ALL ON restaurent.menu_session, restaurent.menu_item_session, restaurent.menu_variant,
  restaurent.menu_addon, restaurent.slot, restaurent.order_status_history,
  restaurent.customer_address, restaurent.otp_challenge, restaurent.device_credential,
  restaurent.idempotency_record FROM authenticated;

GRANT SELECT, INSERT, UPDATE ON restaurent.menu_session         TO restaurent_core;
GRANT SELECT, INSERT, UPDATE ON restaurent.menu_item_session    TO restaurent_core;
GRANT SELECT, INSERT, UPDATE ON restaurent.menu_variant         TO restaurent_core;
GRANT SELECT, INSERT, UPDATE ON restaurent.menu_addon           TO restaurent_core;
GRANT SELECT, INSERT         ON restaurent.slot                 TO restaurent_core; -- booked_count via definer only
GRANT SELECT, INSERT         ON restaurent.order_status_history TO restaurent_core; -- append-only
GRANT SELECT, INSERT, UPDATE ON restaurent.customer_address     TO restaurent_core;
GRANT SELECT, INSERT, UPDATE ON restaurent.otp_challenge        TO restaurent_core;
GRANT SELECT, INSERT, UPDATE ON restaurent.device_credential    TO restaurent_core;
GRANT SELECT, INSERT, UPDATE ON restaurent.idempotency_record   TO restaurent_core;

-- restaurent_definer: only what the definer functions touch.
GRANT SELECT, UPDATE ON restaurent.slot                 TO restaurent_definer;
GRANT SELECT ON restaurent.membership                   TO restaurent_definer; -- phone resolver
GRANT SELECT ON restaurent.customer                     TO restaurent_definer; -- phone resolver
-- (orders SELECT/UPDATE already granted in 0001)

-- Menu structure: readable by everyone except chef/delivery base tables
-- (chef stays price-free; variant/addon prices are selling prices).
-- Writes owner/manager (menu_item_create/update tools are owner-gated in
-- Core; manager kept consistent with 0001 menu_item policy).
DROP POLICY IF EXISTS menu_session_select ON restaurent.menu_session;
CREATE POLICY menu_session_select ON restaurent.menu_session FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND restaurent_app.role() IN ('owner','manager','cashier','customer','guest'));
DROP POLICY IF EXISTS menu_session_insert ON restaurent.menu_session;
CREATE POLICY menu_session_insert ON restaurent.menu_session FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));
DROP POLICY IF EXISTS menu_session_update ON restaurent.menu_session;
CREATE POLICY menu_session_update ON restaurent.menu_session FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));

DROP POLICY IF EXISTS menu_item_session_select ON restaurent.menu_item_session;
CREATE POLICY menu_item_session_select ON restaurent.menu_item_session FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND restaurent_app.role() IN ('owner','manager','cashier','customer','guest'));
DROP POLICY IF EXISTS menu_item_session_insert ON restaurent.menu_item_session;
CREATE POLICY menu_item_session_insert ON restaurent.menu_item_session FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));
DROP POLICY IF EXISTS menu_item_session_update ON restaurent.menu_item_session;
CREATE POLICY menu_item_session_update ON restaurent.menu_item_session FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));

DROP POLICY IF EXISTS menu_variant_select ON restaurent.menu_variant;
CREATE POLICY menu_variant_select ON restaurent.menu_variant FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND restaurent_app.role() IN ('owner','manager','cashier','customer','guest'));
DROP POLICY IF EXISTS menu_variant_insert ON restaurent.menu_variant;
CREATE POLICY menu_variant_insert ON restaurent.menu_variant FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));
DROP POLICY IF EXISTS menu_variant_update ON restaurent.menu_variant;
CREATE POLICY menu_variant_update ON restaurent.menu_variant FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));

DROP POLICY IF EXISTS menu_addon_select ON restaurent.menu_addon;
CREATE POLICY menu_addon_select ON restaurent.menu_addon FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND restaurent_app.role() IN ('owner','manager','cashier','customer','guest'));
DROP POLICY IF EXISTS menu_addon_insert ON restaurent.menu_addon;
CREATE POLICY menu_addon_insert ON restaurent.menu_addon FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));
DROP POLICY IF EXISTS menu_addon_update ON restaurent.menu_addon;
CREATE POLICY menu_addon_update ON restaurent.menu_addon FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));

-- Slot: capacity visible to ordering audiences; create owner/manager;
-- booked_count changes ONLY via restaurent_app.reserve_slot/release_slot (definer).
DROP POLICY IF EXISTS slot_select ON restaurent.slot;
CREATE POLICY slot_select ON restaurent.slot FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND restaurent_app.role() IN ('owner','manager','cashier','chef','delivery','customer','guest'));
DROP POLICY IF EXISTS slot_insert ON restaurent.slot;
CREATE POLICY slot_insert ON restaurent.slot FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));
-- No UPDATE policy for restaurent_core on slot (definer functions only).

DROP POLICY IF EXISTS slot_definer_select ON restaurent.slot;
CREATE POLICY slot_definer_select ON restaurent.slot FOR SELECT TO restaurent_definer
  USING (true);
DROP POLICY IF EXISTS slot_definer_update ON restaurent.slot;
CREATE POLICY slot_definer_update ON restaurent.slot FOR UPDATE TO restaurent_definer
  USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS membership_definer_select ON restaurent.membership;
CREATE POLICY membership_definer_select ON restaurent.membership FOR SELECT TO restaurent_definer
  USING (true); -- phone resolver returns binding fields for exact match only
DROP POLICY IF EXISTS customer_definer_select ON restaurent.customer;
CREATE POLICY customer_definer_select ON restaurent.customer FOR SELECT TO restaurent_definer
  USING (true); -- phone resolver returns binding fields for exact match only

-- Status history: staff branch / customer own read; any resolved actor in
-- tenant appends (actor_role must match the claim, like audit_log).
DROP POLICY IF EXISTS order_status_history_select ON restaurent.order_status_history;
CREATE POLICY order_status_history_select ON restaurent.order_status_history FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND ((restaurent_app.role() IN ('owner','manager','cashier') AND restaurent_app.branch_ok(branch_id))
              OR (restaurent_app.role() = 'customer'
                  AND (customer_id = restaurent_app.customer_id()
                       -- chef/delivery append history without knowing the
                       -- customer id; visibility follows order ownership
                       OR EXISTS (SELECT 1 FROM restaurent.orders o
                                   WHERE o.id = order_status_history.order_id
                                     AND o.customer_id = restaurent_app.customer_id())))));
DROP POLICY IF EXISTS order_status_history_insert ON restaurent.order_status_history;
CREATE POLICY order_status_history_insert ON restaurent.order_status_history FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id()
              AND restaurent_app.role() IN ('owner','manager','cashier','chef','delivery','customer','system')
              AND actor_role IS NOT DISTINCT FROM restaurent_app.role());

-- Payment visibility fix: rider-recorded collections carry customer_id
-- NULL (delivery never learns it), so customer read follows order
-- ownership as well as the denormalised customer_id (replaces 0001 policy).
DROP POLICY IF EXISTS payment_select ON restaurent.payment;
CREATE POLICY payment_select ON restaurent.payment FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND ((restaurent_app.role() IN ('owner','manager','cashier') AND restaurent_app.branch_ok(branch_id))
              OR (restaurent_app.role() = 'customer'
                  AND (customer_id = restaurent_app.customer_id()
                       OR EXISTS (SELECT 1 FROM restaurent.orders o
                                   WHERE o.id = payment.order_id
                                     AND o.customer_id = restaurent_app.customer_id())))
              OR (restaurent_app.role() = 'delivery' AND assigned_actor_id = restaurent_app.actor_id())));

-- Customer addresses: customer own, owner tenant-wide.
DROP POLICY IF EXISTS customer_address_select ON restaurent.customer_address;
CREATE POLICY customer_address_select ON restaurent.customer_address FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND (restaurent_app.role() = 'owner'
              OR (restaurent_app.role() = 'customer' AND customer_id = restaurent_app.customer_id())));
DROP POLICY IF EXISTS customer_address_insert ON restaurent.customer_address;
CREATE POLICY customer_address_insert ON restaurent.customer_address FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id()
              AND (restaurent_app.role() = 'owner'
                   OR (restaurent_app.role() = 'customer' AND customer_id = restaurent_app.customer_id())));
DROP POLICY IF EXISTS customer_address_update ON restaurent.customer_address;
CREATE POLICY customer_address_update ON restaurent.customer_address FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND (restaurent_app.role() = 'owner'
              OR (restaurent_app.role() = 'customer' AND customer_id = restaurent_app.customer_id())))
  WITH CHECK (tenant_id = restaurent_app.tenant_id()
              AND (restaurent_app.role() = 'owner'
                   OR (restaurent_app.role() = 'customer' AND customer_id = restaurent_app.customer_id())));

-- OTP: preauth bound to tenant + phone claims (Core sets app.phone_e164
-- from the request it is serving; a preauth transaction can only ever see
-- challenges for that one phone in that one tenant).
DROP POLICY IF EXISTS otp_challenge_select ON restaurent.otp_challenge;
CREATE POLICY otp_challenge_select ON restaurent.otp_challenge FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'preauth'
         AND phone_e164 = restaurent_app.claim_text('app.phone_e164'));
DROP POLICY IF EXISTS otp_challenge_insert ON restaurent.otp_challenge;
CREATE POLICY otp_challenge_insert ON restaurent.otp_challenge FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'preauth'
              AND phone_e164 = restaurent_app.claim_text('app.phone_e164'));
DROP POLICY IF EXISTS otp_challenge_update ON restaurent.otp_challenge;
CREATE POLICY otp_challenge_update ON restaurent.otp_challenge FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'preauth'
         AND phone_e164 = restaurent_app.claim_text('app.phone_e164'))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'preauth'
              AND phone_e164 = restaurent_app.claim_text('app.phone_e164'));

-- Device credentials: activation creates own (actor claim = new membership),
-- member reads/touches own, owner tenant-wide (revoke).
DROP POLICY IF EXISTS device_credential_select ON restaurent.device_credential;
CREATE POLICY device_credential_select ON restaurent.device_credential FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND (restaurent_app.role() = 'owner' OR membership_id = restaurent_app.actor_id()));
DROP POLICY IF EXISTS device_credential_insert ON restaurent.device_credential;
CREATE POLICY device_credential_insert ON restaurent.device_credential FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id()
              AND ((restaurent_app.role() = 'activation' AND membership_id = restaurent_app.actor_id())
                   OR restaurent_app.role() = 'owner'
                   OR membership_id = restaurent_app.actor_id()));
DROP POLICY IF EXISTS device_credential_update ON restaurent.device_credential;
CREATE POLICY device_credential_update ON restaurent.device_credential FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND (restaurent_app.role() = 'owner' OR membership_id = restaurent_app.actor_id()))
  WITH CHECK (tenant_id = restaurent_app.tenant_id()
              AND (restaurent_app.role() = 'owner' OR membership_id = restaurent_app.actor_id()));

-- Idempotency: actor-bound (actor_key must equal the actor/customer claim).
DROP POLICY IF EXISTS idempotency_record_select ON restaurent.idempotency_record;
CREATE POLICY idempotency_record_select ON restaurent.idempotency_record FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND actor_key = coalesce(restaurent_app.actor_id()::text, restaurent_app.customer_id()::text));
DROP POLICY IF EXISTS idempotency_record_insert ON restaurent.idempotency_record;
CREATE POLICY idempotency_record_insert ON restaurent.idempotency_record FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id()
              AND actor_key = coalesce(restaurent_app.actor_id()::text, restaurent_app.customer_id()::text));
DROP POLICY IF EXISTS idempotency_record_update ON restaurent.idempotency_record;
CREATE POLICY idempotency_record_update ON restaurent.idempotency_record FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND actor_key = coalesce(restaurent_app.actor_id()::text, restaurent_app.customer_id()::text))
  WITH CHECK (tenant_id = restaurent_app.tenant_id()
              AND actor_key = coalesce(restaurent_app.actor_id()::text, restaurent_app.customer_id()::text));

-- ============================================================================
-- Chef KOT view: extend 0001 with variant/addon snapshot text + order
-- number. Still NO price/cost/total/collect/phone/address columns.
-- (DROP+CREATE: CREATE OR REPLACE cannot change the column list.)
-- ============================================================================
DROP VIEW IF EXISTS restaurent.chef_kot_view;
CREATE VIEW restaurent.chef_kot_view WITH (security_barrier = true) AS
SELECT o.id AS order_id, o.tenant_id, o.branch_id, o.order_number,
       o.order_type, o.state, o.scheduled_for, o.created_at,
       oi.id AS order_item_id, oi.item_name_snapshot,
       oi.variant_name_snapshot, oi.addons_snapshot, oi.qty, oi.notes
FROM restaurent.orders o
JOIN restaurent.order_item oi ON oi.order_id = o.id AND oi.tenant_id = o.tenant_id
WHERE o.tenant_id = restaurent_app.tenant_id()
  AND restaurent_app.role() IN ('chef','owner','manager','cashier')
  AND restaurent_app.branch_ok(o.branch_id)
  AND o.state IN ('accepted','preparing','ready');
REVOKE ALL ON restaurent.chef_kot_view FROM PUBLIC;
REVOKE ALL ON restaurent.chef_kot_view FROM anon;
REVOKE ALL ON restaurent.chef_kot_view FROM authenticated;
GRANT SELECT ON restaurent.chef_kot_view TO restaurent_core;

-- Delivery view: add order_number (still address + collect only).
DROP VIEW IF EXISTS restaurent.delivery_assigned_view;
CREATE VIEW restaurent.delivery_assigned_view WITH (security_barrier = true) AS
SELECT o.id AS order_id, o.tenant_id, o.branch_id, o.order_number, o.state,
       o.delivery_address, o.customer_phone_snapshot AS phone_to_call,
       o.collect_amount_paise, o.scheduled_for, o.created_at,
       (SELECT count(*) FROM restaurent.order_item oi WHERE oi.order_id = o.id) AS items_count,
       o.payment_state
FROM restaurent.orders o
WHERE o.tenant_id = restaurent_app.tenant_id()
  AND restaurent_app.role() = 'delivery'
  AND o.assigned_delivery_membership_id = restaurent_app.actor_id()
  AND o.state IN ('ready','out_for_delivery','delivery_failed');
REVOKE ALL ON restaurent.delivery_assigned_view FROM PUBLIC;
REVOKE ALL ON restaurent.delivery_assigned_view FROM anon;
REVOKE ALL ON restaurent.delivery_assigned_view FROM authenticated;
GRANT SELECT ON restaurent.delivery_assigned_view TO restaurent_core;

-- ============================================================================
-- SECURITY DEFINER functions (owner restaurent_definer, pinned search_path).
-- ============================================================================

-- Atomic slot reservation: single UPDATE ... WHERE booked_count < capacity
-- is the race guard — two concurrent order_place calls for the last seat,
-- exactly one succeeds; the other gets SLOT_FULL. Cut-off and open status
-- checked in the same statement.
CREATE OR REPLACE FUNCTION restaurent_app.reserve_slot(p_slot_id uuid)
RETURNS TABLE (slot_id uuid, starts_at timestamptz, booked_count integer, capacity integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE
  v_row restaurent.slot%ROWTYPE;
BEGIN
  IF restaurent_app.role() NOT IN ('customer','owner','manager','cashier') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: role may not reserve slots' USING ERRCODE = '42501';
  END IF;
  UPDATE restaurent.slot s
     SET booked_count = s.booked_count + 1
   WHERE s.id = p_slot_id
     AND s.tenant_id = restaurent_app.tenant_id()
     AND s.status = 'open'
     AND s.booked_count < s.capacity
     AND now() <= s.starts_at - make_interval(mins => s.cutoff_minutes)
  RETURNING s.* INTO v_row;
  IF NOT FOUND THEN
    -- Distinguish full/closed from not-found without leaking other tenants.
    SELECT s.* INTO v_row FROM restaurent.slot s
     WHERE s.id = p_slot_id AND s.tenant_id = restaurent_app.tenant_id();
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND: slot not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_row.status <> 'open'
       OR now() > v_row.starts_at - make_interval(mins => v_row.cutoff_minutes) THEN
      RAISE EXCEPTION 'SLOT_CLOSED: slot is closed for booking' USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'SLOT_FULL: slot capacity reached' USING ERRCODE = 'P0001';
  END IF;
  RETURN QUERY SELECT v_row.id, v_row.starts_at, v_row.booked_count, v_row.capacity;
END $$;
ALTER FUNCTION restaurent_app.reserve_slot(uuid) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.reserve_slot(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.reserve_slot(uuid) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.reserve_slot(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.reserve_slot(uuid) TO restaurent_core;

-- Release one seat (cancel/reject of a scheduled order). Never below zero.
CREATE OR REPLACE FUNCTION restaurent_app.release_slot(p_slot_id uuid)
RETURNS TABLE (slot_id uuid, booked_count integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  IF restaurent_app.role() NOT IN ('customer','owner','manager','cashier','system') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: role may not release slots' USING ERRCODE = '42501';
  END IF;
  UPDATE restaurent.slot s
     SET booked_count = greatest(s.booked_count - 1, 0)
   WHERE s.id = p_slot_id AND s.tenant_id = restaurent_app.tenant_id()
  RETURNING s.booked_count INTO v_count;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: slot not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY SELECT p_slot_id, v_count;
END $$;
ALTER FUNCTION restaurent_app.release_slot(uuid) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.release_slot(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.release_slot(uuid) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.release_slot(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.release_slot(uuid) TO restaurent_core;

-- Payment-state application: staff branch-scoped, delivery assigned-only.
-- Touches payment_state + collect_amount_paise only.
CREATE OR REPLACE FUNCTION restaurent_app.apply_payment_state(
  p_order_id uuid, p_payment_state text, p_collect_amount_paise bigint)
RETURNS TABLE (order_id uuid, payment_state text, collect_amount_paise bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE
  v_row restaurent.orders%ROWTYPE;
BEGIN
  IF p_payment_state NOT IN ('unpaid','payment_pending','partially_paid','paid',
                             'refund_pending','partially_refunded','refunded',
                             'refund_failed','void') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: unknown payment_state %', p_payment_state
      USING ERRCODE = '22023';
  END IF;
  IF p_collect_amount_paise < 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: collect amount must be >= 0' USING ERRCODE = '22023';
  END IF;
  SELECT o.* INTO v_row FROM restaurent.orders o
   WHERE o.id = p_order_id AND o.tenant_id = restaurent_app.tenant_id()
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: order not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT ((restaurent_app.role() IN ('owner','manager','cashier') AND restaurent_app.branch_ok(v_row.branch_id))
          OR (restaurent_app.role() = 'delivery'
              AND v_row.assigned_delivery_membership_id = restaurent_app.actor_id())) THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: may not record payment on this order'
      USING ERRCODE = '42501';
  END IF;
  UPDATE restaurent.orders o
     SET payment_state = p_payment_state,
         collect_amount_paise = p_collect_amount_paise,
         updated_at = now()
   WHERE o.id = v_row.id;
  RETURN QUERY SELECT v_row.id, p_payment_state, p_collect_amount_paise;
END $$;
ALTER FUNCTION restaurent_app.apply_payment_state(uuid, text, bigint) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.apply_payment_state(uuid, text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.apply_payment_state(uuid, text, bigint) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.apply_payment_state(uuid, text, bigint) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.apply_payment_state(uuid, text, bigint) TO restaurent_core;

-- OTP identity resolution (preauth): exact tenant+phone match only.
CREATE OR REPLACE FUNCTION restaurent_app.resolve_membership_by_phone(
  p_tenant_id uuid, p_phone_e164 text)
RETURNS TABLE (membership_id uuid, tenant_id uuid, branch_id uuid,
               user_id uuid, role text, status text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'preauth'
     OR restaurent_app.tenant_id() IS DISTINCT FROM p_tenant_id
     OR restaurent_app.claim_text('app.phone_e164') IS DISTINCT FROM p_phone_e164 THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: preauth tenant+phone claims required'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT m.id, m.tenant_id, m.branch_id, m.user_id, m.role, m.status
    FROM restaurent.membership m
    WHERE m.tenant_id = p_tenant_id AND m.phone_e164 = p_phone_e164
      AND m.status = 'active';
END $$;
ALTER FUNCTION restaurent_app.resolve_membership_by_phone(uuid, text) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.resolve_membership_by_phone(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.resolve_membership_by_phone(uuid, text) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.resolve_membership_by_phone(uuid, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.resolve_membership_by_phone(uuid, text) TO restaurent_core;

CREATE OR REPLACE FUNCTION restaurent_app.resolve_customer_by_phone(
  p_tenant_id uuid, p_phone_e164 text)
RETURNS TABLE (customer_id uuid, tenant_id uuid, display_name text, status text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'preauth'
     OR restaurent_app.tenant_id() IS DISTINCT FROM p_tenant_id
     OR restaurent_app.claim_text('app.phone_e164') IS DISTINCT FROM p_phone_e164 THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: preauth tenant+phone claims required'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT c.id, c.tenant_id, c.display_name, c.status
    FROM restaurent.customer c
    WHERE c.tenant_id = p_tenant_id AND c.phone_e164 = p_phone_e164
      AND c.status = 'active';
END $$;
ALTER FUNCTION restaurent_app.resolve_customer_by_phone(uuid, text) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.resolve_customer_by_phone(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.resolve_customer_by_phone(uuid, text) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.resolve_customer_by_phone(uuid, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.resolve_customer_by_phone(uuid, text) TO restaurent_core;


-- Delivery-member validation for order_assign_delivery (cashier has no
-- membership SELECT policy, so assignment validation goes through here).
CREATE OR REPLACE FUNCTION restaurent_app.validate_delivery_member(p_membership_id uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() NOT IN ('owner','manager','cashier') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: staff role required' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM restaurent.membership m
    WHERE m.id = p_membership_id AND m.tenant_id = restaurent_app.tenant_id()
      AND m.role = 'delivery' AND m.status = 'active'
      AND (restaurent_app.role() = 'owner' OR m.branch_id = restaurent_app.branch_id())
  );
END $$;
ALTER FUNCTION restaurent_app.validate_delivery_member(uuid) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.validate_delivery_member(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.validate_delivery_member(uuid) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.validate_delivery_member(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.validate_delivery_member(uuid) TO restaurent_core;

COMMIT;
