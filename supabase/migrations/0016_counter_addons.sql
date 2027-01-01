-- ============================================================================
-- PlotFarms-Restaurent — 0016_counter_addons.sql
-- Counter and kitchen add-ons (docs/add-ons.md). Each one has its own switch
-- in public_config.modules and is off until the owner turns it on:
--   discounts        a one-time approval code for a discount above a limit
--   day_close        the cash drawer, from opening float to counted cash
--   pause_orders     no new orders from customers for a while
--   kitchen_display  the kitchen sees since when a ticket is waiting
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------- pause --
CREATE TABLE IF NOT EXISTS restaurent.branch_pause (
  tenant_id    uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id    uuid NOT NULL,
  paused_until timestamptz,
  reason       text CHECK (reason IS NULL OR length(reason) <= 200),
  set_by       uuid,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, branch_id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id) ON DELETE CASCADE
);

-- ------------------------------------------------------------ approvals --
-- The manager or owner makes a code on their own phone and says it to the
-- cashier. It works once, for a short time and up to a limit. Only its
-- keyed hash is kept.
CREATE TABLE IF NOT EXISTS restaurent.discount_approval (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id      uuid NOT NULL,
  code_hmac      text NOT NULL,
  max_percent_bp integer NOT NULL CHECK (max_percent_bp BETWEEN 1 AND 10000),
  approved_by    uuid NOT NULL,
  approved_role  text NOT NULL CHECK (approved_role IN ('owner','manager')),
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  used_by        uuid,
  order_id       uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS discount_approval_code_idx
  ON restaurent.discount_approval (tenant_id, branch_id, code_hmac);

-- ---------------------------------------------------------- cash drawer --
-- One drawer is open per branch at a time. What should be in it counts from
-- the moment it was opened, so a night that runs past midnight stays one day.
CREATE TABLE IF NOT EXISTS restaurent.cash_day (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id      uuid NOT NULL,
  opening_paise  bigint NOT NULL CHECK (opening_paise BETWEEN 0 AND 100000000000),
  opened_by      uuid NOT NULL,
  opened_at      timestamptz NOT NULL DEFAULT now(),
  closed_by      uuid,
  closed_at      timestamptz,
  counted_paise  bigint CHECK (counted_paise >= 0),
  expected_paise bigint,
  summary        jsonb,
  note           text,
  UNIQUE (tenant_id, id),
  CHECK ((closed_at IS NULL) = (counted_paise IS NULL) AND (closed_at IS NULL) = (expected_paise IS NULL)),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS cash_day_open_uidx
  ON restaurent.cash_day (tenant_id, branch_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS cash_day_list_idx ON restaurent.cash_day (tenant_id, branch_id, opened_at DESC);

-- Cash put in or taken out that is not a sale: change from the bank, milk.
CREATE TABLE IF NOT EXISTS restaurent.cash_move (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id       uuid NOT NULL,
  cash_day_id     uuid NOT NULL,
  amount_paise    bigint NOT NULL CHECK (amount_paise <> 0), -- below 0 = taken out
  reason          text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
  idempotency_key text NOT NULL,
  created_by      uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, cash_day_id) REFERENCES restaurent.cash_day (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cash_move_day_idx ON restaurent.cash_move (cash_day_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['branch_pause','discount_approval','cash_day','cash_move'] LOOP
    EXECUTE format('ALTER TABLE restaurent.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE restaurent.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON restaurent.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_definer', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR ALL TO restaurent_definer USING (true) WITH CHECK (true)',
                   t || '_definer', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_front', t);
  END LOOP;
  -- The cashier counts without being told the result, so closed drawers and
  -- their difference are for the owner and the manager.
  EXECUTE 'CREATE POLICY cash_day_front ON restaurent.cash_day FOR SELECT TO restaurent_core
    USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
           AND (restaurent_app.role() IN (''owner'',''manager'')
                OR restaurent_app.role() = ''cashier'' AND closed_at IS NULL))';
  EXECUTE 'CREATE POLICY cash_move_front ON restaurent.cash_move FOR SELECT TO restaurent_core
    USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
           AND restaurent_app.role() IN (''owner'',''manager'',''cashier''))';
  EXECUTE 'CREATE POLICY branch_pause_front ON restaurent.branch_pause FOR ALL TO restaurent_core
    USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
           AND restaurent_app.role() IN (''owner'',''manager'',''cashier''))
    WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
           AND restaurent_app.role() IN (''owner'',''manager'',''cashier''))';
  EXECUTE 'CREATE POLICY discount_approval_front ON restaurent.discount_approval FOR SELECT TO restaurent_core
    USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
           AND restaurent_app.role() IN (''owner'',''manager'',''cashier''))';
END $$;
DROP POLICY IF EXISTS cash_day_open ON restaurent.cash_day;
CREATE POLICY cash_day_open ON restaurent.cash_day FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
              AND restaurent_app.role() IN ('owner','manager','cashier')
              AND opened_by = restaurent_app.actor_id() AND closed_at IS NULL);
