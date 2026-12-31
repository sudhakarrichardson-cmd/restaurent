-- ============================================================================
-- PlotFarms-Restaurent — 0013_reservations.sql
-- Phase 3 table reservations (docs/state-machines, section 4).
--   * A booking holds real tables from the moment it is asked for. Tables are
--     given out by one function that takes a lock per branch, so two people
--     can never get the same table for the same time.
--   * starts_at is always the time that is being held. When staff offer
--     another time, that new time is held and the first one is let go.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS restaurent.dining_table (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id  uuid NOT NULL,
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  seats      integer NOT NULL CHECK (seats BETWEEN 1 AND 50),
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, branch_id, id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS dining_table_name_uidx
  ON restaurent.dining_table (tenant_id, branch_id, lower(name));

CREATE TABLE IF NOT EXISTS restaurent.reservation (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id           uuid NOT NULL,
  reservation_number  bigint GENERATED ALWAYS AS IDENTITY,
  customer_id         uuid,
  customer_name       text NOT NULL CHECK (length(btrim(customer_name)) BETWEEN 1 AND 100),
  customer_phone      text,
  party_size          integer NOT NULL CHECK (party_size BETWEEN 1 AND 100),
  starts_at           timestamptz NOT NULL,
  ends_at             timestamptz NOT NULL,
  requested_starts_at timestamptz NOT NULL,
  table_ids           uuid[] NOT NULL DEFAULT '{}',
  state               text NOT NULL DEFAULT 'requested'
                      CHECK (state IN ('requested','confirmed','counter_proposed','seated','completed',
                                       'rejected','cancelled','no_show','expired')),
  respond_by          timestamptz,
  note                text,
  reason              text,
  channel             text NOT NULL DEFAULT 'web'
                      CHECK (channel IN ('web','whatsapp','telegram','staff')),
  created_by          uuid,
  handled_by          uuid,
  idempotency_key     text NOT NULL,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, customer_id) REFERENCES restaurent.customer (tenant_id, id)
    ON DELETE SET NULL (customer_id)
);
CREATE INDEX IF NOT EXISTS reservation_time_idx
  ON restaurent.reservation (tenant_id, branch_id, starts_at);
CREATE INDEX IF NOT EXISTS reservation_customer_idx
  ON restaurent.reservation (tenant_id, customer_id, starts_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['dining_table','reservation'] LOOP
    EXECUTE format('ALTER TABLE restaurent.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE restaurent.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON restaurent.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_definer', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR ALL TO restaurent_definer USING (true) WITH CHECK (true)',
                   t || '_definer', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_front', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR SELECT TO restaurent_core
      USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
             AND restaurent_app.role() IN (''owner'',''manager'',''cashier''))', t || '_front', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON restaurent.dining_table TO restaurent_core;
GRANT SELECT, INSERT ON restaurent.reservation TO restaurent_core;
-- Not the time and not the tables: reservation_hold gives those out.
GRANT UPDATE (state, reason, handled_by, respond_by, updated_at) ON restaurent.reservation TO restaurent_core;
GRANT SELECT ON restaurent.dining_table TO restaurent_definer;
GRANT SELECT, UPDATE ON restaurent.reservation TO restaurent_definer;

DROP POLICY IF EXISTS dining_table_insert ON restaurent.dining_table;
CREATE POLICY dining_table_insert ON restaurent.dining_table FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
              AND restaurent_app.role() IN ('owner','manager'));
DROP POLICY IF EXISTS dining_table_update ON restaurent.dining_table;
CREATE POLICY dining_table_update ON restaurent.dining_table FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('owner','manager'))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
              AND restaurent_app.role() IN ('owner','manager'));

DROP POLICY IF EXISTS reservation_own ON restaurent.reservation;
CREATE POLICY reservation_own ON restaurent.reservation FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'customer'
         AND customer_id = restaurent_app.customer_id());
DROP POLICY IF EXISTS reservation_insert ON restaurent.reservation;
CREATE POLICY reservation_insert ON restaurent.reservation FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id()
    AND (restaurent_app.role() = 'customer' AND customer_id = restaurent_app.customer_id()
           AND state = 'requested' AND created_by IS NULL
         OR restaurent_app.role() IN ('owner','manager','cashier') AND restaurent_app.branch_ok(branch_id)));
