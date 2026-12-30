-- ============================================================================
-- PlotFarms-Restaurent — 0007_phase1_core.sql
-- Phase 1 ordering core:
--   * GST invoices (money spec 3.5 / 7.6): per-branch tax profile, gapless
--     invoice series per branch + financial year, issued at acceptance, with
--     the seller details frozen on the order. No profile = plain bill.
--   * HSN/SAC snapshot on the order line (printed on the tax invoice).
--   * Scheduled orders release to the kitchen at slot start minus lead time.
--   * Staff display name, and a live membership check so that suspending a
--     staff member takes effect at once instead of when their token expires.
--   * Delivery-member list for the cashier's assign step (names only).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- Branch tax profile. Owner-only table; staff see GSTIN only on an issued
-- invoice. invoice_prefix is at most 3 characters so that
-- PREFIX/26-27/000001 stays inside the 16-character GST limit.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS restaurent.branch_tax_profile (
  tenant_id      uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id      uuid NOT NULL,
  legal_name     text NOT NULL CHECK (length(btrim(legal_name)) BETWEEN 1 AND 200),
  address        text NOT NULL CHECK (length(btrim(address)) BETWEEN 1 AND 500),
  gstin          text NOT NULL
                 CHECK (gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  scheme         text NOT NULL DEFAULT 'regular'
                 CHECK (scheme IN ('regular','composition')),
  invoice_prefix text NOT NULL CHECK (invoice_prefix ~ '^[A-Z0-9]{1,3}$'),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, branch_id),
  -- Two branches can share one GSTIN, so a prefix is unique in the tenant.
  UNIQUE (tenant_id, invoice_prefix),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id)
    ON DELETE CASCADE
);

-- Counter rows are touched only by restaurent_app.issue_order_invoice (no restaurent_core
-- grant). Keyed by prefix, so changing the prefix starts a new series and
-- changing it back continues the old one: a number is never reused.
CREATE TABLE IF NOT EXISTS restaurent.invoice_counter (
  tenant_id      uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  invoice_prefix text NOT NULL,
  financial_year text NOT NULL,
  last_number    integer NOT NULL CHECK (last_number BETWEEN 1 AND 999999),
  PRIMARY KEY (tenant_id, invoice_prefix, financial_year)
);

ALTER TABLE restaurent.branch_tax_profile ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.branch_tax_profile FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.invoice_counter    ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.invoice_counter    FORCE  ROW LEVEL SECURITY;
REVOKE ALL ON restaurent.branch_tax_profile, restaurent.invoice_counter FROM PUBLIC;
REVOKE ALL ON restaurent.branch_tax_profile, restaurent.invoice_counter FROM anon;
REVOKE ALL ON restaurent.branch_tax_profile, restaurent.invoice_counter FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON restaurent.branch_tax_profile TO restaurent_core;
GRANT SELECT ON restaurent.branch_tax_profile TO restaurent_definer;
GRANT SELECT, INSERT, UPDATE ON restaurent.invoice_counter TO restaurent_definer;

DROP POLICY IF EXISTS branch_tax_profile_select ON restaurent.branch_tax_profile;
CREATE POLICY branch_tax_profile_select ON restaurent.branch_tax_profile
  FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'owner');
DROP POLICY IF EXISTS branch_tax_profile_insert ON restaurent.branch_tax_profile;
CREATE POLICY branch_tax_profile_insert ON restaurent.branch_tax_profile
  FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'owner');
DROP POLICY IF EXISTS branch_tax_profile_update ON restaurent.branch_tax_profile;
CREATE POLICY branch_tax_profile_update ON restaurent.branch_tax_profile
  FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'owner')
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'owner');
DROP POLICY IF EXISTS branch_tax_profile_definer_select ON restaurent.branch_tax_profile;
CREATE POLICY branch_tax_profile_definer_select ON restaurent.branch_tax_profile
  FOR SELECT TO restaurent_definer USING (true);
DROP POLICY IF EXISTS invoice_counter_definer_all ON restaurent.invoice_counter;
CREATE POLICY invoice_counter_definer_all ON restaurent.invoice_counter
  FOR ALL TO restaurent_definer USING (true) WITH CHECK (true);

