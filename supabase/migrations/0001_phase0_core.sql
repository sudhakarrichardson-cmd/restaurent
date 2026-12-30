-- ============================================================================
-- PlotFarms-Restaurent Phase 0 — 0001_phase0_core.sql
-- Security/auth + RLS spike (Blocker B3). See docs/security/security-auth-adr.md
--
-- Model:
--   * Core connects as restricted role `core_app` (no BYPASSRLS, not owner).
--   * Per transaction Core sets claims via set_config('app.*', ..., true)
--     (SET LOCAL): tenant_id, branch_id, actor_id, actor_user_id,
--     customer_id, role, lookup_prefix, invite_role. Policies read claims only.
--   * Chef/delivery have NO base-table SELECT on orders/menu (price-free),
--     so a direct UPDATE ... WHERE id=... would match 0 rows (Postgres
--     needs SELECT visibility for the WHERE clause). Their writes go
--     through narrow SECURITY DEFINER transition functions owned by the
--     NOLOGIN `app_definer` role (section near end): claim checks +
--     allowed-transition checks inside, only the state/availability
--     column touched. Same pattern for activation-code reserve/redeem:
--     preauth has no direct UPDATE policy on activation_code.
--   * Enums mirror packages/contracts (order/payment state machines,
--     channel incl. android_app). Composite FKs keep branch/customer/
--     item/order references inside the same tenant.
--   * RLS enabled + FORCED on every table; one permissive policy per
--     table/command; role logic inside the predicate (design 13.4).
--   * NO direct grants to anon/authenticated/PUBLIC (v1). core_app has
--     SELECT/INSERT/UPDATE only where needed; NO DELETE anywhere.
--   * Bought price lives ONLY in item_cost (Class A, owner-only).
--     Chef/delivery read price-free / assigned-only VIEWS whose WHERE
--     clauses repeat claim predicates (views run as owner and can bypass
--     base-table RLS, so the predicate must live in the view).
--   * Money is integer paise (bigint). No real secrets in this file.
--
-- Idempotent-ish: safe to re-run on a disposable dev DB (IF NOT EXISTS,
-- DROP POLICY IF EXISTS + CREATE, CREATE OR REPLACE view/function).
-- Table-shape changes in this file assume a FRESH database (Phase 0,
-- never applied anywhere yet); once applied anywhere real, changes ship
-- as new forward migrations, never edits to this file.
-- NOT a production migration runner substitute: apply via Supabase CLI /
-- CI migration step in real environments (hosted ap-south-1).
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid()

-- ----------------------------------------------------------------------------
-- Roles (created NOLOGIN; ops enables core_app login with a secret-store
-- password outside this repo. On hosted Supabase anon/authenticated/
-- service_role already exist; the DO block is a no-op there.)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'core_app') THEN
    CREATE ROLE core_app NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOBYPASSRLS;
  END IF;
  -- Owner of the SECURITY DEFINER transition functions only. NOLOGIN,
  -- never granted to core_app or any login role: the only way to act as
  -- app_definer is executing one of those functions.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_definer') THEN
    CREATE ROLE app_definer NOLOGIN NOBYPASSRLS;
  END IF;
END $$;

-- Defensive: core_app must never bypass RLS, even if created earlier by hand.
-- NOTE (verify on hosted Supabase): role creation / NOBYPASSRLS / setting
-- SECURITY DEFINER function ownership to app_definer may need elevated
-- privileges there; if hosted apply rejects this, provision core_app and
-- app_definer via the approved ops path and keep the same attributes --
-- never weaken to service_role for request handling (ADR D-SEC-1/D-SEC-3),
-- and never grant app_definer membership to core_app or a login role.
-- A hosted Supabase owner is not a superuser and may not even name the
-- SUPERUSER attribute, so check instead of altering, and fail loudly.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('core_app','app_definer')
              AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'core_app and app_definer must not be superuser or bypass RLS';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_definer' AND rolcanlogin) THEN
    RAISE EXCEPTION 'app_definer must not be able to log in';
  END IF;
  -- ALTER FUNCTION ... OWNER TO app_definer needs the migration owner to be
  -- a member of it, and later CREATE OR REPLACE needs its rights. Only this
  -- non-request role gets the grant; superusers do not need it.
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT app_definer TO %I', current_user);
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS app;
REVOKE ALL ON SCHEMA app FROM PUBLIC;
GRANT USAGE ON SCHEMA app TO core_app;
GRANT USAGE ON SCHEMA app TO app_definer;
-- CREATE on app schema is required for app_definer to own the SECURITY
-- DEFINER functions (ALTER FUNCTION ... OWNER TO). It cannot log in, so
-- this grants no interactive path; the functions create nothing.
GRANT CREATE ON SCHEMA app TO app_definer;
GRANT USAGE ON SCHEMA public TO core_app;
GRANT USAGE ON SCHEMA public TO app_definer;
-- anon/authenticated get no usage grant from us on app; public schema usage
-- alone grants nothing on tables (all table grants revoked below).

-- ----------------------------------------------------------------------------
-- Claim helpers. Missing/empty claim => NULL => policy comparisons false
-- (fail closed). STABLE: read once per statement plan is fine; claims are
-- transaction-local and never change mid-transaction by Core convention.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.claim_text(p_name text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting(p_name, true), '')
$$;