DROP POLICY IF EXISTS cash_move_insert ON restaurent.cash_move;
CREATE POLICY cash_move_insert ON restaurent.cash_move FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
              AND restaurent_app.role() IN ('owner','manager','cashier')
              AND created_by = restaurent_app.actor_id()
              AND EXISTS (SELECT 1 FROM restaurent.cash_day d
                           WHERE d.id = cash_day_id AND d.branch_id = cash_move.branch_id AND d.closed_at IS NULL));
DROP POLICY IF EXISTS discount_approval_insert ON restaurent.discount_approval;
CREATE POLICY discount_approval_insert ON restaurent.discount_approval FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
              AND restaurent_app.role() IN ('owner','manager')
              AND approved_by = restaurent_app.actor_id() AND approved_role = restaurent_app.role()
              AND used_at IS NULL);
GRANT SELECT, INSERT, UPDATE ON restaurent.branch_pause TO restaurent_core;
GRANT SELECT, INSERT ON restaurent.discount_approval, restaurent.cash_day, restaurent.cash_move TO restaurent_core;
GRANT SELECT ON restaurent.branch_pause, restaurent.cash_move TO restaurent_definer;
GRANT SELECT, UPDATE ON restaurent.discount_approval, restaurent.cash_day TO restaurent_definer;

-- Until when a branch takes no new orders. Anybody may ask, customers too;
-- the reason is for staff only and is not given out here.
CREATE OR REPLACE FUNCTION restaurent_app.branch_paused_until(p_branch uuid) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
  SELECT p.paused_until FROM restaurent.branch_pause p
   WHERE p.tenant_id = restaurent_app.tenant_id() AND p.branch_id = p_branch AND p.paused_until > now()
     AND restaurent_app.module_on(p.tenant_id, 'pause_orders')
$$;

-- Use an approval code: once, and only if it covers the discount.
CREATE OR REPLACE FUNCTION restaurent_app.discount_approval_use(
  p_branch uuid, p_code_hmac text, p_percent_bp integer, p_order uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v restaurent.discount_approval%ROWTYPE;
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('owner','manager','cashier')
     OR NOT restaurent_app.branch_ok(p_branch) THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: staff role required' USING ERRCODE = '42501';
  END IF;
  SELECT a.* INTO v FROM restaurent.discount_approval a
   WHERE a.tenant_id = restaurent_app.tenant_id() AND a.branch_id = p_branch AND a.code_hmac = p_code_hmac
     AND a.used_at IS NULL AND a.expires_at > now() AND a.max_percent_bp >= p_percent_bp
   ORDER BY a.created_at DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE restaurent.discount_approval SET used_at = now(), used_by = restaurent_app.actor_id(), order_id = p_order
   WHERE id = v.id;
  RETURN v.approved_by;
END $$;

-- What should be in the drawer, and what it is made of.
CREATE OR REPLACE FUNCTION restaurent_app.internal_cash_summary(p_day uuid, p_till timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
  SELECT jsonb_build_object(
      'openingPaise', d.opening_paise, 'cashSalesPaise', s.cash, 'upiSalesPaise', s.upi, 'onlineSalesPaise', s.online,
      'cashRefundsPaise', r.cash, 'addedPaise', m.added, 'takenPaise', m.taken,
      'expectedPaise', d.opening_paise + s.cash - r.cash + m.added - m.taken)
    FROM restaurent.cash_day d
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(p.amount_paise) FILTER (WHERE p.method = 'cash'), 0) AS cash,
             coalesce(sum(p.amount_paise) FILTER (WHERE p.method = 'upi'), 0) AS upi,
             coalesce(sum(p.amount_paise) FILTER (WHERE p.method = 'online'), 0) AS online
        FROM restaurent.payment p
       WHERE p.tenant_id = d.tenant_id AND p.branch_id = d.branch_id AND p.state IN ('paid','partially_paid')
         AND p.created_at >= d.opened_at AND p.created_at < p_till) s
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(x.amount_paise), 0) AS cash
        FROM restaurent.refund_part x JOIN restaurent.refund f ON f.id = x.refund_id
       WHERE f.tenant_id = d.tenant_id AND f.branch_id = d.branch_id AND x.method = 'cash' AND x.state = 'done'
         AND x.settled_at >= d.opened_at AND x.settled_at < p_till) r
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(c.amount_paise) FILTER (WHERE c.amount_paise > 0), 0) AS added,
             coalesce(-sum(c.amount_paise) FILTER (WHERE c.amount_paise < 0), 0) AS taken
        FROM restaurent.cash_move c WHERE c.cash_day_id = d.id) m
   WHERE d.id = p_day