-- ----------------------------------------------------------------------------
-- Invoice snapshot on the order.
-- ----------------------------------------------------------------------------
ALTER TABLE restaurent.orders
  ADD COLUMN IF NOT EXISTS invoice_number text,
  ADD COLUMN IF NOT EXISTS invoice_type text
    CHECK (invoice_type IS NULL OR invoice_type IN ('tax_invoice','bill_of_supply')),
  ADD COLUMN IF NOT EXISTS invoice_issued_at timestamptz,
  ADD COLUMN IF NOT EXISTS invoice_seller jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS orders_invoice_number_uidx
  ON restaurent.orders (tenant_id, invoice_number) WHERE invoice_number IS NOT NULL;

ALTER TABLE restaurent.order_item ADD COLUMN IF NOT EXISTS hsn_sac text;

-- An issued invoice never changes, and restaurent_core can never write one
-- directly: only the definer function below may fill these columns.
CREATE OR REPLACE FUNCTION restaurent_app.guard_order_invoice() RETURNS trigger
LANGUAGE plpgsql SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.invoice_number IS NOT NULL AND current_user = 'restaurent_core' THEN
      RAISE EXCEPTION 'FORBIDDEN_SCOPE: invoices are issued by restaurent_app.issue_order_invoice'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.invoice_number, NEW.invoice_type, NEW.invoice_issued_at, NEW.invoice_seller)
     IS DISTINCT FROM
     (OLD.invoice_number, OLD.invoice_type, OLD.invoice_issued_at, OLD.invoice_seller)
     AND (OLD.invoice_number IS NOT NULL OR current_user = 'restaurent_core') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: an issued invoice cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION restaurent_app.guard_order_invoice() FROM PUBLIC;
DROP TRIGGER IF EXISTS orders_guard_invoice ON restaurent.orders;
CREATE TRIGGER orders_guard_invoice BEFORE INSERT OR UPDATE ON restaurent.orders
  FOR EACH ROW EXECUTE FUNCTION restaurent_app.guard_order_invoice();

-- Issue the invoice for an accepted order. Runs in the acceptance
-- transaction: a rollback also rolls the counter back, so the series has no
-- gaps. Repeat calls return the existing number. Returns NULL (plain bill)
-- when the branch has no tax profile or the order was priced without GST.
CREATE OR REPLACE FUNCTION restaurent_app.issue_order_invoice(p_order_id uuid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE
  v_order   restaurent.orders%ROWTYPE;
  v_profile restaurent.branch_tax_profile%ROWTYPE;
  v_today   date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_start   integer;
  v_fy      text;
  v_n       integer;
  v_number  text;
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('owner','manager','cashier') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: staff role required' USING ERRCODE = '42501';
  END IF;
  SELECT o.* INTO v_order FROM restaurent.orders o
   WHERE o.id = p_order_id AND o.tenant_id = restaurent_app.tenant_id()
     AND restaurent_app.branch_ok(o.branch_id)
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: order not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_order.invoice_number IS NOT NULL THEN RETURN v_order.invoice_number; END IF;
  IF v_order.state NOT IN ('accepted','scheduled') THEN
    RAISE EXCEPTION 'STATE_CONFLICT: invoice is issued at acceptance, order is %', v_order.state
      USING ERRCODE = 'P0001';
  END IF;
  SELECT p.* INTO v_profile FROM restaurent.branch_tax_profile p
   WHERE p.tenant_id = v_order.tenant_id AND p.branch_id = v_order.branch_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Regular scheme needs tax on the order; composition must have none.
  IF (v_profile.scheme = 'regular')
     IS DISTINCT FROM (coalesce(v_order.quote_snapshot->>'gst_enabled', 'false') = 'true') THEN
    RETURN NULL;
  END IF;

  v_start := extract(year FROM v_today)::integer
             - CASE WHEN extract(month FROM v_today) < 4 THEN 1 ELSE 0 END;
  v_fy := lpad((v_start % 100)::text, 2, '0') || '-'
          || lpad(((v_start + 1) % 100)::text, 2, '0');
  INSERT INTO restaurent.invoice_counter AS c
         (tenant_id, invoice_prefix, financial_year, last_number)
  VALUES (v_order.tenant_id, v_profile.invoice_prefix, v_fy, 1)
  ON CONFLICT (tenant_id, invoice_prefix, financial_year)
  DO UPDATE SET last_number = c.last_number + 1
  RETURNING c.last_number INTO v_n;
  v_number := v_profile.invoice_prefix || '/' || v_fy || '/' || lpad(v_n::text, 6, '0');

  UPDATE restaurent.orders o
     SET invoice_number = v_number,
         invoice_type = CASE v_profile.scheme WHEN 'regular' THEN 'tax_invoice'
                                              ELSE 'bill_of_supply' END,
         invoice_issued_at = now(),
         invoice_seller = jsonb_build_object(
           'legalName', v_profile.legal_name, 'address', v_profile.address,
           'gstin', v_profile.gstin)
   WHERE o.id = v_order.id;
  RETURN v_number;
END $$;

-- ----------------------------------------------------------------------------
-- Scheduled orders: accepted-in-advance orders enter the kitchen queue at
-- slot start minus lead time. Called by Core whenever staff read the
-- kitchen or order queue, so no separate scheduler is needed. Only from
-- 'scheduled' (an unaccepted booking never auto-releases). Bookings more
-- than 6 hours past stay put for staff to close as no-show or cancelled.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restaurent_app.release_due_scheduled(p_lead_minutes integer)
RETURNS SETOF restaurent.orders
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('owner','manager','cashier','chef') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: staff role required' USING ERRCODE = '42501';
  END IF;
  IF p_lead_minutes IS NULL OR p_lead_minutes NOT BETWEEN 0 AND 1440 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: lead minutes must be 0..1440'
      USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    UPDATE restaurent.orders o SET state = 'accepted', updated_at = now()
     WHERE o.tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(o.branch_id)
       AND o.state = 'scheduled'
       AND o.scheduled_for <= now() + make_interval(mins => p_lead_minutes)
       AND o.scheduled_for > now() - interval '6 hours'
    RETURNING o.*;
END $$;

-- ----------------------------------------------------------------------------
-- Staff.
-- ----------------------------------------------------------------------------
ALTER TABLE restaurent.membership ADD COLUMN IF NOT EXISTS display_name text
  CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 80);