CREATE OR REPLACE FUNCTION app.claim_uuid(p_name text) RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting(p_name, true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION app.tenant_id()  RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT app.claim_uuid('app.tenant_id') $$;
CREATE OR REPLACE FUNCTION app.branch_id()  RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT app.claim_uuid('app.branch_id') $$;
CREATE OR REPLACE FUNCTION app.actor_id()   RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT app.claim_uuid('app.actor_id') $$;
CREATE OR REPLACE FUNCTION app.actor_user_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT app.claim_uuid('app.actor_user_id') $$;
CREATE OR REPLACE FUNCTION app.customer_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT app.claim_uuid('app.customer_id') $$;
CREATE OR REPLACE FUNCTION app.role()       RETURNS text LANGUAGE sql STABLE AS $$ SELECT app.claim_text('app.role') $$;
-- Role bound to the activation/invite code being redeemed ('owner' for an
-- owner_activation code, the invited staff role otherwise). Set by Core
-- only after the code HMAC verifies; membership_insert requires the new
-- membership role to equal it, so a staff invite can never mint an owner.
CREATE OR REPLACE FUNCTION app.invite_role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT app.claim_text('app.invite_role') $$;

-- Branch gate: owner may act across own-tenant branches; every other staff
-- role MUST present a branch claim equal to the row branch (forgetting the
-- claim sees nothing, not everything).
CREATE OR REPLACE FUNCTION app.branch_ok(p_branch_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT app.role() = 'owner'
      OR (app.branch_id() IS NOT NULL AND p_branch_id = app.branch_id())
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO core_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO app_definer;

-- ============================================================================
-- Tables (Phase 0 minimal spine)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.tenant (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE,
  display_name text NOT NULL,
  status      text NOT NULL DEFAULT 'active'
              CHECK (status IN ('active','grace','restricted','suspended','demo')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.branch (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  name        text NOT NULL,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS branch_tenant_idx ON public.branch (tenant_id);

-- Config stored once, read via audience views (public/staff/owner).
-- Base-table SELECT is owner-only; sections are schema-absent per view.
CREATE TABLE IF NOT EXISTS public.tenant_config (
  tenant_id     uuid PRIMARY KEY REFERENCES public.tenant(id) ON DELETE CASCADE,
  config_version integer NOT NULL DEFAULT 1,
  public_config jsonb NOT NULL DEFAULT '{}'::jsonb,  -- 4.5.2 whitelist only
  staff_config  jsonb NOT NULL DEFAULT '{}'::jsonb,  -- operational settings
  owner_config  jsonb NOT NULL DEFAULT '{}'::jsonb,  -- GSTIN/plan/secret REFS only
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Membership: role/branch/admin truth. user_id = Supabase Auth uid.
-- Admin flag is owner-role only (A3): no separate admin column in Phase 0.
CREATE TABLE IF NOT EXISTS public.membership (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  branch_id   uuid, -- NULL = all branches (owner)
  user_id     uuid NOT NULL,
  phone_e164  text NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  role        text NOT NULL CHECK (role IN ('owner','manager','cashier','chef','delivery')),
  status      text NOT NULL DEFAULT 'active'
              CHECK (status IN ('active','pending_approval','suspended','revoked')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id),
  UNIQUE (tenant_id, id),
  -- branch must belong to the same tenant (composite FK; NULL branch passes)
  FOREIGN KEY (tenant_id, branch_id) REFERENCES public.branch (tenant_id, id)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS membership_user_idx   ON public.membership (user_id);
CREATE INDEX IF NOT EXISTS membership_tenant_idx ON public.membership (tenant_id, branch_id);

-- Customer: per-tenant identity (13.6.2). Phone nullable for anonymisation
-- tombstone; partial unique keeps one live record per phone per tenant.
CREATE TABLE IF NOT EXISTS public.customer (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  phone_e164  text CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  display_name text,
  language    text NOT NULL DEFAULT 'te',
  status      text NOT NULL DEFAULT 'active'
              CHECK (status IN ('active','blocked','anonymised')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_tenant_phone_uidx
  ON public.customer (tenant_id, phone_e164)
  WHERE phone_e164 IS NOT NULL AND status <> 'anonymised';
CREATE INDEX IF NOT EXISTS customer_tenant_idx ON public.customer (tenant_id);

-- Menu: selling price only. NO bought-price/cost column may ever be added
-- here (13.4: row RLS cannot hide a column; cost lives in item_cost).
CREATE TABLE IF NOT EXISTS public.menu_item (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  name          text NOT NULL,
  description   text,
  is_veg        boolean,
  price_paise   bigint NOT NULL CHECK (price_paise >= 0),
  is_available  boolean NOT NULL DEFAULT true,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS menu_item_tenant_idx ON public.menu_item (tenant_id, is_available);

-- Class A: bought price / supplier rate / margin inputs. Owner ONLY.
CREATE TABLE IF NOT EXISTS public.item_cost (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  branch_id         uuid,
  menu_item_id      uuid,
  stock_label       text,  -- for ingredient/stock costs not tied to a menu item
  bought_price_paise bigint NOT NULL CHECK (bought_price_paise >= 0),
  supplier_name     text,
  supplier_rate_paise bigint CHECK (supplier_rate_paise IS NULL OR supplier_rate_paise >= 0),
  effective_from    timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,  -- membership id
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (menu_item_id IS NOT NULL OR stock_label IS NOT NULL),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES public.branch (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, menu_item_id) REFERENCES public.menu_item (tenant_id, id)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS item_cost_tenant_idx ON public.item_cost (tenant_id, menu_item_id);

CREATE TABLE IF NOT EXISTS public.orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  branch_id       uuid NOT NULL,
  customer_id     uuid,
  order_type      text NOT NULL CHECK (order_type IN ('delivery','takeaway')),
  -- Full order state machine (docs/state-machines, contracts ORDER_STATES)
  state           text NOT NULL DEFAULT 'placed'
                  CHECK (state IN ('placed','scheduled_pending_acceptance','scheduled',
                                   'accepted','preparing','ready','out_for_delivery',
                                   'delivery_failed','returned',
                                   'delivered','picked_up','rejected','cancelled',
                                   'void','no_show')),
  -- Aggregate payment state machine (contracts PAYMENT_STATES); method
  -- detail lives on payment rows. Independent of order state (COD
  -- delivered-unpaid is delivered + unpaid/partially_paid).
  payment_state   text NOT NULL DEFAULT 'unpaid'
                  CHECK (payment_state IN ('unpaid','payment_pending','partially_paid',
                                   'paid','refund_pending','partially_refunded',
                                   'refunded','refund_failed','void')),
  channel         text NOT NULL DEFAULT 'web'
                  CHECK (channel IN ('web','whatsapp','telegram','counter','phone','android_app')),
  delivery_address text,          -- snapshot; scrubbed on anonymisation (job)
  customer_phone_snapshot text,   -- snapshot; scrubbed on anonymisation (job)
  collect_amount_paise bigint NOT NULL DEFAULT 0 CHECK (collect_amount_paise >= 0),
  total_paise     bigint NOT NULL DEFAULT 0 CHECK (total_paise >= 0),
  assigned_delivery_membership_id uuid,
  state_reason    text,  -- mandatory reason for rejected/delivery_failed/void (Core + definer fn)
  scheduled_for   timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, branch_id, id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES public.branch (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, customer_id) REFERENCES public.customer (tenant_id, id)
    ON DELETE SET NULL (customer_id),
  FOREIGN KEY (tenant_id, assigned_delivery_membership_id)
    REFERENCES public.membership (tenant_id, id)
    ON DELETE SET NULL (assigned_delivery_membership_id)
);
CREATE INDEX IF NOT EXISTS orders_tenant_branch_state_idx
  ON public.orders (tenant_id, branch_id, state, created_at);
CREATE INDEX IF NOT EXISTS orders_tenant_customer_idx
  ON public.orders (tenant_id, customer_id, created_at);
CREATE INDEX IF NOT EXISTS orders_branch_customer_idx
  ON public.orders (tenant_id, branch_id, customer_id);
CREATE INDEX IF NOT EXISTS orders_assigned_idx
  ON public.orders (assigned_delivery_membership_id, state);

CREATE TABLE IF NOT EXISTS public.order_item (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  branch_id     uuid NOT NULL,
  order_id      uuid NOT NULL,
  customer_id   uuid,  -- denormalised for customer-own policy without join recursion
  menu_item_id  uuid,
  item_name_snapshot text NOT NULL,
  qty           integer NOT NULL CHECK (qty > 0),
  unit_price_paise bigint NOT NULL CHECK (unit_price_paise >= 0), -- selling price snapshot
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- order must be in the same tenant AND branch as the line
  FOREIGN KEY (tenant_id, branch_id, order_id)
    REFERENCES public.orders (tenant_id, branch_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, customer_id) REFERENCES public.customer (tenant_id, id)
    ON DELETE SET NULL (customer_id),
  FOREIGN KEY (tenant_id, menu_item_id) REFERENCES public.menu_item (tenant_id, id)
    ON DELETE SET NULL (menu_item_id)
);
CREATE INDEX IF NOT EXISTS order_item_order_idx ON public.order_item (tenant_id, order_id);

CREATE TABLE IF NOT EXISTS public.payment (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  branch_id     uuid NOT NULL,
  order_id      uuid NOT NULL,
  customer_id   uuid,
  assigned_actor_id uuid,  -- delivery membership allowed to record/see this collection
  method        text NOT NULL CHECK (method IN ('cash','upi','online')),
  -- Same vocabulary as orders.payment_state / contracts PAYMENT_STATES
  state         text NOT NULL DEFAULT 'unpaid'
                CHECK (state IN ('unpaid','payment_pending','partially_paid',
                                 'paid','refund_pending','partially_refunded',
                                 'refunded','refund_failed','void')),
  amount_paise  bigint NOT NULL CHECK (amount_paise >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, branch_id, order_id)
    REFERENCES public.orders (tenant_id, branch_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, customer_id) REFERENCES public.customer (tenant_id, id)
    ON DELETE SET NULL (customer_id),
  FOREIGN KEY (tenant_id, assigned_actor_id)
    REFERENCES public.membership (tenant_id, id)
    ON DELETE SET NULL (assigned_actor_id)
);
CREATE INDEX IF NOT EXISTS payment_order_idx ON public.payment (tenant_id, order_id);

-- Class C: activation/invite/demo/restaurant codes. Lookup prefix plaintext
-- (non-secret, unique), secret stored only as HMAC with server pepper
-- (pepper never in DB/repo). See ADR section 9.
CREATE TABLE IF NOT EXISTS public.activation_code (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  branch_id     uuid,
  code_type     text NOT NULL CHECK (code_type IN ('owner_activation','restaurant','staff_invite','demo')),
  -- 30-symbol no-lookalike alphabet (excludes 0/O, 1/I/L, U): see ADR s9.
  lookup_prefix text NOT NULL UNIQUE
                CHECK (lookup_prefix ~ '^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$'),
  code_hmac     text NOT NULL,        -- hex HMAC-SHA256(pepper, normalised code)
  pepper_version integer NOT NULL DEFAULT 1,
  invite_role   text CHECK (invite_role IS NULL
                OR invite_role IN ('owner','manager','cashier','chef','delivery')),
  invited_phone_e164 text CHECK (invited_phone_e164 IS NULL OR invited_phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  status        text NOT NULL DEFAULT 'issued'
                CHECK (status IN ('issued','reserved','redeemed','expired','revoked')),
  reservation_count integer NOT NULL DEFAULT 0,
  reserved_until timestamptz,
  reserved_device_id text,  -- device installation holding the reservation
  expires_at    timestamptz,
  issued_by     uuid,  -- membership id or NULL for provisioning job
  created_at    timestamptz NOT NULL DEFAULT now(),
  redeemed_at   timestamptz,
  -- invite_role is bound to code_type: only an owner_activation code may
  -- carry invite_role='owner'; staff invites carry a staff role;
  -- restaurant/demo codes carry none. membership_insert enforces the
  -- new membership role equals the app.invite_role claim from this row.
  CHECK ((code_type = 'owner_activation' AND invite_role = 'owner')
      OR (code_type = 'staff_invite'
          AND invite_role IN ('manager','cashier','chef','delivery'))
      OR (code_type IN ('restaurant','demo') AND invite_role IS NULL)),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES public.branch (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, issued_by) REFERENCES public.membership (tenant_id, id)
    ON DELETE SET NULL (issued_by)
);
CREATE INDEX IF NOT EXISTS activation_code_tenant_idx ON public.activation_code (tenant_id, status);

-- Append-only audit. No UPDATE/DELETE grant to core_app (below); anonymisation
-- redaction is a named service-role job (ADR section 3). branch_id/actor_id
-- deliberately have no FK: audit history must survive branch/membership
-- removal; the insert policy binds them to the transaction claims instead.
CREATE TABLE IF NOT EXISTS public.audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  branch_id   uuid,
  actor_id    uuid,
  actor_role  text,
  action      text NOT NULL,
  entity_type text,
  entity_id   uuid,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,  -- no cost/personal payloads (ADR 11)
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_log_tenant_idx ON public.audit_log (tenant_id, created_at);

-- ============================================================================
-- Enable + force RLS on every table
-- ============================================================================
ALTER TABLE public.tenant          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant          FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.branch          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branch          FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.tenant_config   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_config   FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.membership      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.membership      FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.customer        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer        FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.menu_item       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.menu_item       FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.item_cost       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.item_cost       FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.orders          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders          FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.order_item      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_item      FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.payment         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment         FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.activation_code ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activation_code FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.audit_log       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log       FORCE  ROW LEVEL SECURITY;

-- ============================================================================
-- Grants: core_app only. No DELETE. anon/authenticated/PUBLIC: nothing.
-- ============================================================================
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM authenticated;

GRANT SELECT, UPDATE                 ON public.tenant          TO core_app; -- insert: provisioning job only
GRANT SELECT, INSERT, UPDATE         ON public.branch          TO core_app;
GRANT SELECT, INSERT, UPDATE         ON public.tenant_config   TO core_app;
GRANT SELECT, INSERT, UPDATE         ON public.membership      TO core_app;
GRANT SELECT, INSERT, UPDATE         ON public.customer        TO core_app;
GRANT SELECT, INSERT, UPDATE         ON public.menu_item       TO core_app;
GRANT SELECT, INSERT, UPDATE         ON public.item_cost       TO core_app; -- policy: owner only
GRANT SELECT, INSERT, UPDATE         ON public.orders          TO core_app;
GRANT SELECT, INSERT, UPDATE         ON public.order_item      TO core_app;
GRANT SELECT, INSERT, UPDATE         ON public.payment         TO core_app;
GRANT SELECT, INSERT, UPDATE         ON public.activation_code TO core_app; -- Class C via claims
GRANT SELECT, INSERT                 ON public.audit_log       TO core_app; -- append-only

-- app_definer (SECURITY DEFINER function owner): only the three tables the
-- transition functions touch, SELECT+UPDATE only. Its RLS policies below
-- are USING(true) because claim/transition checks live inside the
-- functions; app_definer is NOLOGIN and granted to nobody, so the
-- functions are the only path that can act with these rights.
GRANT SELECT, UPDATE ON public.orders          TO app_definer;
GRANT SELECT, UPDATE ON public.menu_item       TO app_definer;
GRANT SELECT, UPDATE ON public.activation_code TO app_definer;
GRANT SELECT ON public.tenant TO app_definer; -- slug resolver only

-- Future objects created by the migration role must not silently grant
-- app roles anything (Supabase defaults can grant anon/authenticated on
-- new public tables). NOTE: default privileges apply per creating role;
-- verify on hosted Supabase that migrations run as this same role.
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- Policies: exactly one permissive policy per table per command.
-- ============================================================================

-- tenant: own tenant row only (any resolved role incl. guest for branding).
DROP POLICY IF EXISTS tenant_select ON public.tenant;
CREATE POLICY tenant_select ON public.tenant FOR SELECT TO core_app
  USING (id = app.tenant_id());
DROP POLICY IF EXISTS tenant_update ON public.tenant;
CREATE POLICY tenant_update ON public.tenant FOR UPDATE TO core_app
  USING (id = app.tenant_id() AND app.role() = 'owner')
  WITH CHECK (id = app.tenant_id() AND app.role() = 'owner');
-- No INSERT policy: tenant creation is a named service-role job (ADR 3).

-- branch
DROP POLICY IF EXISTS branch_select ON public.branch;
CREATE POLICY branch_select ON public.branch FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND app.role() IN ('owner','manager','cashier','chef','delivery','customer','guest'));
DROP POLICY IF EXISTS branch_insert ON public.branch;
CREATE POLICY branch_insert ON public.branch FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() = 'owner');
DROP POLICY IF EXISTS branch_update ON public.branch;
CREATE POLICY branch_update ON public.branch FOR UPDATE TO core_app
  USING (tenant_id = app.tenant_id() AND app.role() = 'owner')
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() = 'owner');

-- tenant_config base table: owner only. Lower audiences use views (below).
DROP POLICY IF EXISTS tenant_config_select ON public.tenant_config;
CREATE POLICY tenant_config_select ON public.tenant_config FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id() AND app.role() = 'owner');
DROP POLICY IF EXISTS tenant_config_insert ON public.tenant_config;
CREATE POLICY tenant_config_insert ON public.tenant_config FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() = 'owner');
DROP POLICY IF EXISTS tenant_config_update ON public.tenant_config;
CREATE POLICY tenant_config_update ON public.tenant_config FOR UPDATE TO core_app
  USING (tenant_id = app.tenant_id() AND app.role() = 'owner')
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() = 'owner');

-- membership: own rows (auth resolution, any tenant the user belongs to)
-- OR tenant owner/manager roster. No policy references membership itself.
DROP POLICY IF EXISTS membership_select ON public.membership;
CREATE POLICY membership_select ON public.membership FOR SELECT TO core_app
  USING (user_id = app.actor_user_id()
         OR (tenant_id = app.tenant_id() AND app.role() IN ('owner','manager')));
DROP POLICY IF EXISTS membership_insert ON public.membership;
CREATE POLICY membership_insert ON public.membership FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id()
              AND (app.role() = 'owner'
                   -- Activation binding: creating own membership after OTP.
                   -- Role is bound to the redeemed code via the
                   -- app.invite_role claim (Core sets it from the code row
                   -- after HMAC verification): a staff invite can never
                   -- insert an owner, and an owner membership requires an
                   -- owner_activation code (invite_role='owner', enforced
                   -- by the activation_code CHECK) with branch NULL.
                   -- Staff membership branch must equal the branch claim
                   -- (the invite's branch).
                   OR (app.role() = 'activation'
                       AND user_id = app.actor_user_id()
                       AND role = app.invite_role()
                       AND status IN ('active','pending_approval')
                       AND ((role = 'owner' AND branch_id IS NULL)
                            OR (role <> 'owner'
                                AND branch_id IS NOT NULL
                                AND branch_id = app.branch_id())))));
DROP POLICY IF EXISTS membership_update ON public.membership;
CREATE POLICY membership_update ON public.membership FOR UPDATE TO core_app
  USING (tenant_id = app.tenant_id() AND app.role() = 'owner')
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() = 'owner');

-- customer (B1b): owner = tenant; manager/cashier = only customers with an
-- order in the claim branch; customer = own row. Chef/delivery/guest: none.
DROP POLICY IF EXISTS customer_select ON public.customer;
CREATE POLICY customer_select ON public.customer FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND (app.role() = 'owner'
              OR (app.role() IN ('manager','cashier')
                  AND app.branch_id() IS NOT NULL
                  AND EXISTS (SELECT 1 FROM public.orders o
                              WHERE o.customer_id = customer.id
                                AND o.tenant_id = app.tenant_id()
                                AND o.branch_id = app.branch_id()))
              OR (app.role() = 'customer' AND id = app.customer_id())));
-- Insert: owner any; manager/cashier only while acting in a branch
-- context (branch claim present — a new customer has no order yet, so
-- the B1b order predicate cannot apply; branch-scoped staff without a
-- branch claim insert nothing); customer only own row.
DROP POLICY IF EXISTS customer_insert ON public.customer;
CREATE POLICY customer_insert ON public.customer FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id()
              AND (app.role() = 'owner'
                   OR (app.role() IN ('manager','cashier')
                       AND app.branch_id() IS NOT NULL)
                   OR (app.role() = 'customer' AND id = app.customer_id())));
-- Update: same B1b predicate as SELECT for manager/cashier (only
-- customers with an order in the claim branch), owner tenant-wide,
-- customer own row. Column limits (e.g. customer changing own phone)
-- are Core-enforced; see security ADR.
DROP POLICY IF EXISTS customer_update ON public.customer;
CREATE POLICY customer_update ON public.customer FOR UPDATE TO core_app
  USING (tenant_id = app.tenant_id()
         AND (app.role() = 'owner'
              OR (app.role() IN ('manager','cashier')
                  AND app.branch_id() IS NOT NULL
                  AND EXISTS (SELECT 1 FROM public.orders o
                              WHERE o.customer_id = customer.id
                                AND o.tenant_id = app.tenant_id()
                                AND o.branch_id = app.branch_id()))
              OR (app.role() = 'customer' AND id = app.customer_id())))
  WITH CHECK (tenant_id = app.tenant_id()
         AND (app.role() = 'owner'
              OR (app.role() IN ('manager','cashier')
                  AND app.branch_id() IS NOT NULL
                  AND EXISTS (SELECT 1 FROM public.orders o
                              WHERE o.customer_id = customer.id
                                AND o.tenant_id = app.tenant_id()
                                AND o.branch_id = app.branch_id()))
              OR (app.role() = 'customer' AND id = app.customer_id())));

-- menu_item (selling price): owner/manager/cashier/customer/guest.
-- Chef/delivery have NO base select (chef uses price-free view).
DROP POLICY IF EXISTS menu_item_select ON public.menu_item;
CREATE POLICY menu_item_select ON public.menu_item FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND app.role() IN ('owner','manager','cashier','customer','guest'));
DROP POLICY IF EXISTS menu_item_insert ON public.menu_item;
CREATE POLICY menu_item_insert ON public.menu_item FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() IN ('owner','manager'));
DROP POLICY IF EXISTS menu_item_update ON public.menu_item;
CREATE POLICY menu_item_update ON public.menu_item FOR UPDATE TO core_app
  USING (tenant_id = app.tenant_id() AND app.role() IN ('owner','manager'))
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() IN ('owner','manager'));
-- Chef sold-out toggle: app.chef_set_item_availability() SECURITY DEFINER
-- function only (chef has no base SELECT, so direct UPDATE matched 0 rows
-- and could not be column-limited by RLS anyway).

