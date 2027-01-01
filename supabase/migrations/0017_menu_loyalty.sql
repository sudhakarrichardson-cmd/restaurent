-- ============================================================================
-- PlotFarms-Restaurent — 0017_menu_loyalty.sql
-- Menu tools and loyalty add-ons (docs/add-ons.md), each off until the owner
-- turns it on: menu_import, menu_choices, price_rules, coupons, loyalty.
-- ============================================================================

BEGIN;

-- -------------------------------------------------------------- choices --
-- "Choose 1 of these" on a dish. The options are add-ons that belong to the
-- group; with the add-on switched off they are ordinary optional add-ons.
CREATE TABLE IF NOT EXISTS restaurent.menu_choice_group (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  menu_item_id uuid NOT NULL,
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  min_pick     integer NOT NULL DEFAULT 1 CHECK (min_pick BETWEEN 0 AND 20),
  max_pick     integer NOT NULL DEFAULT 1 CHECK (max_pick BETWEEN 1 AND 20),
  sort_order   integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (max_pick >= min_pick),
  UNIQUE (tenant_id, menu_item_id, id),
  FOREIGN KEY (tenant_id, menu_item_id) REFERENCES restaurent.menu_item (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS menu_choice_group_name_uidx
  ON restaurent.menu_choice_group (tenant_id, menu_item_id, lower(name));
ALTER TABLE restaurent.menu_addon
  ADD COLUMN IF NOT EXISTS group_id uuid,
  ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'menu_addon_group_fk') THEN
    ALTER TABLE restaurent.menu_addon ADD CONSTRAINT menu_addon_group_fk
      FOREIGN KEY (tenant_id, menu_item_id, group_id)
      REFERENCES restaurent.menu_choice_group (tenant_id, menu_item_id, id) ON DELETE CASCADE;
  END IF;
END $$;

-- ---------------------------------------------------------- happy hours --
CREATE TABLE IF NOT EXISTS restaurent.price_rule (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  percent_bp  integer NOT NULL CHECK (percent_bp BETWEEN 1 AND 9000),
  days        integer[] NOT NULL DEFAULT '{1,2,3,4,5,6,7}'  -- 1 = Monday
              CHECK (days <@ '{1,2,3,4,5,6,7}'::integer[] AND cardinality(days) > 0),
  starts_at   time NOT NULL,
  ends_at     time NOT NULL CHECK (ends_at <> starts_at),   -- earlier than starts_at = past midnight
  categories  text[] NOT NULL DEFAULT '{}',                 -- both empty = the whole menu
  item_ids    uuid[] NOT NULL DEFAULT '{}',
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

-- -------------------------------------------------------------- coupons --
CREATE TABLE IF NOT EXISTS restaurent.coupon (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  code               text NOT NULL CHECK (code ~ '^[A-Z0-9]{3,20}$'),
  percent_bp         integer CHECK (percent_bp BETWEEN 1 AND 10000),
  amount_paise       bigint CHECK (amount_paise > 0),
  max_discount_paise bigint CHECK (max_discount_paise > 0),
  min_order_paise    bigint NOT NULL DEFAULT 0 CHECK (min_order_paise >= 0),
  starts_at          timestamptz,
  ends_at            timestamptz,
  max_uses           integer CHECK (max_uses > 0),
  max_per_customer   integer CHECK (max_per_customer > 0),
  is_active          boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code),
  CHECK ((percent_bp IS NULL) <> (amount_paise IS NULL))
);
CREATE TABLE IF NOT EXISTS restaurent.coupon_use (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  coupon_id    uuid NOT NULL,
  order_id     uuid NOT NULL REFERENCES restaurent.orders (id) ON DELETE CASCADE,
  customer_id  uuid,
  amount_paise bigint NOT NULL CHECK (amount_paise >= 0),
  released_at  timestamptz,  -- the order was cancelled, so the use does not count
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id),
  FOREIGN KEY (tenant_id, coupon_id) REFERENCES restaurent.coupon (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS coupon_use_coupon_idx ON restaurent.coupon_use (coupon_id) WHERE released_at IS NULL;

-- --------------------------------------------------------------- points --
-- A ledger: the balance is its sum, and every line says where it came from.
CREATE TABLE IF NOT EXISTS restaurent.loyalty_entry (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  points      integer NOT NULL CHECK (points <> 0),
  kind        text NOT NULL CHECK (kind IN ('earn','use','return','takeback','adjust')),
  order_id    uuid REFERENCES restaurent.orders (id) ON DELETE SET NULL,
  reason      text,
  dedupe_key  text NOT NULL,
  actor_id    uuid,
  actor_role  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, dedupe_key),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES restaurent.customer (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS loyalty_entry_customer_idx
  ON restaurent.loyalty_entry (tenant_id, customer_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['menu_choice_group','price_rule','coupon','coupon_use','loyalty_entry'] LOOP
    EXECUTE format('ALTER TABLE restaurent.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE restaurent.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON restaurent.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_definer', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR ALL TO restaurent_definer USING (true) WITH CHECK (true)',
                   t || '_definer', t);
  END LOOP;
  -- What is on offer is as public as the menu. Only the owner changes it.
  FOREACH t IN ARRAY ARRAY['menu_choice_group','price_rule'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR SELECT TO restaurent_core
      USING (tenant_id = restaurent_app.tenant_id()
             AND restaurent_app.role() IN (''owner'',''manager'',''cashier'',''customer'',''guest'',''pa''))', t || '_read', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['menu_choice_group','price_rule','coupon'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_owner', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR ALL TO restaurent_core
      USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = ''owner'')
      WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = ''owner'')', t || '_owner', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON restaurent.%I TO restaurent_core', t);
  END LOOP;
  -- A size, an add-on or a choice that the new menu file no longer has goes
  -- away. Orders keep their own copy of names and prices.
  FOREACH t IN ARRAY ARRAY['menu_variant','menu_addon','menu_item_session'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_delete', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR DELETE TO restaurent_core
      USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = ''owner'')', t || '_delete', t);
    EXECUTE format('GRANT DELETE ON restaurent.%I TO restaurent_core', t);
  END LOOP;
END $$;
GRANT DELETE ON restaurent.menu_choice_group, restaurent.price_rule TO restaurent_core;
-- Front staff see who used a coupon and how many points somebody has; a
-- customer sees their own points.
DROP POLICY IF EXISTS coupon_front ON restaurent.coupon;
CREATE POLICY coupon_front ON restaurent.coupon FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager','cashier'));
DROP POLICY IF EXISTS coupon_use_front ON restaurent.coupon_use;
CREATE POLICY coupon_use_front ON restaurent.coupon_use FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() IN ('owner','manager','cashier'));
DROP POLICY IF EXISTS loyalty_entry_read ON restaurent.loyalty_entry;
CREATE POLICY loyalty_entry_read ON restaurent.loyalty_entry FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND (restaurent_app.role() IN ('owner','manager','cashier')
              OR restaurent_app.role() = 'customer' AND customer_id = restaurent_app.customer_id()));
