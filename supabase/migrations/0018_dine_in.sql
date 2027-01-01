-- ============================================================================
-- PlotFarms-Restaurent — 0018_dine_in.sql
-- Dine-in add-on (docs/add-ons.md), off until the owner turns it on.
--   * One row in orders is one bill of a table (order_type 'dine_in'). It
--     stays 'accepted' while people eat and becomes 'picked_up' when the
--     guests have paid and left.
--   * Food is sent to the kitchen in rounds. Each round is a kitchen ticket
--     with its own state, so the second round never disturbs the first.
--   * The invoice is issued when the bill is made, not when the first dish is
--     ordered. Until then dishes can be added, cancelled and moved.
--   * A guest who scans the code on the table can only ask. Staff accept.
-- ============================================================================

BEGIN;

ALTER TABLE restaurent.orders DROP CONSTRAINT IF EXISTS orders_order_type_check;
ALTER TABLE restaurent.orders ADD CONSTRAINT orders_order_type_check
  CHECK (order_type IN ('delivery','takeaway','dine_in'));
ALTER TABLE restaurent.orders
  ADD COLUMN IF NOT EXISTS table_id uuid,
  ADD COLUMN IF NOT EXISTS guests integer CHECK (guests BETWEEN 1 AND 100),
  ADD COLUMN IF NOT EXISTS billed_at timestamptz;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_table_fk') THEN
    ALTER TABLE restaurent.orders ADD CONSTRAINT orders_table_fk
      FOREIGN KEY (tenant_id, branch_id, table_id) REFERENCES restaurent.dining_table (tenant_id, branch_id, id)
      ON DELETE SET NULL (table_id);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS orders_open_table_idx
  ON restaurent.orders (tenant_id, branch_id, table_id) WHERE order_type = 'dine_in' AND state = 'accepted';

-- The code on the table. Not guessable, and renewed with one tap.
ALTER TABLE restaurent.dining_table ADD COLUMN IF NOT EXISTS qr_token text UNIQUE
  CHECK (qr_token ~ '^[A-Za-z0-9_-]{20,64}$');

CREATE TABLE IF NOT EXISTS restaurent.kitchen_ticket (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id       uuid NOT NULL,
  table_id        uuid NOT NULL,
  order_id        uuid,               -- empty while a guest's request waits
  round           integer NOT NULL DEFAULT 1,
  state           text NOT NULL CHECK (state IN ('requested','accepted','preparing','ready','served','rejected','cancelled')),
  source          text NOT NULL CHECK (source IN ('staff','guest')),
  request         jsonb,              -- what the guest asked for, as priced then
  guest_name      text CHECK (length(guest_name) <= 60),
  note            text CHECK (length(note) <= 300),
  reason          text,
  idempotency_key text NOT NULL,
  created_by      uuid,
  sent_at         timestamptz,        -- when the kitchen got it
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  CHECK (order_id IS NOT NULL OR state IN ('requested','rejected')),
  FOREIGN KEY (tenant_id, branch_id, table_id) REFERENCES restaurent.dining_table (tenant_id, branch_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, branch_id, order_id) REFERENCES restaurent.orders (tenant_id, branch_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS kitchen_ticket_open_idx ON restaurent.kitchen_ticket (tenant_id, branch_id, created_at)
  WHERE state IN ('requested','accepted','preparing','ready');
CREATE INDEX IF NOT EXISTS kitchen_ticket_order_idx ON restaurent.kitchen_ticket (order_id);

ALTER TABLE restaurent.order_item ADD COLUMN IF NOT EXISTS ticket_id uuid
  REFERENCES restaurent.kitchen_ticket (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS order_item_ticket_idx ON restaurent.order_item (ticket_id) WHERE ticket_id IS NOT NULL;

-- Dishes taken off a bill before it was made, with who and why.
CREATE TABLE IF NOT EXISTS restaurent.table_void (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id        uuid NOT NULL,
  order_id         uuid NOT NULL,
  ticket_id        uuid,
  table_id         uuid,
  item_name        text NOT NULL,
  variant_name     text,
  qty              integer NOT NULL CHECK (qty > 0),
  unit_price_paise bigint NOT NULL,
  ticket_state     text,
  reason           text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 300),
  actor_id         uuid,
  actor_role       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, branch_id, order_id) REFERENCES restaurent.orders (tenant_id, branch_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS table_void_idx ON restaurent.table_void (tenant_id, branch_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['kitchen_ticket','table_void'] LOOP
    EXECUTE format('ALTER TABLE restaurent.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE restaurent.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON restaurent.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_definer', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR ALL TO restaurent_definer USING (true) WITH CHECK (true)',
                   t || '_definer', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_front', t);
  END LOOP;
END $$;
CREATE POLICY kitchen_ticket_front ON restaurent.kitchen_ticket FOR ALL TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('owner','manager','cashier'))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('owner','manager','cashier'));
CREATE POLICY table_void_front ON restaurent.table_void FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('owner','manager','cashier'));
GRANT SELECT, INSERT, UPDATE ON restaurent.kitchen_ticket TO restaurent_core, restaurent_definer;
GRANT SELECT ON restaurent.table_void TO restaurent_core;
GRANT SELECT, INSERT ON restaurent.table_void TO restaurent_definer;
GRANT UPDATE, DELETE ON restaurent.order_item TO restaurent_definer;
DROP POLICY IF EXISTS order_item_definer_update ON restaurent.order_item;
CREATE POLICY order_item_definer_update ON restaurent.order_item FOR UPDATE TO restaurent_definer
  USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS order_item_definer_delete ON restaurent.order_item;
CREATE POLICY order_item_definer_delete ON restaurent.order_item FOR DELETE TO restaurent_definer USING (true);

-- A cashier may price and move the dishes of a table, until its bill is made.
DROP POLICY IF EXISTS order_item_table ON restaurent.order_item;
CREATE POLICY order_item_table ON restaurent.order_item FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'cashier'
         AND restaurent_app.branch_ok(branch_id)
         AND EXISTS (SELECT 1 FROM restaurent.orders o WHERE o.id = order_id AND o.order_type = 'dine_in'
                      AND o.state = 'accepted' AND o.billed_at IS NULL))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'cashier'
         AND restaurent_app.branch_ok(branch_id)
         AND EXISTS (SELECT 1 FROM restaurent.orders o WHERE o.id = order_id AND o.order_type = 'dine_in'
                      AND o.state = 'accepted' AND o.billed_at IS NULL));