$$;

CREATE OR REPLACE FUNCTION restaurent_app.cash_day_expected(p_day uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('owner','manager')
     OR NOT EXISTS (SELECT 1 FROM restaurent.cash_day d WHERE d.id = p_day
                     AND d.tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(d.branch_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: owner or manager required' USING ERRCODE = '42501';
  END IF;
  RETURN restaurent_app.internal_cash_summary(p_day, 'infinity');
END $$;

CREATE OR REPLACE FUNCTION restaurent_app.cash_day_close(p_day uuid, p_counted bigint, p_note text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v restaurent.cash_day%ROWTYPE; v_sum jsonb; v_at timestamptz := clock_timestamp();
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('owner','manager','cashier')
     OR p_counted IS NULL OR p_counted < 0 THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: staff role required' USING ERRCODE = '42501';
  END IF;
  SELECT d.* INTO v FROM restaurent.cash_day d
   WHERE d.id = p_day AND d.tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(d.branch_id) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: cash drawer not found' USING ERRCODE = 'P0002'; END IF;
  IF v.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'STATE_CONFLICT: this day is already closed' USING ERRCODE = 'P0001';
  END IF;
  v_sum := restaurent_app.internal_cash_summary(p_day, v_at);
  UPDATE restaurent.cash_day SET closed_at = v_at, closed_by = restaurent_app.actor_id(), counted_paise = p_counted,
         expected_paise = (v_sum->>'expectedPaise')::bigint, summary = v_sum, note = p_note
   WHERE id = p_day;
END $$;

-- -------------------------------------------------------------- kitchen --
-- kitchen_at: since when the kitchen has the ticket. An order booked for
-- tonight counts from its release, not from this morning.
CREATE OR REPLACE VIEW restaurent.chef_kot_view WITH (security_barrier = true) AS
SELECT o.id AS order_id, o.tenant_id, o.branch_id, o.order_number,
       o.order_type, o.state, o.scheduled_for, o.created_at,
       oi.id AS order_item_id, oi.item_name_snapshot,
       oi.variant_name_snapshot, oi.addons_snapshot, oi.qty, oi.notes,
       o.notes AS order_notes, o.offline_number, o.offline_kot_printed,
       coalesce((SELECT max(h.created_at) FROM restaurent.order_status_history h
                  WHERE h.tenant_id = o.tenant_id AND h.order_id = o.id AND h.state = 'accepted'),
                o.accepted_at, o.created_at) AS kitchen_at
FROM restaurent.orders o
JOIN restaurent.order_item oi ON oi.order_id = o.id AND oi.tenant_id = o.tenant_id
WHERE o.tenant_id = restaurent_app.tenant_id()
  AND restaurent_app.role() IN ('chef','owner','manager','cashier')
  AND restaurent_app.branch_ok(o.branch_id)
  AND o.state IN ('accepted','preparing','ready');

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['branch_paused_until(uuid)', 'discount_approval_use(uuid, text, integer, uuid)',
      'internal_cash_summary(uuid, timestamptz)', 'cash_day_expected(uuid)', 'cash_day_close(uuid, bigint, text)'] LOOP
    EXECUTE format('ALTER FUNCTION restaurent_app.%s OWNER TO restaurent_definer', f);
    EXECUTE format('REVOKE ALL ON FUNCTION restaurent_app.%s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION restaurent_app.branch_paused_until(uuid),
  restaurent_app.discount_approval_use(uuid, text, integer, uuid),
  restaurent_app.cash_day_expected(uuid), restaurent_app.cash_day_close(uuid, bigint, text) TO restaurent_core;

COMMIT;