-- item_cost (Class A): owner only, read and write. No other role, ever.
DROP POLICY IF EXISTS item_cost_select ON public.item_cost;
CREATE POLICY item_cost_select ON public.item_cost FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id() AND app.role() = 'owner');
DROP POLICY IF EXISTS item_cost_insert ON public.item_cost;
CREATE POLICY item_cost_insert ON public.item_cost FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() = 'owner');
DROP POLICY IF EXISTS item_cost_update ON public.item_cost;
CREATE POLICY item_cost_update ON public.item_cost FOR UPDATE TO core_app
  USING (tenant_id = app.tenant_id() AND app.role() = 'owner')
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() = 'owner');

-- orders: owner all branches; manager/cashier claim branch; customer own.
-- Chef/delivery: NO base SELECT (views only) and NO direct UPDATE policy:
-- without SELECT visibility a direct UPDATE ... WHERE id=... matches
-- 0 rows, and RLS cannot limit which columns change. Their state writes
-- go through app.chef_update_order_state() /
-- app.delivery_update_order_state() (SECURITY DEFINER, claim + allowed
-- transition checks, state column only).
DROP POLICY IF EXISTS orders_select ON public.orders;
CREATE POLICY orders_select ON public.orders FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
              OR (app.role() = 'customer' AND customer_id = app.customer_id())));
