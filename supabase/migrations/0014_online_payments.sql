-- ============================================================================
-- PlotFarms-Restaurent — 0014_online_payments.sql
-- Phase 3 online payment and refunds (docs/state-machines sections 2 and 5,
-- docs/money section 7).
--   * Money counts as paid online only when the payment provider's own signed
--     message says so (payment_event_apply). A message that comes twice
--     counts once.
--   * Money that arrives for an order that is already closed or paid goes
--     straight back.
--   * Refunds never exceed what was paid. A refund after a GST invoice gets a
--     credit note from its own series without gaps.
--   * Core cannot write these tables itself; it can only call the functions.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS restaurent.payment_attempt (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id    uuid NOT NULL,
  order_id     uuid NOT NULL,
  customer_id  uuid,
  provider     text NOT NULL,
  provider_ref text,                 -- the provider's id for this payment
  payment_ref  text,                 -- the provider's id once it is paid
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  state        text NOT NULL DEFAULT 'created'
               CHECK (state IN ('created','paid','failed','expired')),
  checkout     jsonb,
  expires_at   timestamptz NOT NULL,
  paid_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_ref),
  FOREIGN KEY (tenant_id, branch_id, order_id)
    REFERENCES restaurent.orders (tenant_id, branch_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS payment_attempt_order_idx ON restaurent.payment_attempt (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payment_attempt_open_idx
  ON restaurent.payment_attempt (tenant_id, expires_at) WHERE state = 'created';

CREATE TABLE IF NOT EXISTS restaurent.payment_event (
  provider    text NOT NULL,
  event_id    text NOT NULL,
  tenant_id   uuid REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  outcome     text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, event_id)
);

CREATE TABLE IF NOT EXISTS restaurent.refund (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id             uuid NOT NULL,
  order_id              uuid NOT NULL,
  customer_id           uuid,
  kind                  text NOT NULL CHECK (kind IN ('order_closed','items','overpaid')),
  amount_paise          bigint NOT NULL CHECK (amount_paise > 0),
  state                 text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','failed')),
  reason                text NOT NULL CHECK (length(btrim(reason)) > 0),
  -- refundQuote() of packages/contracts: lines, delivery, taxes taken back.
  snapshot              jsonb,
  credit_note_number    text,
  credit_note_issued_at timestamptz,
  idempotency_key       text NOT NULL,
  requested_by          uuid,
  requested_role        text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, branch_id, order_id)
    REFERENCES restaurent.orders (tenant_id, branch_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS refund_order_idx ON restaurent.refund (order_id);
CREATE UNIQUE INDEX IF NOT EXISTS refund_credit_note_uidx
  ON restaurent.refund (tenant_id, credit_note_number) WHERE credit_note_number IS NOT NULL;

-- One refund can go back over several payments (part cash, part online).
CREATE TABLE IF NOT EXISTS restaurent.refund_part (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  refund_id    uuid NOT NULL,
  payment_id   uuid NOT NULL REFERENCES restaurent.payment (id) ON DELETE CASCADE,
  method       text NOT NULL CHECK (method IN ('cash','upi','online')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  state        text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','failed')),
  provider     text,
  provider_ref text,
  payment_ref  text,
  reference    text,
  failure      text,
  settled_by   uuid,
  settled_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, refund_id) REFERENCES restaurent.refund (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS refund_part_refund_idx ON restaurent.refund_part (refund_id);
CREATE INDEX IF NOT EXISTS refund_part_payment_idx ON restaurent.refund_part (payment_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payment_attempt','payment_event','refund','refund_part'] LOOP
    EXECUTE format('ALTER TABLE restaurent.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE restaurent.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON restaurent.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON restaurent.%I TO restaurent_definer', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_definer', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR ALL TO restaurent_definer USING (true) WITH CHECK (true)',
                   t || '_definer', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['payment_attempt','refund'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR SELECT TO restaurent_core
      USING (tenant_id = restaurent_app.tenant_id()
        AND (restaurent_app.role() IN (''owner'',''manager'',''cashier'') AND restaurent_app.branch_ok(branch_id)
             OR restaurent_app.role() = ''customer'' AND customer_id = restaurent_app.customer_id()))',
      t || '_read', t);
  END LOOP;
END $$;
GRANT SELECT ON restaurent.payment_attempt, restaurent.refund, restaurent.refund_part TO restaurent_core;
DROP POLICY IF EXISTS refund_part_read ON restaurent.refund_part;
CREATE POLICY refund_part_read ON restaurent.refund_part FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND EXISTS (SELECT 1 FROM restaurent.refund r WHERE r.id = refund_part.refund_id));

GRANT SELECT, INSERT ON restaurent.payment TO restaurent_definer;
GRANT INSERT ON restaurent.audit_log TO restaurent_definer;
DROP POLICY IF EXISTS payment_definer_select ON restaurent.payment;
CREATE POLICY payment_definer_select ON restaurent.payment FOR SELECT TO restaurent_definer USING (true);
DROP POLICY IF EXISTS payment_definer_insert ON restaurent.payment;
CREATE POLICY payment_definer_insert ON restaurent.payment FOR INSERT TO restaurent_definer WITH CHECK (true);
DROP POLICY IF EXISTS audit_log_definer_insert ON restaurent.audit_log;
CREATE POLICY audit_log_definer_insert ON restaurent.audit_log FOR INSERT TO restaurent_definer WITH CHECK (true);

-- ----------------------------------------------------------------------------
-- Internal: not callable by Core.
-- ----------------------------------------------------------------------------
-- What the order says about its money, worked out again from the rows.
CREATE OR REPLACE FUNCTION restaurent_app.internal_payment_state(p_order uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_paid bigint; v_over bigint; v_back bigint; v_open integer; v_failed integer; v_collect bigint;
BEGIN
  SELECT coalesce(sum(p.amount_paise), 0) INTO v_paid FROM restaurent.payment p
   WHERE p.order_id = p_order AND p.state IN ('paid','partially_paid');
  SELECT coalesce(sum(x.amount_paise) FILTER (WHERE r.kind = 'overpaid'), 0),
         coalesce(sum(x.amount_paise) FILTER (WHERE r.kind <> 'overpaid' AND x.state = 'done'), 0),
         count(*) FILTER (WHERE x.state = 'pending'), count(*) FILTER (WHERE x.state = 'failed')
    INTO v_over, v_back, v_open, v_failed
    FROM restaurent.refund r JOIN restaurent.refund_part x ON x.refund_id = r.id WHERE r.order_id = p_order;
  SELECT o.collect_amount_paise INTO v_collect FROM restaurent.orders o WHERE o.id = p_order;
  UPDATE restaurent.orders SET updated_at = now(), payment_state =
    CASE WHEN v_failed > 0 THEN 'refund_failed'
         WHEN v_open > 0 THEN 'refund_pending'
         WHEN v_back > 0 AND v_back >= v_paid - v_over THEN 'refunded'
         WHEN v_back > 0 THEN 'partially_refunded'
         WHEN v_paid - v_over <= 0 THEN 'unpaid'
         WHEN v_collect > 0 THEN 'partially_paid' ELSE 'paid' END
   WHERE id = p_order;
END $$;

-- Write a refund: header, credit note, and which payment each rupee goes back
-- to (online first). The order row must be locked by the caller.
CREATE OR REPLACE FUNCTION restaurent_app.internal_refund(
  p_order uuid, p_kind text, p_amount bigint, p_snapshot jsonb, p_reason text, p_key text, p_payment uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE o restaurent.orders%ROWTYPE; v_id uuid; v_left bigint := p_amount; v_take bigint; p record;
        v_prefix text; v_fy text; v_n integer; v_start integer;
        v_today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
  SELECT x.* INTO o FROM restaurent.orders x WHERE x.id = p_order;
  INSERT INTO restaurent.refund (tenant_id, branch_id, order_id, customer_id, kind, amount_paise, reason,
                                 snapshot, idempotency_key, requested_by, requested_role)
  VALUES (o.tenant_id, o.branch_id, o.id, o.customer_id, p_kind, p_amount, p_reason, p_snapshot, p_key,
          restaurent_app.actor_id(), restaurent_app.role())
  RETURNING id INTO v_id;
  FOR p IN
    SELECT y.id, y.method, y.reference, y.amount_paise - coalesce((SELECT sum(x.amount_paise)
             FROM restaurent.refund_part x WHERE x.payment_id = y.id), 0) AS free,
           (SELECT a.provider FROM restaurent.payment_attempt a
             WHERE a.order_id = y.order_id AND a.payment_ref = y.reference AND y.method = 'online') AS provider
      FROM restaurent.payment y
     WHERE y.order_id = o.id AND y.state IN ('paid','partially_paid')
       AND (p_payment IS NULL OR y.id = p_payment)
     ORDER BY y.method = 'online' DESC, y.created_at DESC
  LOOP
    v_take := least(v_left, p.free);
    CONTINUE WHEN v_take <= 0;
    INSERT INTO restaurent.refund_part (tenant_id, refund_id, payment_id, method, amount_paise, provider, payment_ref)
    VALUES (o.tenant_id, v_id, p.id, p.method, v_take, p.provider,
            CASE WHEN p.method = 'online' THEN p.reference END);
    v_left := v_left - v_take;
    EXIT WHEN v_left = 0;
  END LOOP;
  IF v_left > 0 THEN
    RAISE EXCEPTION 'REFUND_EXCEEDS_PAID: that is more than was paid' USING ERRCODE = 'P0001';
  END IF;
  -- Credit note against an issued invoice, numbered PREFIX/26-27/CN0001.
  IF o.invoice_number IS NOT NULL AND p_kind <> 'overpaid' THEN
    v_prefix := split_part(o.invoice_number, '/', 1);
    v_start := extract(year FROM v_today)::integer - CASE WHEN extract(month FROM v_today) < 4 THEN 1 ELSE 0 END;
    v_fy := lpad((v_start % 100)::text, 2, '0') || '-' || lpad(((v_start + 1) % 100)::text, 2, '0');
    INSERT INTO restaurent.invoice_counter AS c (tenant_id, invoice_prefix, financial_year, last_number)
    VALUES (o.tenant_id, v_prefix || '/CN', v_fy, 1)
    ON CONFLICT (tenant_id, invoice_prefix, financial_year) DO UPDATE SET last_number = c.last_number + 1
    RETURNING c.last_number INTO v_n;
    IF v_n > 9999 THEN
      RAISE EXCEPTION 'STATE_CONFLICT: the credit note series is full; change the invoice prefix' USING ERRCODE = 'P0001';
    END IF;
    UPDATE restaurent.refund SET credit_note_number = v_prefix || '/' || v_fy || '/CN' || lpad(v_n::text, 4, '0'),
           credit_note_issued_at = now() WHERE id = v_id;
  END IF;
  PERFORM restaurent_app.internal_payment_state(o.id);
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION restaurent_app.internal_settle(
  p_part uuid, p_ok boolean, p_ref text, p_reference text, p_failure text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_refund uuid; v_order uuid;
BEGIN
  UPDATE restaurent.refund_part SET state = CASE WHEN p_ok THEN 'done' ELSE 'failed' END,
         provider_ref = coalesce(p_ref, provider_ref), reference = coalesce(p_reference, reference),
         failure = CASE WHEN p_ok THEN NULL ELSE left(p_failure, 300) END,
         settled_by = restaurent_app.actor_id(), settled_at = now()
   WHERE id = p_part RETURNING refund_id INTO v_refund;
  UPDATE restaurent.refund r SET state = (
    SELECT CASE WHEN bool_or(x.state = 'failed') THEN 'failed' WHEN bool_and(x.state = 'done') THEN 'done'
                ELSE 'pending' END FROM restaurent.refund_part x WHERE x.refund_id = r.id)
   WHERE r.id = v_refund RETURNING r.order_id INTO v_order;
  PERFORM restaurent_app.internal_payment_state(v_order);
END $$;

-- ----------------------------------------------------------------------------
-- Called by Core.
-- ----------------------------------------------------------------------------
-- Start paying what is still open on an order. An unfinished attempt for the
-- same amount is used again.
CREATE OR REPLACE FUNCTION restaurent_app.online_payment_start(p_order uuid, p_provider text, p_minutes integer)
RETURNS SETOF restaurent.payment_attempt
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE o restaurent.orders%ROWTYPE; a restaurent.payment_attempt%ROWTYPE;
BEGIN
  SELECT x.* INTO o FROM restaurent.orders x
   WHERE x.id = p_order AND x.tenant_id = restaurent_app.tenant_id()
     AND (restaurent_app.role() = 'customer' AND x.customer_id = restaurent_app.customer_id()
          OR restaurent_app.role() IN ('owner','manager','cashier') AND restaurent_app.branch_ok(x.branch_id))
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: order not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT restaurent_app.module_on(o.tenant_id, 'online_payment') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: online payment is switched off' USING ERRCODE = '42501';
  END IF;
  IF o.state IN ('rejected','cancelled','void','no_show') OR o.collect_amount_paise <= 0 THEN
    RAISE EXCEPTION 'STATE_CONFLICT: there is nothing to pay on this order' USING ERRCODE = 'P0001';
  END IF;
  SELECT x.* INTO a FROM restaurent.payment_attempt x
   WHERE x.order_id = o.id AND x.state = 'created' AND x.provider = p_provider
     AND x.amount_paise = o.collect_amount_paise AND x.expires_at > now() + interval '2 minutes'
   ORDER BY x.created_at DESC LIMIT 1;
  IF NOT FOUND THEN
    INSERT INTO restaurent.payment_attempt (tenant_id, branch_id, order_id, customer_id, provider, amount_paise, expires_at)
    VALUES (o.tenant_id, o.branch_id, o.id, o.customer_id, p_provider, o.collect_amount_paise,
            now() + make_interval(mins => p_minutes)) RETURNING * INTO a;
    UPDATE restaurent.orders SET payment_state = 'payment_pending', updated_at = now()
     WHERE id = o.id AND payment_state = 'unpaid';
  END IF;
  RETURN NEXT a;
END $$;

CREATE OR REPLACE FUNCTION restaurent_app.online_payment_opened(p_attempt uuid, p_ref text, p_checkout jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  UPDATE restaurent.payment_attempt SET provider_ref = p_ref, checkout = p_checkout
   WHERE id = p_attempt AND tenant_id = restaurent_app.tenant_id() AND provider_ref IS NULL;
END $$;

-- Attempts nobody finished. The order goes back to "not paid", so that it can
-- be paid again or at the counter.
CREATE OR REPLACE FUNCTION restaurent_app.online_payment_sweep() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  UPDATE restaurent.payment_attempt SET state = 'expired'
   WHERE tenant_id = restaurent_app.tenant_id() AND state = 'created' AND expires_at < now();
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n > 0 THEN
    UPDATE restaurent.orders o SET payment_state = 'unpaid', updated_at = now()
     WHERE o.tenant_id = restaurent_app.tenant_id() AND o.payment_state = 'payment_pending'
       AND NOT EXISTS (SELECT 1 FROM restaurent.payment_attempt a WHERE a.order_id = o.id AND a.state = 'created');
  END IF;
  RETURN v_n;
END $$;

-- The provider's message, after Core has checked its signature. It runs with
-- the role 'provider' and no restaurant: the payment itself says which one.
CREATE OR REPLACE FUNCTION restaurent_app.payment_event_apply(
  p_provider text, p_event text, p_kind text, p_ref text, p_payment_ref text, p_amount bigint, p_failure text)
RETURNS TABLE (outcome text, tenant_id uuid, order_id uuid, refund_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
#variable_conflict use_column
DECLARE a restaurent.payment_attempt%ROWTYPE; o restaurent.orders%ROWTYPE; x restaurent.refund_part%ROWTYPE;
        v_payment uuid; v_use bigint; v_refund uuid; v_out text; v_order uuid;
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'provider' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: provider messages only' USING ERRCODE = '42501';
  END IF;
  -- The same message twice, even at the same moment: the second one waits
  -- here and then finds the first.
  INSERT INTO restaurent.payment_event (provider, event_id, kind, outcome)
  VALUES (p_provider, p_event, p_kind, 'received') ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'duplicate'::text, e.tenant_id, NULL::uuid, NULL::uuid
      FROM restaurent.payment_event e WHERE e.provider = p_provider AND e.event_id = p_event;
    RETURN;
  END IF;

  IF p_kind IN ('refund_done','refund_failed') THEN
    SELECT y.* INTO x FROM restaurent.refund_part y
     WHERE y.provider = p_provider AND (y.provider_ref = p_ref OR y.id::text = p_ref) FOR UPDATE;
    IF NOT FOUND THEN v_out := 'unknown';
    ELSIF x.state = 'done' THEN v_out := 'already_done';
    ELSE
      SELECT r.order_id, r.id INTO v_order, v_refund FROM restaurent.refund r WHERE r.id = x.refund_id;
      PERFORM 1 FROM restaurent.orders WHERE id = v_order FOR UPDATE;
      PERFORM restaurent_app.internal_settle(x.id, p_kind = 'refund_done', NULL, NULL, p_failure);
      v_out := p_kind;
      INSERT INTO restaurent.audit_log (tenant_id, branch_id, actor_role, action, entity_type, entity_id, detail)
      SELECT o2.tenant_id, o2.branch_id, 'provider', 'payment.' || p_kind, 'orders', o2.id,
             jsonb_build_object('amountPaise', x.amount_paise, 'provider', p_provider)
        FROM restaurent.orders o2 WHERE o2.id = v_order;
    END IF;
    UPDATE restaurent.payment_event SET outcome = v_out, tenant_id = x.tenant_id
     WHERE provider = p_provider AND event_id = p_event;
    RETURN QUERY SELECT v_out, x.tenant_id, v_order, v_refund;
    RETURN;
  END IF;

  -- Order first, then attempt: the same order as everywhere else.
  SELECT y.* INTO a FROM restaurent.payment_attempt y WHERE y.provider = p_provider AND y.provider_ref = p_ref;
  IF NOT FOUND THEN
    -- Core rolls this back, so that the message is taken when it comes again.
    RETURN QUERY SELECT 'unknown'::text, NULL::uuid, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;
  SELECT y.* INTO o FROM restaurent.orders y WHERE y.id = a.order_id FOR UPDATE;
  SELECT y.* INTO a FROM restaurent.payment_attempt y WHERE y.id = a.id FOR UPDATE;
  IF a.state = 'paid' THEN
    v_out := 'already_paid';
  ELSIF p_kind = 'payment_failed' THEN
    v_out := 'payment_failed';
    UPDATE restaurent.payment_attempt SET state = 'failed' WHERE id = a.id;
    UPDATE restaurent.orders SET payment_state = 'unpaid', updated_at = now()
     WHERE id = o.id AND payment_state = 'payment_pending' AND NOT EXISTS (
       SELECT 1 FROM restaurent.payment_attempt z WHERE z.order_id = o.id AND z.state = 'created');
  ELSIF p_kind = 'payment_paid' THEN
    IF p_amount IS NULL OR p_amount <= 0 OR coalesce(p_payment_ref, '') = '' THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: a paid message needs an amount and a payment id' USING ERRCODE = '22023';
    END IF;
    UPDATE restaurent.payment_attempt SET state = 'paid', paid_at = now(), payment_ref = p_payment_ref WHERE id = a.id;
    v_use := least(p_amount, o.collect_amount_paise);
    INSERT INTO restaurent.payment (tenant_id, branch_id, order_id, customer_id, method, state, amount_paise, reference)
    VALUES (o.tenant_id, o.branch_id, o.id, o.customer_id, 'online',
            CASE WHEN v_use < o.collect_amount_paise THEN 'partially_paid' ELSE 'paid' END, p_amount, p_payment_ref)
    RETURNING id INTO v_payment;
    IF o.state IN ('rejected','cancelled','void','no_show') THEN
      v_refund := restaurent_app.internal_refund(o.id, 'order_closed', p_amount, NULL,
        'paid after the order was closed', 'late:' || a.id, v_payment);
      v_out := 'refunding_closed_order';
    ELSE
      UPDATE restaurent.orders SET collect_amount_paise = collect_amount_paise - v_use WHERE id = o.id;
      PERFORM restaurent_app.internal_payment_state(o.id);
      v_out := 'paid';
      IF p_amount > v_use THEN
        v_refund := restaurent_app.internal_refund(o.id, 'overpaid', p_amount - v_use, NULL,
          'paid more than was due', 'over:' || a.id, v_payment);
        v_out := 'paid_refunding_extra';
      END IF;
    END IF;
    INSERT INTO restaurent.audit_log (tenant_id, branch_id, actor_role, action, entity_type, entity_id, detail)
    VALUES (o.tenant_id, o.branch_id, 'provider', 'payment.online', 'orders', o.id,
            jsonb_build_object('amountPaise', p_amount, 'provider', p_provider, 'outcome', v_out));
  ELSE
    v_out := 'ignored';
  END IF;
  UPDATE restaurent.payment_event SET outcome = v_out, tenant_id = o.tenant_id
   WHERE provider = p_provider AND event_id = p_event;
  RETURN QUERY SELECT v_out, o.tenant_id, o.id, v_refund;
END $$;

-- What has been paid and given back on an order (Core works out the quote).
CREATE OR REPLACE FUNCTION restaurent_app.refund_open(
  p_order uuid, p_kind text, p_amount bigint, p_snapshot jsonb, p_reason text, p_key text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE o restaurent.orders%ROWTYPE; v_id uuid; v_old bigint;
BEGIN
  SELECT x.* INTO o FROM restaurent.orders x
   WHERE x.id = p_order AND x.tenant_id = restaurent_app.tenant_id()
     AND (restaurent_app.role() = 'customer' AND x.customer_id = restaurent_app.customer_id()
          OR restaurent_app.role() IN ('owner','manager','cashier','pa') AND restaurent_app.branch_ok(x.branch_id))
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: order not found' USING ERRCODE = 'P0002'; END IF;
  SELECT r.id, r.amount_paise INTO v_id, v_old FROM restaurent.refund r
   WHERE r.tenant_id = o.tenant_id AND r.idempotency_key = p_key;
  IF FOUND THEN
    IF v_old <> p_amount THEN
      RAISE EXCEPTION 'STATE_CONFLICT: this key was used for another refund' USING ERRCODE = 'P0001';
    END IF;
    RETURN v_id;
  END IF;
  -- Closing an order gives everything back, whoever closed it. Anything else
  -- is for the owner or the manager.
  IF NOT (p_kind = 'order_closed' AND o.state IN ('rejected','cancelled','void')
          OR p_kind = 'items' AND restaurent_app.role() IN ('owner','manager')) THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: owner or manager required for a refund' USING ERRCODE = '42501';
  END IF;
  RETURN restaurent_app.internal_refund(o.id, p_kind, p_amount, p_snapshot, p_reason, p_key, NULL);
END $$;

-- Cash or UPI handed back at the counter.
CREATE OR REPLACE FUNCTION restaurent_app.refund_settle(p_part uuid, p_reference text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE x restaurent.refund_part%ROWTYPE; v_order uuid;
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('owner','manager') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: owner or manager required' USING ERRCODE = '42501';
  END IF;
  SELECT r.order_id INTO v_order FROM restaurent.refund r JOIN restaurent.refund_part y ON y.refund_id = r.id
   WHERE y.id = p_part AND r.tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(r.branch_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: refund not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM 1 FROM restaurent.orders WHERE id = v_order FOR UPDATE;
  SELECT y.* INTO x FROM restaurent.refund_part y WHERE y.id = p_part FOR UPDATE;
  IF x.state = 'done' THEN RETURN; END IF;
  IF x.method = 'online' AND x.state <> 'failed' THEN
    RAISE EXCEPTION 'STATE_CONFLICT: an online refund is closed by the payment company' USING ERRCODE = 'P0001';
  END IF;
  PERFORM restaurent_app.internal_settle(x.id, true, NULL,
    coalesce(p_reference, CASE WHEN x.method = 'online' THEN 'paid back by hand' END), NULL);
END $$;

-- Online refunds that still have to be asked for, or asked for again.
CREATE OR REPLACE FUNCTION restaurent_app.refund_to_send(p_refund uuid, p_retry boolean)
RETURNS SETOF restaurent.refund_part
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_order uuid;
BEGIN
  SELECT r.order_id INTO v_order FROM restaurent.refund r
   WHERE r.id = p_refund AND (restaurent_app.role() = 'provider'
         OR r.tenant_id = restaurent_app.tenant_id()
            AND (restaurent_app.role() = 'customer' AND r.customer_id = restaurent_app.customer_id()
                 OR restaurent_app.role() IN ('owner','manager','cashier','pa') AND restaurent_app.branch_ok(r.branch_id)));
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: refund not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM 1 FROM restaurent.orders WHERE id = v_order FOR UPDATE;
  IF p_retry AND restaurent_app.role() IN ('owner','manager') THEN
    UPDATE restaurent.refund_part SET state = 'pending', failure = NULL, provider_ref = NULL
     WHERE refund_id = p_refund AND state = 'failed' AND method = 'online';
    UPDATE restaurent.refund SET state = 'pending' WHERE id = p_refund AND state = 'failed';
    PERFORM restaurent_app.internal_payment_state(v_order);
  END IF;
  RETURN QUERY SELECT x.* FROM restaurent.refund_part x
    WHERE x.refund_id = p_refund AND x.method = 'online' AND x.state = 'pending' AND x.provider_ref IS NULL;
END $$;

-- The provider took the refund (its id), or refused it.
CREATE OR REPLACE FUNCTION restaurent_app.refund_sent(p_part uuid, p_ref text, p_failure text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_order uuid;
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'provider' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: provider answers only' USING ERRCODE = '42501';
  END IF;
  IF p_failure IS NULL THEN
    UPDATE restaurent.refund_part SET provider_ref = p_ref WHERE id = p_part AND state = 'pending';
  ELSE
    SELECT r.order_id INTO v_order FROM restaurent.refund r JOIN restaurent.refund_part y ON y.refund_id = r.id
     WHERE y.id = p_part AND y.state = 'pending';
    IF FOUND THEN
      PERFORM 1 FROM restaurent.orders WHERE id = v_order FOR UPDATE;
      PERFORM restaurent_app.internal_settle(p_part, false, NULL, NULL, p_failure);
    END IF;
  END IF;
END $$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['internal_payment_state(uuid)',
      'internal_refund(uuid, text, bigint, jsonb, text, text, uuid)',
      'internal_settle(uuid, boolean, text, text, text)', 'online_payment_start(uuid, text, integer)',
      'online_payment_opened(uuid, text, jsonb)', 'online_payment_sweep()',
      'payment_event_apply(text, text, text, text, text, bigint, text)',
      'refund_open(uuid, text, bigint, jsonb, text, text)', 'refund_settle(uuid, text)',
      'refund_to_send(uuid, boolean)', 'refund_sent(uuid, text, text)'] LOOP
    EXECUTE format('ALTER FUNCTION restaurent_app.%s OWNER TO restaurent_definer', f);
    EXECUTE format('REVOKE ALL ON FUNCTION restaurent_app.%s FROM PUBLIC, anon, authenticated', f);
    IF f NOT LIKE 'internal%' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION restaurent_app.%s TO restaurent_core', f);
    END IF;
  END LOOP;
END $$;

COMMIT;