DROP POLICY IF EXISTS reservation_update_front ON restaurent.reservation;
CREATE POLICY reservation_update_front ON restaurent.reservation FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('owner','manager','cashier'))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('owner','manager','cashier'));
-- A customer may take the offered time, or cancel.
DROP POLICY IF EXISTS reservation_update_own ON restaurent.reservation;
CREATE POLICY reservation_update_own ON restaurent.reservation FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'customer'
         AND customer_id = restaurent_app.customer_id()
         AND state IN ('requested','counter_proposed','confirmed'))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND customer_id = restaurent_app.customer_id()
         AND state IN ('confirmed','cancelled'));

CREATE OR REPLACE FUNCTION restaurent_app.guard_reservation() RETURNS trigger
LANGUAGE plpgsql SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF current_user <> 'restaurent_core' THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.table_ids <> '{}' THEN
      RAISE EXCEPTION 'FORBIDDEN_SCOPE: tables are given out by reservation_hold' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state <> OLD.state AND NOT (CASE OLD.state
      WHEN 'requested' THEN NEW.state IN ('confirmed','counter_proposed','rejected','cancelled')
                            AND NOT (NEW.state = 'confirmed' AND restaurent_app.role() = 'customer')
      WHEN 'counter_proposed' THEN NEW.state IN ('confirmed','cancelled')
      WHEN 'confirmed' THEN NEW.state IN ('seated','cancelled','no_show')
      WHEN 'seated' THEN NEW.state = 'completed'
      ELSE false END) THEN
    RAISE EXCEPTION 'STATE_CONFLICT: this booking is %', replace(OLD.state, '_', ' ') USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS reservation_guard ON restaurent.reservation;
CREATE TRIGGER reservation_guard BEFORE INSERT OR UPDATE ON restaurent.reservation
  FOR EACH ROW EXECUTE FUNCTION restaurent_app.guard_reservation();