DROP POLICY IF EXISTS orders_insert ON public.orders;
CREATE POLICY orders_insert ON public.orders FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id()
              AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
                   OR (app.role() = 'customer' AND customer_id = app.customer_id())));
DROP POLICY IF EXISTS orders_update ON public.orders;
CREATE POLICY orders_update ON public.orders FOR UPDATE TO core_app
  USING (tenant_id = app.tenant_id()
         AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
              OR (app.role() = 'customer' AND customer_id = app.customer_id()
                  AND state IN ('placed','scheduled_pending_acceptance','scheduled'))))
  WITH CHECK (tenant_id = app.tenant_id()
         AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
              OR (app.role() = 'customer' AND customer_id = app.customer_id())));

-- order_item: mirrors orders readership; chef/delivery none (views join).
DROP POLICY IF EXISTS order_item_select ON public.order_item;
CREATE POLICY order_item_select ON public.order_item FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
              OR (app.role() = 'customer' AND customer_id = app.customer_id())));
DROP POLICY IF EXISTS order_item_insert ON public.order_item;
CREATE POLICY order_item_insert ON public.order_item FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id()
              AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
                   OR (app.role() = 'customer' AND customer_id = app.customer_id())));
DROP POLICY IF EXISTS order_item_update ON public.order_item;
CREATE POLICY order_item_update ON public.order_item FOR UPDATE TO core_app
  USING (tenant_id = app.tenant_id() AND app.role() IN ('owner','manager')
         AND app.branch_ok(branch_id))
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() IN ('owner','manager')
              AND app.branch_ok(branch_id));