-- ----------------------------------------------------------------------------
-- The kitchen. No prices here either.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW restaurent.kitchen_ticket_view WITH (security_barrier = true) AS
SELECT k.id AS ticket_id, k.tenant_id, k.branch_id, k.order_id, o.order_number, d.name AS table_name,
       k.round, k.state, k.note, coalesce(k.sent_at, k.created_at) AS kitchen_at, k.created_at,
       oi.id AS order_item_id, oi.item_name_snapshot, oi.variant_name_snapshot, oi.addons_snapshot, oi.qty, oi.notes
FROM restaurent.kitchen_ticket k
JOIN restaurent.dining_table d ON d.id = k.table_id
JOIN restaurent.orders o ON o.id = k.order_id
JOIN restaurent.order_item oi ON oi.ticket_id = k.id AND oi.tenant_id = k.tenant_id
WHERE k.tenant_id = restaurent_app.tenant_id()
  AND restaurent_app.role() IN ('chef','owner','manager','cashier')
  AND restaurent_app.branch_ok(k.branch_id)
  AND k.state IN ('accepted','preparing','ready');
-- Cancelled a moment ago: the kitchen may have a printed ticket in its hand.
CREATE OR REPLACE VIEW restaurent.kitchen_void_view WITH (security_barrier = true) AS
SELECT v.id, v.tenant_id, v.branch_id, v.ticket_id, o.order_number, d.name AS table_name,
       v.item_name, v.variant_name, v.qty, v.created_at
FROM restaurent.table_void v
JOIN restaurent.orders o ON o.id = v.order_id
LEFT JOIN restaurent.dining_table d ON d.id = v.table_id
WHERE v.tenant_id = restaurent_app.tenant_id()
  AND restaurent_app.role() IN ('chef','owner','manager','cashier')
  AND restaurent_app.branch_ok(v.branch_id)
  AND v.ticket_state IN ('accepted','preparing','ready')
  AND v.created_at > now() - interval '10 minutes';
REVOKE ALL ON restaurent.kitchen_ticket_view, restaurent.kitchen_void_view FROM PUBLIC, anon, authenticated;
GRANT SELECT ON restaurent.kitchen_ticket_view, restaurent.kitchen_void_view TO restaurent_core;

-- Table tickets have their own rows now; the order itself is not a ticket.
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
  AND o.state IN ('accepted','preparing','ready') AND o.order_type <> 'dine_in';