-- ----------------------------------------------------------------------------
-- Giving out tables.
-- ----------------------------------------------------------------------------
-- Unanswered requests end by themselves, and so do bookings nobody closed.
-- Called whenever tables or bookings are looked at; no scheduler is needed.
CREATE OR REPLACE FUNCTION restaurent_app.reservations_sweep(p_branch uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  UPDATE restaurent.reservation r
     SET state = CASE r.state WHEN 'confirmed' THEN 'no_show' WHEN 'seated' THEN 'completed' ELSE 'expired' END,
         updated_at = now()
   WHERE r.tenant_id = restaurent_app.tenant_id() AND r.branch_id = p_branch
     AND (r.state IN ('requested','counter_proposed') AND r.respond_by < now()
          OR r.state = 'confirmed' AND r.ends_at < now()
          OR r.state = 'seated' AND r.ends_at < now() - interval '6 hours');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- The smallest free table that fits; if none is big enough, free tables put
-- together, biggest first. NULL = no room.
CREATE OR REPLACE FUNCTION restaurent_app.internal_pick_tables(
  p_branch uuid, p_starts timestamptz, p_ends timestamptz, p_party integer, p_except uuid)
RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_one uuid; v_ids uuid[] := '{}'; v_seats integer := 0; r record;
BEGIN
  FOR r IN
    SELECT t.id, t.seats FROM restaurent.dining_table t
     WHERE t.tenant_id = restaurent_app.tenant_id() AND t.branch_id = p_branch AND t.is_active
       AND NOT EXISTS (
         SELECT 1 FROM restaurent.reservation b
          WHERE b.tenant_id = t.tenant_id AND b.branch_id = t.branch_id AND t.id = ANY (b.table_ids)
            AND b.id IS DISTINCT FROM p_except
            AND (b.state IN ('confirmed','seated')
                 OR b.state IN ('requested','counter_proposed') AND b.respond_by >= now())
            AND b.starts_at < p_ends
            -- A party still sitting there keeps the table.
            AND CASE WHEN b.state = 'seated' THEN greatest(b.ends_at, now()) ELSE b.ends_at END > p_starts)
     ORDER BY t.seats DESC, t.name DESC
  LOOP
    IF r.seats >= p_party THEN v_one := r.id; END IF; -- the last one is the smallest
    IF v_seats < p_party THEN v_ids := v_ids || r.id; v_seats := v_seats + r.seats; END IF;
  END LOOP;
  IF v_one IS NOT NULL THEN RETURN ARRAY[v_one]; END IF;
  IF v_seats >= p_party THEN RETURN v_ids; END IF;
  RETURN NULL;
END $$;

-- Which of these times have room? No names, no numbers: safe for anybody.
CREATE OR REPLACE FUNCTION restaurent_app.reservation_free(
  p_branch uuid, p_starts timestamptz[], p_minutes integer, p_party integer)
RETURNS TABLE (starts_at timestamptz, free boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF NOT restaurent_app.module_on(restaurent_app.tenant_id(), 'table_reservations')
     OR cardinality(p_starts) > 100 THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: bookings are off' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT s, restaurent_app.internal_pick_tables(p_branch, s,
      s + make_interval(mins => p_minutes), p_party, NULL) IS NOT NULL
    FROM unnest(p_starts) AS s;
END $$;

-- Hold tables for a booking at a time (or move it there). Staff may name the
-- tables themselves.
CREATE OR REPLACE FUNCTION restaurent_app.reservation_hold(
  p_id uuid, p_starts timestamptz, p_minutes integer, p_tables uuid[])
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v restaurent.reservation%ROWTYPE; v_tables uuid[]; v_ends timestamptz; v_seats integer; v_n integer;
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('customer','owner','manager','cashier')
     OR p_minutes NOT BETWEEN 15 AND 600 THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: this role may not book tables' USING ERRCODE = '42501';
  END IF;
  SELECT r.* INTO v FROM restaurent.reservation r
   WHERE r.id = p_id AND r.tenant_id = restaurent_app.tenant_id()
     AND (restaurent_app.role() = 'customer' AND r.customer_id = restaurent_app.customer_id()
            AND r.table_ids = '{}' AND p_tables IS NULL
          OR restaurent_app.role() <> 'customer' AND restaurent_app.branch_ok(r.branch_id));
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: booking not found' USING ERRCODE = 'P0002'; END IF;
  -- One table is given out at a time in a branch.
  PERFORM pg_advisory_xact_lock(hashtext('tables:' || v.branch_id));
  SELECT r.* INTO v FROM restaurent.reservation r WHERE r.id = p_id FOR UPDATE;
  IF v.state NOT IN ('requested','counter_proposed','confirmed') THEN
    RAISE EXCEPTION 'STATE_CONFLICT: this booking is %', replace(v.state, '_', ' ') USING ERRCODE = 'P0001';
  END IF;
  v_ends := p_starts + make_interval(mins => p_minutes);
  IF p_tables IS NULL THEN
    v_tables := restaurent_app.internal_pick_tables(v.branch_id, p_starts, v_ends, v.party_size, v.id);
  ELSE
    SELECT count(*), coalesce(sum(t.seats), 0), array_agg(t.id) INTO v_n, v_seats, v_tables
      FROM restaurent.dining_table t
     WHERE t.tenant_id = v.tenant_id AND t.branch_id = v.branch_id AND t.is_active AND t.id = ANY (p_tables);
    IF v_n = 0 OR v_n <> cardinality(p_tables) THEN
      RAISE EXCEPTION 'NOT_FOUND: table not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_seats < v.party_size THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: these tables seat only %', v_seats USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM restaurent.reservation b
                WHERE b.tenant_id = v.tenant_id AND b.branch_id = v.branch_id AND b.id <> v.id
                  AND b.table_ids && v_tables
                  AND (b.state IN ('confirmed','seated')
                       OR b.state IN ('requested','counter_proposed') AND b.respond_by >= now())
                  AND b.starts_at < v_ends
                  AND CASE WHEN b.state = 'seated' THEN greatest(b.ends_at, now()) ELSE b.ends_at END > p_starts) THEN
      v_tables := NULL;
    END IF;
  END IF;
  IF v_tables IS NULL THEN
    RAISE EXCEPTION 'SLOT_FULL: no free table for that many people at that time' USING ERRCODE = 'P0001';
  END IF;
  UPDATE restaurent.reservation
     SET table_ids = v_tables, starts_at = p_starts, ends_at = v_ends, updated_at = now() WHERE id = v.id;
  RETURN v_tables;