-- payment: owner/manager/cashier branch; customer own; delivery only rows
-- assigned to them (collection recording). Chef/guest: none.
DROP POLICY IF EXISTS payment_select ON public.payment;
CREATE POLICY payment_select ON public.payment FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
              OR (app.role() = 'customer' AND customer_id = app.customer_id())
              OR (app.role() = 'delivery' AND assigned_actor_id = app.actor_id())));
DROP POLICY IF EXISTS payment_insert ON public.payment;
CREATE POLICY payment_insert ON public.payment FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id()
              AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
                   OR (app.role() = 'customer' AND customer_id = app.customer_id())
                   OR (app.role() = 'delivery' AND assigned_actor_id = app.actor_id())));
DROP POLICY IF EXISTS payment_update ON public.payment;
CREATE POLICY payment_update ON public.payment FOR UPDATE TO core_app
  USING (tenant_id = app.tenant_id()
         AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
              OR (app.role() = 'delivery' AND assigned_actor_id = app.actor_id())))
  WITH CHECK (tenant_id = app.tenant_id()
         AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
              OR (app.role() = 'delivery' AND assigned_actor_id = app.actor_id())));

-- activation_code (Class C): owner/manager metadata within tenant, or
-- preauth redemption of exactly the prefix-matched row. Hashes are only
-- ever read by Core for comparison; tools never return them (ADR 9).
DROP POLICY IF EXISTS activation_code_select ON public.activation_code;
CREATE POLICY activation_code_select ON public.activation_code FOR SELECT TO core_app
  USING ((tenant_id = app.tenant_id() AND app.role() IN ('owner','manager'))
         OR (app.role() = 'preauth'
             AND lookup_prefix = app.claim_text('app.lookup_prefix')));
DROP POLICY IF EXISTS activation_code_insert ON public.activation_code;
CREATE POLICY activation_code_insert ON public.activation_code FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() IN ('owner','manager'));
-- Direct UPDATE is owner/manager metadata only (revoke/regenerate flows).
-- Preauth status transitions (reserve/redeem) happen ONLY through the
-- SECURITY DEFINER functions app.reserve_activation_code() /
-- app.redeem_activation_code(), which verify prefix claim + HMAC +
-- expiry/status/reservation rules and touch status columns only. A broad
-- preauth UPDATE policy would let a prefix holder rewrite invite_role,
-- tenant or expiry.
DROP POLICY IF EXISTS activation_code_update ON public.activation_code;
CREATE POLICY activation_code_update ON public.activation_code FOR UPDATE TO core_app
  USING (tenant_id = app.tenant_id() AND app.role() IN ('owner','manager'))
  WITH CHECK (tenant_id = app.tenant_id() AND app.role() IN ('owner','manager'));