-- Next step of a ticket. NULL = no such ticket (then it is an order id).
CREATE OR REPLACE FUNCTION restaurent_app.ticket_step(p_ticket uuid, p_state text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v restaurent.kitchen_ticket%ROWTYPE; v_role text := restaurent_app.role();
BEGIN
  IF v_role IS NULL OR v_role NOT IN ('owner','manager','cashier','chef') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: staff role required' USING ERRCODE = '42501';
  END IF;
  SELECT k.* INTO v FROM restaurent.kitchen_ticket k
   WHERE k.id = p_ticket AND k.tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(k.branch_id) FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v.state = p_state THEN RETURN v.state; END IF;
  IF NOT (v.state = 'accepted' AND p_state IN ('preparing','ready','served')
          OR v.state = 'preparing' AND p_state IN ('ready','served')
          OR v.state = 'ready' AND p_state = 'served')
     OR v_role = 'chef' AND p_state = 'served' THEN
    RAISE EXCEPTION 'STATE_CONFLICT: this ticket is %', v.state USING ERRCODE = 'P0001';
  END IF;
  UPDATE restaurent.kitchen_ticket SET state = p_state, updated_at = now() WHERE id = v.id;
  RETURN p_state;
END $$;

-- ----------------------------------------------------------------------------
-- Stock goes out per ticket, and comes back only for food nobody started.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restaurent_app.internal_item_stock(p_item uuid, p_qty integer)
RETURNS TABLE (stock_item_id uuid, qty numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
  SELECT u.stock_item_id, sum(u.qty * p_qty)
    FROM restaurent.order_item i
    JOIN restaurent.menu_stock_use u
      ON u.tenant_id = i.tenant_id AND u.branch_id = i.branch_id AND u.menu_item_id = i.menu_item_id
     AND (u.variant_id = i.variant_id
          OR u.variant_id IS NULL AND NOT EXISTS (
            SELECT 1 FROM restaurent.menu_stock_use z
             WHERE z.stock_item_id = u.stock_item_id AND z.menu_item_id = i.menu_item_id
               AND z.variant_id = i.variant_id))
    JOIN restaurent.stock_item s ON s.id = u.stock_item_id AND s.is_active
   WHERE i.id = p_item GROUP BY u.stock_item_id HAVING sum(u.qty * p_qty) > 0
$$;

CREATE OR REPLACE FUNCTION restaurent_app.ticket_stock() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_state text; r record;
BEGIN
  SELECT k.state INTO v_state FROM restaurent.kitchen_ticket k WHERE k.id = NEW.id;
  IF NEW.state = 'cancelled' THEN
    IF TG_OP = 'UPDATE' AND OLD.state = 'accepted' THEN
      FOR r IN SELECT m.stock_item_id, sum(m.qty) AS qty FROM restaurent.stock_movement m
                WHERE m.tenant_id = NEW.tenant_id AND m.order_id = NEW.order_id
                  AND m.dedupe_key LIKE 'ticket:' || NEW.id || ':%'
                GROUP BY m.stock_item_id HAVING sum(m.qty) < 0 ORDER BY m.stock_item_id
      LOOP
        PERFORM restaurent_app.internal_stock_move(r.stock_item_id, 'restore', -r.qty,
          'ticket:' || NEW.id || ':' || r.stock_item_id || ':restore', NEW.order_id, NULL, NULL);
      END LOOP;
    END IF;
  ELSIF v_state IN ('accepted','preparing','ready','served') AND restaurent_app.module_on(NEW.tenant_id, 'inventory') THEN
    FOR r IN SELECT s.stock_item_id, sum(s.qty) AS qty
               FROM restaurent.order_item i CROSS JOIN LATERAL restaurent_app.internal_item_stock(i.id, i.qty) s
              WHERE i.ticket_id = NEW.id GROUP BY 1 ORDER BY 1
    LOOP
      PERFORM restaurent_app.internal_stock_move(r.stock_item_id, 'sale', -r.qty,
        'ticket:' || NEW.id || ':' || r.stock_item_id || ':out', NEW.order_id, NULL, NULL);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS kitchen_ticket_stock ON restaurent.kitchen_ticket;
CREATE CONSTRAINT TRIGGER kitchen_ticket_stock AFTER INSERT OR UPDATE OF state ON restaurent.kitchen_ticket
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION restaurent_app.ticket_stock();

-- As in 0011, except that a table's bill moves no stock by itself.
CREATE OR REPLACE FUNCTION restaurent_app.order_stock() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_state text; r record;
BEGIN
  IF NEW.order_type = 'dine_in' THEN RETURN NULL; END IF;
  IF NEW.state IN ('placed','scheduled_pending_acceptance','scheduled') THEN RETURN NULL; END IF;
  SELECT o.state INTO v_state FROM restaurent.orders o WHERE o.id = NEW.id;
  IF v_state IN ('accepted','preparing','ready','out_for_delivery','delivered','picked_up') THEN
    IF NOT restaurent_app.module_on(NEW.tenant_id, 'inventory') THEN RETURN NULL; END IF;
    FOR r IN SELECT s.stock_item_id, sum(s.qty) AS qty
               FROM restaurent.order_item i CROSS JOIN LATERAL restaurent_app.internal_item_stock(i.id, i.qty) s
              WHERE i.order_id = NEW.id AND i.tenant_id = NEW.tenant_id GROUP BY 1 ORDER BY 1
    LOOP
      PERFORM restaurent_app.internal_stock_move(r.stock_item_id, 'sale', -r.qty,
        'order:' || NEW.id || ':' || r.stock_item_id || ':out', NEW.id, NULL, NULL);
    END LOOP;
  ELSIF v_state IN ('rejected','cancelled','void') THEN
    FOR r IN SELECT m.stock_item_id, m.qty FROM restaurent.stock_movement m
              WHERE m.tenant_id = NEW.tenant_id AND m.order_id = NEW.id AND m.kind = 'sale'
              ORDER BY m.stock_item_id
    LOOP
      PERFORM restaurent_app.internal_stock_move(r.stock_item_id, 'restore', -r.qty,
        'order:' || NEW.id || ':' || r.stock_item_id || ':restore', NEW.id, NULL, NULL);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

-- Take a dish off an open bill. Once cooking has started it is the owner's or
-- manager's decision, and the ingredients are gone.
CREATE OR REPLACE FUNCTION restaurent_app.table_item_void(p_item uuid, p_qty integer, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE i restaurent.order_item%ROWTYPE; o restaurent.orders%ROWTYPE; k restaurent.kitchen_ticket%ROWTYPE;
        v_id uuid; r record;
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('owner','manager','cashier') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: staff role required' USING ERRCODE = '42501';
  END IF;
  SELECT x.* INTO i FROM restaurent.order_item x
   WHERE x.id = p_item AND x.tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(x.branch_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: dish not found' USING ERRCODE = 'P0002'; END IF;
  SELECT x.* INTO o FROM restaurent.orders x WHERE x.id = i.order_id FOR UPDATE;
  SELECT x.* INTO i FROM restaurent.order_item x WHERE x.id = p_item AND x.order_id = o.id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: dish not found' USING ERRCODE = 'P0002'; END IF;
  IF o.order_type <> 'dine_in' OR o.state <> 'accepted' OR o.billed_at IS NOT NULL THEN
    RAISE EXCEPTION 'STATE_CONFLICT: the bill is already made' USING ERRCODE = 'P0001';
  END IF;
  IF p_qty IS NULL OR p_qty < 1 OR p_qty > i.qty THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: there are only % of this dish', i.qty USING ERRCODE = '22023';
  END IF;
  SELECT x.* INTO k FROM restaurent.kitchen_ticket x WHERE x.id = i.ticket_id FOR UPDATE;
  IF k.state IN ('preparing','ready','served') AND restaurent_app.role() = 'cashier' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: cooking has started; the owner or manager takes this off' USING ERRCODE = '42501';
  END IF;
  INSERT INTO restaurent.table_void (tenant_id, branch_id, order_id, ticket_id, table_id, item_name, variant_name,
         qty, unit_price_paise, ticket_state, reason, actor_id, actor_role)
  VALUES (i.tenant_id, i.branch_id, i.order_id, i.ticket_id, o.table_id, i.item_name_snapshot, i.variant_name_snapshot,
         p_qty, i.unit_price_paise, k.state, p_reason, restaurent_app.actor_id(), restaurent_app.role())
  RETURNING id INTO v_id;
  IF k.state = 'accepted' THEN
    FOR r IN SELECT * FROM restaurent_app.internal_item_stock(i.id, p_qty) LOOP
      -- Only what really went out (stock may have been switched off then).
      IF EXISTS (SELECT 1 FROM restaurent.stock_movement m WHERE m.tenant_id = i.tenant_id
                  AND m.dedupe_key = 'ticket:' || k.id || ':' || r.stock_item_id || ':out') THEN
        PERFORM restaurent_app.internal_stock_move(r.stock_item_id, 'restore', r.qty,
          'ticket:' || k.id || ':' || r.stock_item_id || ':void:' || v_id, k.order_id, NULL, NULL);
      END IF;
    END LOOP;
  END IF;
  IF p_qty = i.qty THEN DELETE FROM restaurent.order_item WHERE id = i.id;
  ELSE UPDATE restaurent.order_item SET qty = qty - p_qty WHERE id = i.id; END IF;
  IF k.id IS NOT NULL AND k.state <> 'served'
     AND NOT EXISTS (SELECT 1 FROM restaurent.order_item x WHERE x.ticket_id = k.id) THEN
    UPDATE restaurent.kitchen_ticket SET state = 'cancelled', updated_at = now() WHERE id = k.id;
  END IF;
  RETURN v_id;
END $$;

-- ----------------------------------------------------------------------------
-- Guests. Whoever has the code of a table may ask for food there, and see
-- what became of the requests whose ids they hold. Nothing else.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restaurent_app.table_by_token(p_token text)
RETURNS TABLE (id uuid, branch_id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
  SELECT t.id, t.branch_id, t.name FROM restaurent.dining_table t
   WHERE t.tenant_id = restaurent_app.tenant_id() AND t.qr_token = p_token AND t.is_active
     AND restaurent_app.module_on(t.tenant_id, 'dine_in')
     AND EXISTS (SELECT 1 FROM restaurent.tenant_config c WHERE c.tenant_id = t.tenant_id
                  AND c.public_config->'dine_in'->>'guest_orders' = 'true')
$$;

CREATE OR REPLACE FUNCTION restaurent_app.guest_ticket_create(
  p_token text, p_request jsonb, p_name text, p_note text, p_key text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE t record; v_id uuid; v_n integer;
BEGIN
  SELECT * INTO t FROM restaurent_app.table_by_token(p_token);
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: this table code is not valid any more' USING ERRCODE = 'P0002'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('guest:' || t.id));
  SELECT k.id INTO v_id FROM restaurent.kitchen_ticket k
   WHERE k.tenant_id = restaurent_app.tenant_id() AND k.idempotency_key = 'guest:' || t.id || ':' || p_key;
  IF FOUND THEN RETURN v_id; END IF;
  SELECT count(*) INTO v_n FROM restaurent.kitchen_ticket k
   WHERE k.tenant_id = restaurent_app.tenant_id() AND k.table_id = t.id AND k.state = 'requested'
     AND k.created_at > now() - interval '30 minutes';
  IF v_n >= 5 THEN
    RAISE EXCEPTION 'STATE_CONFLICT: please wait, the staff have not answered the earlier requests yet' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO restaurent.kitchen_ticket (tenant_id, branch_id, table_id, state, source, request, guest_name, note, idempotency_key)
  VALUES (restaurent_app.tenant_id(), t.branch_id, t.id, 'requested', 'guest', p_request, p_name, p_note,
          'guest:' || t.id || ':' || p_key) RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION restaurent_app.guest_ticket_status(p_token text, p_ids uuid[])
RETURNS TABLE (id uuid, state text, reason text, request jsonb, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
  SELECT k.id, CASE WHEN k.state = 'requested' AND k.created_at <= now() - interval '30 minutes'
                    THEN 'rejected' ELSE k.state END, k.reason, k.request, k.created_at
    FROM restaurent_app.table_by_token(p_token) t
    JOIN restaurent.kitchen_ticket k ON k.table_id = t.id
   WHERE k.source = 'guest' AND k.id = ANY (p_ids) AND k.created_at > now() - interval '12 hours'
   ORDER BY k.created_at DESC LIMIT 20
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['ticket_step(uuid, text)', 'internal_item_stock(uuid, integer)', 'ticket_stock()',
      'order_stock()', 'table_item_void(uuid, integer, text)', 'table_by_token(text)',
      'guest_ticket_create(text, jsonb, text, text, text)', 'guest_ticket_status(text, uuid[])'] LOOP
    EXECUTE format('ALTER FUNCTION restaurent_app.%s OWNER TO restaurent_definer', f);
    EXECUTE format('REVOKE ALL ON FUNCTION restaurent_app.%s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION restaurent_app.ticket_step(uuid, text), restaurent_app.table_item_void(uuid, integer, text),
  restaurent_app.table_by_token(text), restaurent_app.guest_ticket_create(text, jsonb, text, text, text),
  restaurent_app.guest_ticket_status(text, uuid[]) TO restaurent_core;

COMMIT;
