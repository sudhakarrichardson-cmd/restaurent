-- ============================================================================
-- PlotFarms-Restaurent — 0011_inventory.sql
-- Phase 3 stock and purchase orders.
--   * Stock on hand per branch. Every change is a row in stock_movement, and
--     only the functions below can write one, so the balance always adds up.
--   * An order takes its stock when it is accepted for cooking and gives it
--     back when it is cancelled. A trigger does it, so that every way an order
--     can be accepted is covered.
--   * Purchase orders: draft -> ordered (owner only) -> received.
--   * Bought prices sit in their own owner-only tables. Nobody else can read
--     them, whatever Core asks for.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS restaurent.supplier (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  phone      text CHECK (phone IS NULL OR phone ~ '^\+[1-9][0-9]{7,14}$'),
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS supplier_name_uidx
  ON restaurent.supplier (tenant_id, lower(name));

CREATE TABLE IF NOT EXISTS restaurent.stock_item (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id       uuid NOT NULL,
  name            text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  unit            text NOT NULL CHECK (unit IN ('kg','g','l','ml','pc','pack')),
  -- May go below zero: a sale is never refused because the count is wrong.
  qty_on_hand     numeric(14,3) NOT NULL DEFAULT 0,
  low_stock_level numeric(14,3) NOT NULL DEFAULT 0 CHECK (low_stock_level >= 0),
  reorder_qty     numeric(14,3) NOT NULL DEFAULT 0 CHECK (reorder_qty >= 0),
  supplier_id     uuid,
  is_active       boolean NOT NULL DEFAULT true,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, branch_id, id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES restaurent.supplier (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_item_name_uidx
  ON restaurent.stock_item (tenant_id, branch_id, lower(name));

-- What one plate of a dish uses. A row for a size (variant) replaces the row
-- for the whole dish. qty 0 = no longer used.
CREATE TABLE IF NOT EXISTS restaurent.menu_stock_use (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id     uuid NOT NULL,
  menu_item_id  uuid NOT NULL,
  variant_id    uuid,
  stock_item_id uuid NOT NULL,
  qty           numeric(14,3) NOT NULL CHECK (qty >= 0),
  FOREIGN KEY (tenant_id, menu_item_id) REFERENCES restaurent.menu_item (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, variant_id) REFERENCES restaurent.menu_variant (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, branch_id, stock_item_id)
    REFERENCES restaurent.stock_item (tenant_id, branch_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS menu_stock_use_uidx ON restaurent.menu_stock_use
  (tenant_id, stock_item_id, menu_item_id, coalesce(variant_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE TABLE IF NOT EXISTS restaurent.purchase_order (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id    uuid NOT NULL,
  po_number    bigint GENERATED ALWAYS AS IDENTITY,
  supplier_id  uuid,
  state        text NOT NULL DEFAULT 'draft'
               CHECK (state IN ('draft','ordered','partially_received','received','cancelled')),
  source       text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','low_stock')),
  note         text,
  created_by   uuid,
  confirmed_by uuid,
  confirmed_at timestamptz,
  received_at  timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, branch_id, id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES restaurent.supplier (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS purchase_order_open_idx
  ON restaurent.purchase_order (tenant_id, branch_id, state, created_at DESC);

CREATE TABLE IF NOT EXISTS restaurent.purchase_order_line (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL,
  branch_id         uuid NOT NULL,
  purchase_order_id uuid NOT NULL,
  stock_item_id     uuid NOT NULL,
  -- 0 = taken off the draft (Core has no DELETE anywhere).
  qty_ordered       numeric(14,3) NOT NULL CHECK (qty_ordered >= 0),
  qty_received      numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (purchase_order_id, stock_item_id),
  UNIQUE (tenant_id, branch_id, id),
  FOREIGN KEY (tenant_id, branch_id, purchase_order_id)
    REFERENCES restaurent.purchase_order (tenant_id, branch_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, branch_id, stock_item_id)
    REFERENCES restaurent.stock_item (tenant_id, branch_id, id) ON DELETE CASCADE
);

-- Class A, owner only: bought price per unit (paise).
CREATE TABLE IF NOT EXISTS restaurent.purchase_order_cost (
  line_id            uuid PRIMARY KEY,
  tenant_id          uuid NOT NULL,
  branch_id          uuid NOT NULL,
  bought_price_paise bigint NOT NULL CHECK (bought_price_paise >= 0),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, branch_id, line_id)
    REFERENCES restaurent.purchase_order_line (tenant_id, branch_id, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS restaurent.stock_cost (
  stock_item_id      uuid PRIMARY KEY,
  tenant_id          uuid NOT NULL,
  branch_id          uuid NOT NULL,
  bought_price_paise bigint NOT NULL CHECK (bought_price_paise >= 0),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, branch_id, stock_item_id)
    REFERENCES restaurent.stock_item (tenant_id, branch_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS restaurent.stock_movement (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq               bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id         uuid NOT NULL,
  branch_id         uuid NOT NULL,
  stock_item_id     uuid NOT NULL,
  kind              text NOT NULL
                    CHECK (kind IN ('in','use','waste','count','sale','restore','purchase')),
  qty               numeric(14,3) NOT NULL,        -- signed
  balance_after     numeric(14,3) NOT NULL,
  order_id          uuid,
  purchase_order_id uuid,
  reason            text,
  -- The same change can never be counted twice.
  dedupe_key        text NOT NULL,
  actor_id          uuid,
  actor_role        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, dedupe_key),
  FOREIGN KEY (tenant_id, branch_id, stock_item_id)
    REFERENCES restaurent.stock_item (tenant_id, branch_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS stock_movement_item_idx
  ON restaurent.stock_movement (stock_item_id, seq DESC);
CREATE INDEX IF NOT EXISTS stock_movement_day_idx
  ON restaurent.stock_movement (tenant_id, branch_id, created_at);

-- ----------------------------------------------------------------------------
-- Who may see and change what.
-- ----------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['supplier','stock_item','menu_stock_use','purchase_order',
      'purchase_order_line','purchase_order_cost','stock_cost','stock_movement'] LOOP
    EXECUTE format('ALTER TABLE restaurent.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE restaurent.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON restaurent.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_definer', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR ALL TO restaurent_definer USING (true) WITH CHECK (true)',
                   t || '_definer', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON restaurent.supplier, restaurent.menu_stock_use,
  restaurent.purchase_order_cost, restaurent.stock_cost TO restaurent_core;
GRANT SELECT, INSERT ON restaurent.stock_item, restaurent.purchase_order,
  restaurent.purchase_order_line TO restaurent_core;
-- Not qty_on_hand and not qty_received: only the functions below move stock.
GRANT UPDATE (name, unit, low_stock_level, reorder_qty, supplier_id, is_active, updated_at)
  ON restaurent.stock_item TO restaurent_core;
GRANT UPDATE (supplier_id, state, note, confirmed_by, confirmed_at, updated_at)
  ON restaurent.purchase_order TO restaurent_core;
GRANT UPDATE (qty_ordered) ON restaurent.purchase_order_line TO restaurent_core;
GRANT SELECT ON restaurent.stock_movement TO restaurent_core;

GRANT SELECT, UPDATE ON restaurent.stock_item, restaurent.purchase_order,
  restaurent.purchase_order_line TO restaurent_definer;
GRANT SELECT ON restaurent.menu_stock_use, restaurent.purchase_order_cost, restaurent.order_item
  TO restaurent_definer;
GRANT SELECT, INSERT, UPDATE ON restaurent.stock_cost TO restaurent_definer;
GRANT SELECT, INSERT ON restaurent.stock_movement TO restaurent_definer;
DROP POLICY IF EXISTS order_item_definer_select ON restaurent.order_item;
CREATE POLICY order_item_definer_select ON restaurent.order_item
  FOR SELECT TO restaurent_definer USING (true);

DROP POLICY IF EXISTS supplier_read ON restaurent.supplier;
CREATE POLICY supplier_read ON restaurent.supplier FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));
DROP POLICY IF EXISTS supplier_insert ON restaurent.supplier;
CREATE POLICY supplier_insert ON restaurent.supplier FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));
DROP POLICY IF EXISTS supplier_update ON restaurent.supplier;
CREATE POLICY supplier_update ON restaurent.supplier FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager'));

DROP POLICY IF EXISTS stock_item_read ON restaurent.stock_item;
CREATE POLICY stock_item_read ON restaurent.stock_item FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('owner','manager','cashier','chef'));
DROP POLICY IF EXISTS stock_movement_read ON restaurent.stock_movement;
CREATE POLICY stock_movement_read ON restaurent.stock_movement FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('owner','manager'));

-- Owner and manager run stock and drafts.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['menu_stock_use','purchase_order','purchase_order_line'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR SELECT TO restaurent_core
      USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
             AND restaurent_app.role() IN (''owner'',''manager''))', t || '_read', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['stock_item','menu_stock_use','purchase_order','purchase_order_line'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR INSERT TO restaurent_core
      WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
             AND restaurent_app.role() IN (''owner'',''manager''))', t || '_insert', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_update', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR UPDATE TO restaurent_core
      USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
             AND restaurent_app.role() IN (''owner'',''manager''))
      WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
             AND restaurent_app.role() IN (''owner'',''manager''))', t || '_update', t);
  END LOOP;
  -- Bought prices: the owner and nobody else.
  FOREACH t IN ARRAY ARRAY['purchase_order_cost','stock_cost'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_owner', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR ALL TO restaurent_core
      USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = ''owner'')
      WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = ''owner'')',
      t || '_owner', t);
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- Rules the database keeps by itself.
-- ----------------------------------------------------------------------------
-- A Phase 3 module is on only when the owner has switched it on.
CREATE OR REPLACE FUNCTION restaurent_app.module_on(p_tenant uuid, p_module text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
  SELECT coalesce((SELECT CASE jsonb_typeof(c.public_config->'modules'->p_module)
                            WHEN 'object' THEN c.public_config->'modules'->p_module->>'enabled'
                            ELSE c.public_config->'modules'->>p_module END
                     FROM restaurent.tenant_config c WHERE c.tenant_id = p_tenant), 'false') = 'true'
$$;

CREATE OR REPLACE FUNCTION restaurent_app.guard_stock_item() RETURNS trigger
LANGUAGE plpgsql SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF current_user = 'restaurent_core' AND NEW.qty_on_hand <> 0 THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: a new stock item starts at 0; count it with stock_move'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS stock_item_guard ON restaurent.stock_item;
CREATE TRIGGER stock_item_guard BEFORE INSERT ON restaurent.stock_item
  FOR EACH ROW EXECUTE FUNCTION restaurent_app.guard_stock_item();

CREATE OR REPLACE FUNCTION restaurent_app.guard_purchase_order() RETURNS trigger
LANGUAGE plpgsql SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF current_user <> 'restaurent_core' THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'draft' THEN
      RAISE EXCEPTION 'STATE_CONFLICT: a purchase order starts as a draft' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state <> OLD.state THEN
    IF NOT (OLD.state = 'draft' AND NEW.state IN ('ordered','cancelled')
            OR OLD.state = 'ordered' AND NEW.state = 'cancelled') THEN
      RAISE EXCEPTION 'STATE_CONFLICT: this purchase order is %', replace(OLD.state, '_', ' ')
        USING ERRCODE = 'P0001';
    END IF;
    IF (NEW.state = 'ordered' OR OLD.state = 'ordered')
       AND restaurent_app.role() IS DISTINCT FROM 'owner' THEN
      RAISE EXCEPTION 'FORBIDDEN_SCOPE: only the owner can confirm or call off a purchase'
        USING ERRCODE = '42501';
    END IF;
  ELSIF OLD.state <> 'draft' THEN
    RAISE EXCEPTION 'STATE_CONFLICT: this purchase order is %', replace(OLD.state, '_', ' ')
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS purchase_order_guard ON restaurent.purchase_order;
CREATE TRIGGER purchase_order_guard BEFORE INSERT OR UPDATE ON restaurent.purchase_order
  FOR EACH ROW EXECUTE FUNCTION restaurent_app.guard_purchase_order();

CREATE OR REPLACE FUNCTION restaurent_app.guard_purchase_line() RETURNS trigger
LANGUAGE plpgsql SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF current_user <> 'restaurent_core' THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' AND NEW.qty_received <> 0 THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: goods are received with purchase_order_receive'
      USING ERRCODE = '42501';
  END IF;
  -- Locked against a confirmation that is happening at the same moment.
  PERFORM 1 FROM restaurent.purchase_order p
    WHERE p.id = NEW.purchase_order_id AND p.state = 'draft' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STATE_CONFLICT: only a draft can be changed' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS purchase_line_guard ON restaurent.purchase_order_line;
CREATE TRIGGER purchase_line_guard BEFORE INSERT OR UPDATE ON restaurent.purchase_order_line
  FOR EACH ROW EXECUTE FUNCTION restaurent_app.guard_purchase_line();

-- ----------------------------------------------------------------------------
-- Moving stock. internal_stock_move is the only writer of the ledger and is
-- not callable by Core.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restaurent_app.internal_stock_move(
  p_item uuid, p_kind text, p_qty numeric, p_key text,
  p_order uuid, p_po uuid, p_reason text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v restaurent.stock_item%ROWTYPE; v_id uuid;
BEGIN
  SELECT s.* INTO v FROM restaurent.stock_item s WHERE s.id = p_item FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO restaurent.stock_movement
         (tenant_id, branch_id, stock_item_id, kind, qty, balance_after, order_id,
          purchase_order_id, reason, dedupe_key, actor_id, actor_role)
  VALUES (v.tenant_id, v.branch_id, v.id, p_kind, p_qty, v.qty_on_hand + p_qty, p_order,
          p_po, p_reason, p_key, restaurent_app.actor_id(), restaurent_app.role())
  ON CONFLICT (tenant_id, dedupe_key) DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NULL THEN RETURN false; END IF;
  UPDATE restaurent.stock_item SET qty_on_hand = qty_on_hand + p_qty, updated_at = now()
   WHERE id = v.id;
  RETURN true;
END $$;

-- Staff: goods in, used up, thrown away, or counted (p_qty = what is there).
CREATE OR REPLACE FUNCTION restaurent_app.stock_move(
  p_item uuid, p_kind text, p_qty numeric, p_reason text, p_key text)
RETURNS TABLE (qty_before numeric, qty_after numeric, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v restaurent.stock_item%ROWTYPE; v_delta numeric; v_done boolean; v_old restaurent.stock_movement%ROWTYPE;
BEGIN
  IF restaurent_app.role() IS NULL OR NOT (restaurent_app.role() IN ('owner','manager')
       OR restaurent_app.role() IN ('cashier','chef') AND p_kind IN ('use','waste')) THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: this role may not make this stock change' USING ERRCODE = '42501';
  END IF;
  IF p_kind NOT IN ('in','use','waste','count') OR p_key IS NULL OR p_qty IS NULL
     OR p_qty < 0 OR p_qty > 1000000 OR (p_qty = 0 AND p_kind <> 'count') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: quantity must be more than 0' USING ERRCODE = '22023';
  END IF;
  SELECT s.* INTO v FROM restaurent.stock_item s
   WHERE s.id = p_item AND s.tenant_id = restaurent_app.tenant_id()
     AND restaurent_app.branch_ok(s.branch_id) AND s.is_active FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: stock item not found' USING ERRCODE = 'P0002'; END IF;
  SELECT m.* INTO v_old FROM restaurent.stock_movement m
   WHERE m.tenant_id = v.tenant_id AND m.dedupe_key = 'staff:' || p_key;
  IF FOUND THEN
    IF v_old.stock_item_id <> p_item OR v_old.kind <> p_kind THEN
      RAISE EXCEPTION 'STATE_CONFLICT: this key was used for another stock change' USING ERRCODE = 'P0001';
    END IF;
    RETURN QUERY SELECT v_old.balance_after - v_old.qty, v_old.balance_after, true;
    RETURN;
  END IF;
  v_delta := CASE p_kind WHEN 'in' THEN p_qty WHEN 'count' THEN p_qty - v.qty_on_hand ELSE -p_qty END;
  IF p_kind IN ('use','waste') AND p_qty > v.qty_on_hand THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: only % % of % is in stock; count it first',
      trim_scale(greatest(v.qty_on_hand, 0)), v.unit, v.name USING ERRCODE = '22023';
  END IF;
  v_done := restaurent_app.internal_stock_move(p_item, p_kind, v_delta, 'staff:' || p_key, NULL, NULL, p_reason);
  RETURN QUERY SELECT v.qty_on_hand, v.qty_on_hand + v_delta, NOT v_done;
END $$;

-- Goods against a confirmed purchase. p_lines = [{"lineId":..,"qty":..}].
-- p_close ends it even if some goods never came.
CREATE OR REPLACE FUNCTION restaurent_app.purchase_order_receive(
  p_po uuid, p_lines jsonb, p_close boolean, p_key text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v restaurent.purchase_order%ROWTYPE; l record; v_state text; v_open integer; v_any boolean;
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('owner','manager') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: owner or manager required' USING ERRCODE = '42501';
  END IF;
  SELECT p.* INTO v FROM restaurent.purchase_order p
   WHERE p.id = p_po AND p.tenant_id = restaurent_app.tenant_id()
     AND restaurent_app.branch_ok(p.branch_id) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: purchase order not found' USING ERRCODE = 'P0002'; END IF;
  -- The same delivery sent twice (lost answer, double tap) counts once.
  IF EXISTS (SELECT 1 FROM restaurent.stock_movement m
              WHERE m.tenant_id = v.tenant_id AND m.purchase_order_id = v.id
                AND right(m.dedupe_key, length(p_key) + 1) = ':' || p_key) THEN
    RETURN v.state;
  END IF;
  IF v.state NOT IN ('ordered','partially_received') THEN
    RAISE EXCEPTION 'STATE_CONFLICT: this purchase order is %', replace(v.state, '_', ' ')
      USING ERRCODE = 'P0001';
  END IF;
  FOR l IN
    SELECT x."lineId" AS line_id, sum(x.qty) AS qty, pl.stock_item_id, pl.qty_ordered, pl.qty_received
      FROM jsonb_to_recordset(p_lines) AS x("lineId" uuid, qty numeric)
      LEFT JOIN restaurent.purchase_order_line pl
        ON pl.id = x."lineId" AND pl.purchase_order_id = v.id
     GROUP BY x."lineId", pl.stock_item_id, pl.qty_ordered, pl.qty_received
     ORDER BY pl.stock_item_id
  LOOP
    IF l.stock_item_id IS NULL OR l.qty IS NULL OR l.qty <= 0 THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: each received line needs its id and a quantity' USING ERRCODE = '22023';
    END IF;
    IF l.qty_received + l.qty > l.qty_ordered THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: more than was ordered; enter the extra as goods in' USING ERRCODE = '22023';
    END IF;
    PERFORM restaurent_app.internal_stock_move(l.stock_item_id, 'purchase', l.qty,
      'po:' || v.id || ':' || l.line_id || ':' || p_key, NULL, v.id, NULL);
    UPDATE restaurent.purchase_order_line SET qty_received = qty_received + l.qty WHERE id = l.line_id;
    INSERT INTO restaurent.stock_cost AS c (stock_item_id, tenant_id, branch_id, bought_price_paise)
      SELECT l.stock_item_id, v.tenant_id, v.branch_id, pc.bought_price_paise
        FROM restaurent.purchase_order_cost pc WHERE pc.line_id = l.line_id
      ON CONFLICT (stock_item_id)
      DO UPDATE SET bought_price_paise = EXCLUDED.bought_price_paise, updated_at = now();
  END LOOP;
  SELECT count(*) FILTER (WHERE qty_received < qty_ordered), bool_or(qty_received > 0)
    INTO v_open, v_any FROM restaurent.purchase_order_line WHERE purchase_order_id = v.id;
  IF p_close AND NOT v_any THEN
    RAISE EXCEPTION 'STATE_CONFLICT: nothing has come yet; the owner can call it off instead' USING ERRCODE = 'P0001';
  END IF;
  v_state := CASE WHEN v_open = 0 OR p_close THEN 'received'
                  WHEN v_any THEN 'partially_received' ELSE v.state END;
  UPDATE restaurent.purchase_order SET state = v_state, updated_at = now(),
         received_at = CASE WHEN v_state = 'received' THEN now() END WHERE id = v.id;
  RETURN v_state;
END $$;

-- ----------------------------------------------------------------------------
-- Orders move stock. Deferred to the end of the transaction, when a manual
-- order's lines are there too.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restaurent_app.order_stock() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_state text; r record;
BEGIN
  IF NEW.state IN ('placed','scheduled_pending_acceptance','scheduled') THEN RETURN NULL; END IF;
  SELECT o.state INTO v_state FROM restaurent.orders o WHERE o.id = NEW.id;
  IF v_state IN ('accepted','preparing','ready','out_for_delivery','delivered','picked_up') THEN
    IF NOT restaurent_app.module_on(NEW.tenant_id, 'inventory') THEN RETURN NULL; END IF;
    FOR r IN
      SELECT u.stock_item_id, sum(u.qty * i.qty) AS qty
        FROM restaurent.order_item i
        JOIN restaurent.menu_stock_use u
          ON u.tenant_id = i.tenant_id AND u.branch_id = i.branch_id AND u.menu_item_id = i.menu_item_id
         AND (u.variant_id = i.variant_id
              OR u.variant_id IS NULL AND NOT EXISTS (
                SELECT 1 FROM restaurent.menu_stock_use z
                 WHERE z.stock_item_id = u.stock_item_id AND z.menu_item_id = i.menu_item_id
                   AND z.variant_id = i.variant_id))
        JOIN restaurent.stock_item s ON s.id = u.stock_item_id AND s.is_active
       WHERE i.order_id = NEW.id AND i.tenant_id = NEW.tenant_id
       GROUP BY u.stock_item_id HAVING sum(u.qty * i.qty) > 0
       ORDER BY u.stock_item_id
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
CREATE INDEX IF NOT EXISTS stock_movement_order_idx
  ON restaurent.stock_movement (tenant_id, order_id) WHERE order_id IS NOT NULL;
DROP TRIGGER IF EXISTS orders_stock ON restaurent.orders;
CREATE CONSTRAINT TRIGGER orders_stock AFTER INSERT OR UPDATE OF state ON restaurent.orders
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION restaurent_app.order_stock();

-- Tell the owner and the branch's manager in their chat when something runs
-- low. Once, at the moment it crosses the line.
CREATE OR REPLACE FUNCTION restaurent_app.stock_low_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF NEW.is_active AND OLD.qty_on_hand > OLD.low_stock_level AND NEW.qty_on_hand <= NEW.low_stock_level
     AND restaurent_app.module_on(NEW.tenant_id, 'inventory')
     AND restaurent_app.module_on(NEW.tenant_id, 'chat_ordering') THEN
    INSERT INTO restaurent.chat_message
           (tenant_id, conversation_id, direction, author, template, params, delivery)
    SELECT NEW.tenant_id, c.id, 'out', 'system', 'stock_low',
           jsonb_build_object('name', NEW.name, 'qty', NEW.qty_on_hand, 'unit', NEW.unit), 'queued'
      FROM restaurent.conversation c
      JOIN restaurent.membership m ON m.tenant_id = c.tenant_id AND m.id = c.membership_id
     WHERE c.tenant_id = NEW.tenant_id AND m.status = 'active'
       AND (m.role = 'owner' OR m.role = 'manager' AND m.branch_id = NEW.branch_id);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS stock_item_low ON restaurent.stock_item;
CREATE TRIGGER stock_item_low AFTER UPDATE OF qty_on_hand ON restaurent.stock_item
  FOR EACH ROW EXECUTE FUNCTION restaurent_app.stock_low_notice();

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['module_on(uuid, text)', 'guard_stock_item()', 'guard_purchase_order()',
      'guard_purchase_line()', 'internal_stock_move(uuid, text, numeric, text, uuid, uuid, text)',
      'stock_move(uuid, text, numeric, text, text)', 'purchase_order_receive(uuid, jsonb, boolean, text)',
      'order_stock()', 'stock_low_notice()'] LOOP
    IF f NOT LIKE 'guard%' THEN
      EXECUTE format('ALTER FUNCTION restaurent_app.%s OWNER TO restaurent_definer', f);
    END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION restaurent_app.%s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION restaurent_app.stock_move(uuid, text, numeric, text, text),
  restaurent_app.purchase_order_receive(uuid, jsonb, boolean, text) TO restaurent_core;

COMMIT;