-- audit_log: insert in-tenant by any resolved actor; read owner only.
-- The recorded actor must match the transaction claims exactly, so Core
-- cannot write an audit row impersonating another actor/role/branch.
DROP POLICY IF EXISTS audit_log_select ON public.audit_log;
CREATE POLICY audit_log_select ON public.audit_log FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id() AND app.role() = 'owner');
DROP POLICY IF EXISTS audit_log_insert ON public.audit_log;
CREATE POLICY audit_log_insert ON public.audit_log FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id()
              AND app.role() IN ('owner','manager','cashier','chef','delivery','customer','activation')
              AND actor_id IS NOT DISTINCT FROM app.actor_id()
              AND actor_role IS NOT DISTINCT FROM app.role()
              AND (branch_id IS NULL
                   OR branch_id = app.branch_id()
                   OR app.role() = 'owner'));
-- No UPDATE/DELETE policy and no grant: append-only for core_app.

-- app_definer policies: the SECURITY DEFINER transition functions run as
-- app_definer and enforce tenant/branch/assignment/transition checks
-- against the claims themselves. These USING(true) policies exist only
-- so the functions can read/write their three tables under FORCE RLS;
-- app_definer is NOLOGIN and granted to no login role (see grants).
DROP POLICY IF EXISTS orders_definer_select ON public.orders;
CREATE POLICY orders_definer_select ON public.orders FOR SELECT TO app_definer
  USING (true);
DROP POLICY IF EXISTS orders_definer_update ON public.orders;
CREATE POLICY orders_definer_update ON public.orders FOR UPDATE TO app_definer
  USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS menu_item_definer_select ON public.menu_item;
CREATE POLICY menu_item_definer_select ON public.menu_item FOR SELECT TO app_definer
  USING (true);
DROP POLICY IF EXISTS menu_item_definer_update ON public.menu_item;
CREATE POLICY menu_item_definer_update ON public.menu_item FOR UPDATE TO app_definer
  USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS activation_code_definer_select ON public.activation_code;
CREATE POLICY activation_code_definer_select ON public.activation_code FOR SELECT TO app_definer
  USING (true);
DROP POLICY IF EXISTS activation_code_definer_update ON public.activation_code;
CREATE POLICY activation_code_definer_update ON public.activation_code FOR UPDATE TO app_definer
  USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS tenant_definer_select ON public.tenant;
CREATE POLICY tenant_definer_select ON public.tenant FOR SELECT TO app_definer
  USING (true); -- slug resolver returns id/slug/status for exact match only

-- ============================================================================
-- Role views. Explicit claim predicates in WHERE (owner-rights views).
-- security_barrier prevents predicate push-down leaks via user functions.
-- ============================================================================

-- Chef KOT: items/qty/notes/session shape. NO price, NO customer, NO payment.
CREATE OR REPLACE VIEW public.chef_kot_view WITH (security_barrier = true) AS
SELECT o.id AS order_id, o.tenant_id, o.branch_id, o.order_type, o.state,
       o.scheduled_for, o.created_at,
       oi.id AS order_item_id, oi.item_name_snapshot, oi.qty, oi.notes
FROM public.orders o
JOIN public.order_item oi ON oi.order_id = o.id AND oi.tenant_id = o.tenant_id
WHERE o.tenant_id = app.tenant_id()
  AND app.role() IN ('chef','owner','manager','cashier')
  AND app.branch_ok(o.branch_id)
  AND o.state IN ('accepted','preparing','ready');

-- Delivery assigned-only: address + phone-to-call + items count + collect.
-- No customer name, no line prices, no totals. Access ends at
-- delivered/returned/cancelled; delivery_failed KEEPS access so the
-- assigned rider can retry or return the food (state machine:
-- delivery_failed -> out_for_delivery/delivered/returned).
CREATE OR REPLACE VIEW public.delivery_assigned_view WITH (security_barrier = true) AS
SELECT o.id AS order_id, o.tenant_id, o.branch_id, o.state,
       o.delivery_address, o.customer_phone_snapshot AS phone_to_call,
       o.collect_amount_paise, o.scheduled_for, o.created_at,
       (SELECT count(*) FROM public.order_item oi WHERE oi.order_id = o.id) AS items_count,
       o.payment_state
FROM public.orders o
WHERE o.tenant_id = app.tenant_id()
  AND app.role() = 'delivery'
  AND o.assigned_delivery_membership_id = app.actor_id()
  AND o.state IN ('ready','out_for_delivery','delivery_failed');

-- Config audience views: each returns ONLY its section.
CREATE OR REPLACE VIEW public.config_public_view WITH (security_barrier = true) AS
SELECT tc.tenant_id, tc.config_version, tc.public_config
FROM public.tenant_config tc
WHERE tc.tenant_id = app.tenant_id()
  AND app.role() IN ('guest','preauth','customer','owner','manager','cashier','chef','delivery');

CREATE OR REPLACE VIEW public.config_staff_view WITH (security_barrier = true) AS
SELECT tc.tenant_id, tc.config_version, tc.public_config, tc.staff_config
FROM public.tenant_config tc
WHERE tc.tenant_id = app.tenant_id()
  AND app.role() IN ('owner','manager','cashier','chef','delivery');

CREATE OR REPLACE VIEW public.config_owner_view WITH (security_barrier = true) AS
SELECT tc.tenant_id, tc.config_version, tc.public_config, tc.staff_config, tc.owner_config
FROM public.tenant_config tc
WHERE tc.tenant_id = app.tenant_id()
  AND app.role() = 'owner';

REVOKE ALL ON public.chef_kot_view, public.delivery_assigned_view,
              public.config_public_view, public.config_staff_view,
              public.config_owner_view FROM PUBLIC;
REVOKE ALL ON public.chef_kot_view, public.delivery_assigned_view,
              public.config_public_view, public.config_staff_view,
              public.config_owner_view FROM anon;
REVOKE ALL ON public.chef_kot_view, public.delivery_assigned_view,
              public.config_public_view, public.config_staff_view,
              public.config_owner_view FROM authenticated;
GRANT SELECT ON public.chef_kot_view, public.delivery_assigned_view,
                public.config_public_view, public.config_staff_view,
                public.config_owner_view TO core_app;