-- True only when the claims still match a live membership.
CREATE OR REPLACE FUNCTION restaurent_app.actor_is_active() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM restaurent.membership m
     WHERE m.id = restaurent_app.actor_id() AND m.tenant_id = restaurent_app.tenant_id()
       AND m.role = restaurent_app.role() AND m.status = 'active'
       AND m.branch_id IS NOT DISTINCT FROM restaurent_app.branch_id())
$$;

CREATE OR REPLACE FUNCTION restaurent_app.list_delivery_members()
RETURNS TABLE (membership_id uuid, branch_id uuid, display_name text, phone_last4 text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('owner','manager','cashier') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: staff role required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT m.id, m.branch_id, m.display_name, right(m.phone_e164, 4)
      FROM restaurent.membership m
     WHERE m.tenant_id = restaurent_app.tenant_id() AND m.role = 'delivery'
       AND m.status = 'active' AND restaurent_app.branch_ok(m.branch_id)
     ORDER BY m.display_name NULLS LAST, m.created_at;
END $$;

-- ----------------------------------------------------------------------------
-- KOT: the order-level kitchen note ("no onion", allergy) was stored but never
-- shown to the kitchen. Appended column; still price- and contact-free.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW restaurent.chef_kot_view WITH (security_barrier = true) AS
SELECT o.id AS order_id, o.tenant_id, o.branch_id, o.order_number,
       o.order_type, o.state, o.scheduled_for, o.created_at,
       oi.id AS order_item_id, oi.item_name_snapshot,
       oi.variant_name_snapshot, oi.addons_snapshot, oi.qty, oi.notes,
       o.notes AS order_notes
FROM restaurent.orders o
JOIN restaurent.order_item oi ON oi.order_id = o.id AND oi.tenant_id = o.tenant_id
WHERE o.tenant_id = restaurent_app.tenant_id()
  AND restaurent_app.role() IN ('chef','owner','manager','cashier')
  AND restaurent_app.branch_ok(o.branch_id)
  AND o.state IN ('accepted','preparing','ready');

ALTER FUNCTION restaurent_app.issue_order_invoice(uuid) OWNER TO restaurent_definer;
ALTER FUNCTION restaurent_app.release_due_scheduled(integer) OWNER TO restaurent_definer;
ALTER FUNCTION restaurent_app.actor_is_active() OWNER TO restaurent_definer;
ALTER FUNCTION restaurent_app.list_delivery_members() OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.issue_order_invoice(uuid), restaurent_app.release_due_scheduled(integer),
  restaurent_app.actor_is_active(), restaurent_app.list_delivery_members() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.issue_order_invoice(uuid), restaurent_app.release_due_scheduled(integer),
  restaurent_app.actor_is_active(), restaurent_app.list_delivery_members() TO restaurent_core;

COMMIT;