END $$;

-- A customer cannot confirm their own request. The restaurant's own setting
-- can (reservations.auto_confirm), and that is read here, not taken on trust.
CREATE OR REPLACE FUNCTION restaurent_app.reservation_auto_confirm(p_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  UPDATE restaurent.reservation r SET state = 'confirmed', respond_by = NULL, updated_at = now()
   WHERE r.id = p_id AND r.tenant_id = restaurent_app.tenant_id() AND r.state = 'requested'
     AND r.table_ids <> '{}' AND r.customer_id = restaurent_app.customer_id()
     AND EXISTS (SELECT 1 FROM restaurent.tenant_config c WHERE c.tenant_id = r.tenant_id
                  AND c.public_config->'reservations'->>'auto_confirm' = 'true');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n = 1;
END $$;

-- ----------------------------------------------------------------------------
-- Chat: staff hear of a new request, and a person who booked in a chat hears
-- the answer there.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restaurent_app.reservation_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_params jsonb := jsonb_build_object('number', NEW.reservation_number, 'name', NEW.customer_name,
    'party', NEW.party_size, 'startsAt', NEW.starts_at, 'reason', NEW.reason);
BEGIN
  IF NOT restaurent_app.module_on(NEW.tenant_id, 'chat_ordering') THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state = 'requested' THEN
      INSERT INTO restaurent.chat_message (tenant_id, conversation_id, direction, author, template, params, delivery)
      SELECT NEW.tenant_id, c.id, 'out', 'system', 'booking_new', v_params, 'queued'
        FROM restaurent.conversation c
        JOIN restaurent.membership m ON m.tenant_id = c.tenant_id AND m.id = c.membership_id
       WHERE c.tenant_id = NEW.tenant_id AND m.status = 'active'
         AND (m.role = 'owner' OR m.role IN ('manager','cashier') AND m.branch_id = NEW.branch_id);
    END IF;
  ELSIF NEW.state <> OLD.state AND NEW.channel IN ('whatsapp','telegram') AND NEW.customer_id IS NOT NULL
        AND NEW.state IN ('confirmed','counter_proposed','rejected','cancelled','expired')
        AND restaurent_app.role() IS DISTINCT FROM 'customer' THEN
    INSERT INTO restaurent.chat_message (tenant_id, conversation_id, direction, author, template, params, delivery)
    SELECT NEW.tenant_id, c.id, 'out', 'system', 'booking_' || NEW.state, v_params, 'queued'
      FROM restaurent.conversation c
     WHERE c.tenant_id = NEW.tenant_id AND c.customer_id = NEW.customer_id AND c.channel = NEW.channel
     ORDER BY c.updated_at DESC LIMIT 1;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS reservation_chat ON restaurent.reservation;
-- At the end of the transaction, so that the message has the final time.
CREATE CONSTRAINT TRIGGER reservation_chat AFTER INSERT OR UPDATE OF state ON restaurent.reservation
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION restaurent_app.reservation_notice();

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['guard_reservation()', 'reservations_sweep(uuid)',
      'internal_pick_tables(uuid, timestamptz, timestamptz, integer, uuid)',
      'reservation_free(uuid, timestamptz[], integer, integer)',
      'reservation_hold(uuid, timestamptz, integer, uuid[])', 'reservation_auto_confirm(uuid)', 'reservation_notice()'] LOOP
    IF f NOT LIKE 'guard%' THEN
      EXECUTE format('ALTER FUNCTION restaurent_app.%s OWNER TO restaurent_definer', f);
    END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION restaurent_app.%s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION restaurent_app.reservations_sweep(uuid),
  restaurent_app.reservation_free(uuid, timestamptz[], integer, integer),
  restaurent_app.reservation_auto_confirm(uuid),
  restaurent_app.reservation_hold(uuid, timestamptz, integer, uuid[]) TO restaurent_core;

COMMIT;