-- ----------------------------------------------------------------------------
-- Guest slug resolver: exact match, returns id/slug/status only.
-- SECURITY DEFINER with pinned search_path; execute for core_app only.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.resolve_tenant_slug(p_slug text)
RETURNS TABLE (tenant_id uuid, slug text, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id, t.slug, t.status FROM public.tenant t
  WHERE t.slug = p_slug AND t.status IN ('active','grace','demo')
$$;
ALTER FUNCTION app.resolve_tenant_slug(text) OWNER TO app_definer;
REVOKE ALL ON FUNCTION app.resolve_tenant_slug(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.resolve_tenant_slug(text) FROM anon;
REVOKE ALL ON FUNCTION app.resolve_tenant_slug(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION app.resolve_tenant_slug(text) TO core_app;

-- ============================================================================
-- SECURITY DEFINER transition functions (chef / delivery / activation).
--
-- Why: chef/delivery have no base-table SELECT (price-free), so direct
-- UPDATE ... WHERE id=... matches 0 rows; preauth must not hold a broad
-- UPDATE policy on activation_code. These functions are owned by the
-- NOLOGIN app_definer role, check the transaction claims + allowed
-- transitions themselves, and touch only state/availability/status
-- columns. Errors use stable prefixes Core maps to contract error codes:
-- NOT_FOUND (no existence leak), STATE_CONFLICT, VALIDATION_ERROR,
-- FORBIDDEN_SCOPE, ACTIVATION_CODE_*.
-- ============================================================================

-- Chef KOT state: accepted -> preparing/ready, preparing -> ready.
-- State-idempotent repeat of preparing/ready returns current state.
CREATE OR REPLACE FUNCTION app.chef_update_order_state(
  p_order_id uuid, p_new_state text)
RETURNS TABLE (order_id uuid, state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_row public.orders%ROWTYPE;
BEGIN
  IF app.role() IS DISTINCT FROM 'chef' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: chef role required' USING ERRCODE = '42501';
  END IF;
  IF p_new_state NOT IN ('preparing','ready') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: chef may set preparing/ready only'
      USING ERRCODE = '22023';
  END IF;
  SELECT o.* INTO v_row FROM public.orders o
   WHERE o.id = p_order_id
     AND o.tenant_id = app.tenant_id()
     AND o.branch_id = app.branch_id()
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: order not visible to chef' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.state = p_new_state THEN
    RETURN QUERY SELECT v_row.id, v_row.state;  -- idempotent repeat
    RETURN;
  END IF;
  IF NOT ((v_row.state = 'accepted'  AND p_new_state IN ('preparing','ready'))
       OR (v_row.state = 'preparing' AND p_new_state = 'ready')) THEN
    RAISE EXCEPTION 'STATE_CONFLICT: chef cannot move % -> %', v_row.state, p_new_state
      USING ERRCODE = 'P0001';
  END IF;
  UPDATE public.orders o
     SET state = p_new_state, updated_at = now()
   WHERE o.id = v_row.id;
  RETURN QUERY SELECT v_row.id, p_new_state;
END $$;
ALTER FUNCTION app.chef_update_order_state(uuid, text) OWNER TO app_definer;
REVOKE ALL ON FUNCTION app.chef_update_order_state(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.chef_update_order_state(uuid, text) FROM anon;
REVOKE ALL ON FUNCTION app.chef_update_order_state(uuid, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION app.chef_update_order_state(uuid, text) TO core_app;

-- Delivery state: assigned rider only, own tenant+branch.
-- ready -> out_for_delivery; out_for_delivery -> delivered/delivery_failed
-- (reason mandatory); delivery_failed -> out_for_delivery/delivered/returned.
-- State-idempotent repeat returns current state.
CREATE OR REPLACE FUNCTION app.delivery_update_order_state(
  p_order_id uuid, p_new_state text, p_reason text DEFAULT NULL)
RETURNS TABLE (order_id uuid, state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_row public.orders%ROWTYPE;
BEGIN
  IF app.role() IS DISTINCT FROM 'delivery' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: delivery role required' USING ERRCODE = '42501';
  END IF;
  IF p_new_state NOT IN ('out_for_delivery','delivered','delivery_failed','returned') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: delivery may set out_for_delivery/delivered/delivery_failed/returned only'
      USING ERRCODE = '22023';
  END IF;
  IF p_new_state = 'delivery_failed'
     AND (p_reason IS NULL OR btrim(p_reason) = '') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: reason is mandatory for delivery_failed'
      USING ERRCODE = '22023';
  END IF;
  SELECT o.* INTO v_row FROM public.orders o
   WHERE o.id = p_order_id
     AND o.tenant_id = app.tenant_id()
     AND o.branch_id = app.branch_id()
     AND o.assigned_delivery_membership_id = app.actor_id()
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: order not assigned to caller' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.state = p_new_state THEN
    RETURN QUERY SELECT v_row.id, v_row.state;  -- idempotent repeat
    RETURN;
  END IF;
  IF NOT ((v_row.state = 'ready'           AND p_new_state = 'out_for_delivery')
       OR (v_row.state = 'out_for_delivery' AND p_new_state IN ('delivered','delivery_failed'))
       OR (v_row.state = 'delivery_failed'  AND p_new_state IN ('out_for_delivery','delivered','returned'))) THEN
    RAISE EXCEPTION 'STATE_CONFLICT: delivery cannot move % -> %', v_row.state, p_new_state
      USING ERRCODE = 'P0001';
  END IF;
  UPDATE public.orders o
     SET state = p_new_state,
         state_reason = CASE WHEN p_new_state = 'delivery_failed'
                             THEN p_reason ELSE o.state_reason END,
         updated_at = now()
   WHERE o.id = v_row.id;
  RETURN QUERY SELECT v_row.id, p_new_state;
END $$;
ALTER FUNCTION app.delivery_update_order_state(uuid, text, text) OWNER TO app_definer;
REVOKE ALL ON FUNCTION app.delivery_update_order_state(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.delivery_update_order_state(uuid, text, text) FROM anon;
REVOKE ALL ON FUNCTION app.delivery_update_order_state(uuid, text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION app.delivery_update_order_state(uuid, text, text) TO core_app;

-- Chef sold-out toggle: availability column only, own tenant, branch claim
-- must be present (menu is tenant-level in Phase 0; branch-menu scoping
-- is a slice decision recorded in the security ADR).
CREATE OR REPLACE FUNCTION app.chef_set_item_availability(
  p_menu_item_id uuid, p_is_available boolean)
RETURNS TABLE (menu_item_id uuid, is_available boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id uuid;
BEGIN
  IF app.role() IS DISTINCT FROM 'chef' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: chef role required' USING ERRCODE = '42501';
  END IF;
  IF app.branch_id() IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: branch claim required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.menu_item m
     SET is_available = p_is_available
   WHERE m.id = p_menu_item_id
     AND m.tenant_id = app.tenant_id()
  RETURNING m.id INTO v_id;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: menu item not visible to chef' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY SELECT v_id, p_is_available;
END $$;
ALTER FUNCTION app.chef_set_item_availability(uuid, boolean) OWNER TO app_definer;
REVOKE ALL ON FUNCTION app.chef_set_item_availability(uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.chef_set_item_availability(uuid, boolean) FROM anon;
REVOKE ALL ON FUNCTION app.chef_set_item_availability(uuid, boolean) FROM authenticated;
GRANT EXECUTE ON FUNCTION app.chef_set_item_availability(uuid, boolean) TO core_app;

-- Activation reserve: preauth claim must carry the lookup prefix; Core
-- passes the HMAC it computed with the pepper (pepper never enters the
-- DB). Verifies HMAC/expiry/status, binds a 30-minute reservation to the
-- device (max 3 reservations per code), returns binding metadata for
-- Core only (never forwarded whole to the client: public bundle only).
CREATE OR REPLACE FUNCTION app.reserve_activation_code(
  p_lookup_prefix text, p_code_hmac text, p_device_installation_id text)
RETURNS TABLE (tenant_id uuid, branch_id uuid, code_type text,
               invite_role text, invited_phone_e164 text,
               status text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_row public.activation_code%ROWTYPE;
BEGIN
  IF app.role() IS DISTINCT FROM 'preauth'
     OR app.claim_text('app.lookup_prefix') IS DISTINCT FROM p_lookup_prefix THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: preauth prefix claim required'
      USING ERRCODE = '42501';
  END IF;
  SELECT ac.* INTO v_row FROM public.activation_code ac
   WHERE ac.lookup_prefix = p_lookup_prefix
   FOR UPDATE;
  IF NOT FOUND OR v_row.code_hmac IS DISTINCT FROM p_code_hmac THEN
    RAISE EXCEPTION 'ACTIVATION_CODE_INVALID' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.status = 'redeemed' THEN
    RAISE EXCEPTION 'ACTIVATION_CODE_USED' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.status = 'revoked' THEN
    RAISE EXCEPTION 'ACTIVATION_CODE_REVOKED' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.status = 'expired'
     OR (v_row.expires_at IS NOT NULL AND v_row.expires_at <= now()) THEN
    RAISE EXCEPTION 'ACTIVATION_CODE_EXPIRED' USING ERRCODE = 'P0001';
  END IF;
  -- Reusable restaurant/demo codes are not consumed or reserved.
  IF v_row.code_type IN ('restaurant','demo') THEN
    RETURN QUERY SELECT v_row.tenant_id, v_row.branch_id, v_row.code_type,
                        v_row.invite_role, v_row.invited_phone_e164,
                        v_row.status, v_row.expires_at;
    RETURN;
  END IF;
  IF v_row.status = 'reserved'
     AND v_row.reserved_until IS NOT NULL AND v_row.reserved_until > now()
     AND v_row.reserved_device_id IS DISTINCT FROM p_device_installation_id THEN
    RAISE EXCEPTION 'ACTIVATION_CODE_INVALID: reserved on another device'
      USING ERRCODE = 'P0001';
  END IF;
  IF NOT (v_row.status = 'reserved'
          AND v_row.reserved_device_id IS NOT DISTINCT FROM p_device_installation_id
          AND v_row.reserved_until IS NOT NULL AND v_row.reserved_until > now()) THEN
    IF v_row.reservation_count >= 3 THEN
      RAISE EXCEPTION 'ACTIVATION_CODE_INVALID: reservation limit reached'
        USING ERRCODE = 'P0001';
    END IF;
    UPDATE public.activation_code ac
       SET status = 'reserved',
           reservation_count = ac.reservation_count + 1,
           reserved_until = now() + interval '30 minutes',
           reserved_device_id = p_device_installation_id
     WHERE ac.id = v_row.id;
  END IF;
  RETURN QUERY SELECT v_row.tenant_id, v_row.branch_id, v_row.code_type,
                      v_row.invite_role, v_row.invited_phone_e164,
                      'reserved'::text, v_row.expires_at;
END $$;
ALTER FUNCTION app.reserve_activation_code(text, text, text) OWNER TO app_definer;
REVOKE ALL ON FUNCTION app.reserve_activation_code(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.reserve_activation_code(text, text, text) FROM anon;
REVOKE ALL ON FUNCTION app.reserve_activation_code(text, text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION app.reserve_activation_code(text, text, text) TO core_app;

-- Activation redeem (consume): only after OTP binding succeeds in Core.
-- issued/reserved -> redeemed exactly once; restaurant/demo codes stay
-- reusable and are returned unchanged.
CREATE OR REPLACE FUNCTION app.redeem_activation_code(
  p_lookup_prefix text, p_code_hmac text, p_device_installation_id text)
RETURNS TABLE (tenant_id uuid, branch_id uuid, code_type text,
               invite_role text, invited_phone_e164 text,
               status text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_row public.activation_code%ROWTYPE;
BEGIN
  IF app.role() IS DISTINCT FROM 'preauth'
     OR app.claim_text('app.lookup_prefix') IS DISTINCT FROM p_lookup_prefix THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: preauth prefix claim required'
      USING ERRCODE = '42501';
  END IF;
  SELECT ac.* INTO v_row FROM public.activation_code ac
   WHERE ac.lookup_prefix = p_lookup_prefix
   FOR UPDATE;
  IF NOT FOUND OR v_row.code_hmac IS DISTINCT FROM p_code_hmac THEN
    RAISE EXCEPTION 'ACTIVATION_CODE_INVALID' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.status = 'redeemed' THEN
    RAISE EXCEPTION 'ACTIVATION_CODE_USED' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.status = 'revoked' THEN
    RAISE EXCEPTION 'ACTIVATION_CODE_REVOKED' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.status = 'expired'
     OR (v_row.expires_at IS NOT NULL AND v_row.expires_at <= now()) THEN
    RAISE EXCEPTION 'ACTIVATION_CODE_EXPIRED' USING ERRCODE = 'P0001';
  END IF;
  IF v_row.code_type IN ('restaurant','demo') THEN
    RETURN QUERY SELECT v_row.tenant_id, v_row.branch_id, v_row.code_type,
                        v_row.invite_role, v_row.invited_phone_e164,
                        v_row.status, v_row.expires_at;
    RETURN;
  END IF;
  IF v_row.status = 'reserved'
     AND v_row.reserved_until IS NOT NULL AND v_row.reserved_until > now()
     AND v_row.reserved_device_id IS DISTINCT FROM p_device_installation_id THEN
    RAISE EXCEPTION 'ACTIVATION_CODE_INVALID: reserved on another device'
      USING ERRCODE = 'P0001';
  END IF;
  UPDATE public.activation_code ac
     SET status = 'redeemed', redeemed_at = now(),
         reserved_until = NULL, reserved_device_id = NULL
   WHERE ac.id = v_row.id;
  RETURN QUERY SELECT v_row.tenant_id, v_row.branch_id, v_row.code_type,
                      v_row.invite_role, v_row.invited_phone_e164,
                      'redeemed'::text, v_row.expires_at;
END $$;
ALTER FUNCTION app.redeem_activation_code(text, text, text) OWNER TO app_definer;
REVOKE ALL ON FUNCTION app.redeem_activation_code(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.redeem_activation_code(text, text, text) FROM anon;
REVOKE ALL ON FUNCTION app.redeem_activation_code(text, text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION app.redeem_activation_code(text, text, text) TO core_app;

COMMIT;

-- Post-apply checks (run manually / CI):
--   SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
--    WHERE relnamespace = 'public'::regnamespace AND relkind = 'r';
--   -- every row must show t / t
--   SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants
--    WHERE grantee IN ('anon','authenticated','PUBLIC');  -- must be empty for this schema