GRANT SELECT ON restaurent.coupon_use, restaurent.loyalty_entry TO restaurent_core;
GRANT SELECT, INSERT, UPDATE ON restaurent.coupon_use TO restaurent_definer;
GRANT SELECT, UPDATE ON restaurent.coupon TO restaurent_definer;
GRANT SELECT, INSERT ON restaurent.loyalty_entry TO restaurent_definer;

-- ----------------------------------------------------------------------------
-- Coupons. p_order NULL only looks; with an order the use is written down.
-- The coupon row is locked first, so the last use is given out once.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restaurent_app.coupon_apply(
  p_code text, p_customer uuid, p_subtotal bigint, p_order uuid, p_amount bigint)
RETURNS restaurent.coupon
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v restaurent.coupon%ROWTYPE; v_customer uuid := p_customer; v_n integer;
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('owner','manager','cashier','customer','guest')
     OR NOT restaurent_app.module_on(restaurent_app.tenant_id(), 'coupons')
     OR restaurent_app.role() = 'guest' AND p_order IS NOT NULL THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: coupons are off' USING ERRCODE = '42501';
  END IF;
  IF restaurent_app.role() = 'customer' THEN v_customer := restaurent_app.customer_id(); END IF;
  SELECT c.* INTO v FROM restaurent.coupon c
   WHERE c.tenant_id = restaurent_app.tenant_id() AND c.code = p_code FOR UPDATE;
  IF NOT FOUND OR NOT v.is_active OR v.starts_at > now() OR v.ends_at <= now() THEN
    RAISE EXCEPTION 'COUPON_INVALID: this coupon is not valid' USING ERRCODE = 'P0001';
  END IF;
  IF p_subtotal < v.min_order_paise THEN
    RAISE EXCEPTION 'COUPON_INVALID: this coupon needs items for at least Rs.%', trim_scale(v.min_order_paise / 100.0)
      USING ERRCODE = 'P0001';
  END IF;
  IF v.max_uses IS NOT NULL THEN
    SELECT count(*) INTO v_n FROM restaurent.coupon_use u WHERE u.coupon_id = v.id AND u.released_at IS NULL;
    IF v_n >= v.max_uses THEN
      RAISE EXCEPTION 'COUPON_INVALID: this coupon has been used up' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF v.max_per_customer IS NOT NULL THEN
    IF v_customer IS NULL THEN
      IF restaurent_app.role() <> 'guest' AND p_order IS NOT NULL THEN
        RAISE EXCEPTION 'COUPON_INVALID: this coupon needs the customer''s phone number' USING ERRCODE = 'P0001';
      END IF;
    ELSE
      SELECT count(*) INTO v_n FROM restaurent.coupon_use u
       WHERE u.coupon_id = v.id AND u.customer_id = v_customer AND u.released_at IS NULL;
      IF v_n >= v.max_per_customer THEN
        RAISE EXCEPTION 'COUPON_INVALID: this customer has already used this coupon' USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;
  IF p_order IS NOT NULL THEN
    PERFORM 1 FROM restaurent.orders o
      WHERE o.id = p_order AND o.tenant_id = v.tenant_id
        AND (restaurent_app.role() = 'customer' AND o.customer_id = restaurent_app.customer_id()
             OR restaurent_app.role() <> 'customer' AND restaurent_app.branch_ok(o.branch_id));
    IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: order not found' USING ERRCODE = 'P0002'; END IF;
    INSERT INTO restaurent.coupon_use (tenant_id, coupon_id, order_id, customer_id, amount_paise)
    VALUES (v.tenant_id, v.id, p_order, v_customer, p_amount);
  END IF;
  RETURN v;
END $$;

-- ----------------------------------------------------------------------------
-- Points.
-- ----------------------------------------------------------------------------
-- A customer asks for themselves; front staff by the phone number.
CREATE OR REPLACE FUNCTION restaurent_app.loyalty_balance(p_customer uuid, p_phone text)
RETURNS TABLE (customer_id uuid, display_name text, points bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
  SELECT c.id, c.display_name,
         coalesce((SELECT sum(e.points) FROM restaurent.loyalty_entry e
                    WHERE e.tenant_id = c.tenant_id AND e.customer_id = c.id), 0)::bigint
    FROM restaurent.customer c
   WHERE c.tenant_id = restaurent_app.tenant_id() AND c.status <> 'anonymised'
     AND CASE restaurent_app.role()
           WHEN 'customer' THEN c.id = restaurent_app.customer_id()
           WHEN 'owner' THEN c.id = p_customer OR c.phone_e164 = p_phone
           WHEN 'manager' THEN c.id = p_customer OR c.phone_e164 = p_phone
           WHEN 'cashier' THEN c.id = p_customer OR c.phone_e164 = p_phone
           ELSE false END
   LIMIT 1
$$;

-- Spend points on an order. The customer row is the lock, so the same points
-- cannot be spent twice at the same moment.
CREATE OR REPLACE FUNCTION restaurent_app.loyalty_use(p_order uuid, p_points integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE o restaurent.orders%ROWTYPE; v_have bigint;
BEGIN
  SELECT x.* INTO o FROM restaurent.orders x
   WHERE x.id = p_order AND x.tenant_id = restaurent_app.tenant_id()
     AND (restaurent_app.role() = 'customer' AND x.customer_id = restaurent_app.customer_id()
          OR restaurent_app.role() IN ('owner','manager','cashier') AND restaurent_app.branch_ok(x.branch_id));
  IF NOT FOUND OR o.customer_id IS NULL OR p_points IS NULL OR p_points <= 0
     OR NOT restaurent_app.module_on(o.tenant_id, 'loyalty') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: points cannot be used on this order' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM restaurent.customer c WHERE c.id = o.customer_id FOR UPDATE;
  SELECT coalesce(sum(e.points), 0) INTO v_have FROM restaurent.loyalty_entry e
   WHERE e.tenant_id = o.tenant_id AND e.customer_id = o.customer_id;
  IF v_have < p_points THEN
    RAISE EXCEPTION 'STATE_CONFLICT: only % points are left', greatest(v_have, 0) USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO restaurent.loyalty_entry (tenant_id, customer_id, points, kind, order_id, dedupe_key, actor_id, actor_role)
  VALUES (o.tenant_id, o.customer_id, -p_points, 'use', o.id, 'use:' || o.id,
          restaurent_app.actor_id(), restaurent_app.role());
END $$;

-- The owner corrects a balance, with a reason.
CREATE OR REPLACE FUNCTION restaurent_app.loyalty_adjust(p_customer uuid, p_points integer, p_reason text, p_key text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'owner' OR coalesce(btrim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: the owner corrects points, with a reason' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM restaurent.customer c WHERE c.id = p_customer AND c.tenant_id = restaurent_app.tenant_id() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: customer not found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO restaurent.loyalty_entry (tenant_id, customer_id, points, kind, reason, dedupe_key, actor_id, actor_role)
  VALUES (restaurent_app.tenant_id(), p_customer, p_points, 'adjust', p_reason, 'adjust:' || p_key,
          restaurent_app.actor_id(), 'owner')
  ON CONFLICT (tenant_id, dedupe_key) DO NOTHING;
END $$;

-- Points per 100 rupees paid, from the owner's settings. Triggers, so that
-- it covers every way an order can end: app, rider, offline, table.
CREATE OR REPLACE FUNCTION restaurent_app.order_benefits() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_rate integer; v_points integer;
BEGIN
  IF NEW.state IN ('cancelled','rejected','void') AND NEW.state <> OLD.state THEN
    UPDATE restaurent.coupon_use SET released_at = now() WHERE order_id = NEW.id AND released_at IS NULL;
    INSERT INTO restaurent.loyalty_entry (tenant_id, customer_id, points, kind, order_id, dedupe_key)
    SELECT e.tenant_id, e.customer_id, -e.points, 'return', NEW.id, 'return:' || NEW.id
      FROM restaurent.loyalty_entry e WHERE e.tenant_id = NEW.tenant_id AND e.dedupe_key = 'use:' || NEW.id
    ON CONFLICT (tenant_id, dedupe_key) DO NOTHING;
  ELSIF NEW.state IN ('delivered','picked_up') AND NEW.payment_state = 'paid' AND NEW.customer_id IS NOT NULL
        AND restaurent_app.module_on(NEW.tenant_id, 'loyalty') THEN
    SELECT CASE WHEN c.public_config->'loyalty'->>'points_per_100' ~ '^[0-9]{1,4}$'
                THEN (c.public_config->'loyalty'->>'points_per_100')::integer ELSE 5 END
      INTO v_rate FROM restaurent.tenant_config c WHERE c.tenant_id = NEW.tenant_id;
    v_points := floor(NEW.total_paise::numeric * v_rate / 10000);
    IF v_points > 0 THEN
      INSERT INTO restaurent.loyalty_entry (tenant_id, customer_id, points, kind, order_id, dedupe_key)
      VALUES (NEW.tenant_id, NEW.customer_id, v_points, 'earn', NEW.id, 'earn:' || NEW.id)
      ON CONFLICT (tenant_id, dedupe_key) DO NOTHING;
    END IF;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS orders_benefits ON restaurent.orders;
CREATE TRIGGER orders_benefits AFTER UPDATE OF state, payment_state ON restaurent.orders
  FOR EACH ROW EXECUTE FUNCTION restaurent_app.order_benefits();

-- Money given back takes its points along.
CREATE OR REPLACE FUNCTION restaurent_app.refund_benefits() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF NEW.state = 'done' AND OLD.state <> 'done' AND NEW.kind = 'items' THEN
    INSERT INTO restaurent.loyalty_entry (tenant_id, customer_id, points, kind, order_id, dedupe_key)
    SELECT e.tenant_id, e.customer_id, -least(e.points, floor(e.points * NEW.amount_paise::numeric / o.total_paise))::integer,
           'takeback', o.id, 'refund:' || NEW.id
      FROM restaurent.orders o
      JOIN restaurent.loyalty_entry e ON e.tenant_id = o.tenant_id AND e.dedupe_key = 'earn:' || o.id
     WHERE o.id = NEW.order_id AND o.total_paise > 0
       AND floor(e.points * NEW.amount_paise::numeric / o.total_paise) > 0
    ON CONFLICT (tenant_id, dedupe_key) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS refund_benefits ON restaurent.refund;
CREATE TRIGGER refund_benefits AFTER UPDATE OF state ON restaurent.refund
  FOR EACH ROW EXECUTE FUNCTION restaurent_app.refund_benefits();

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['coupon_apply(text, uuid, bigint, uuid, bigint)', 'loyalty_balance(uuid, text)',
      'loyalty_use(uuid, integer)', 'loyalty_adjust(uuid, integer, text, text)', 'order_benefits()', 'refund_benefits()'] LOOP
    EXECUTE format('ALTER FUNCTION restaurent_app.%s OWNER TO restaurent_definer', f);
    EXECUTE format('REVOKE ALL ON FUNCTION restaurent_app.%s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION restaurent_app.coupon_apply(text, uuid, bigint, uuid, bigint),
  restaurent_app.loyalty_balance(uuid, text), restaurent_app.loyalty_use(uuid, integer),
  restaurent_app.loyalty_adjust(uuid, integer, text, text) TO restaurent_core;

COMMIT;
