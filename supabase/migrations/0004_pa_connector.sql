-- ============================================================================
-- PlotFarms-Restaurent — 0004_pa_connector.sql
-- PA Connector plugin (PlotFarms Personal Assistant inbound adapter,
-- docs/pa-connector.md). Default OFF per tenant
-- (public_config.modules.pa_connector.enabled); connection details live in
-- owner_config.pa_connector { app_id, secret_env, branch_id?,
-- service_pincodes?, rate_limit_per_minute? } — secret_env is the NAME of
-- a server env var, never a secret value.
--
-- Model: Core authenticates the PA caller by HMAC (server-side, secret from
-- env) and then runs the request transaction with claim role 'pa' bound to
-- the app_id's tenant+branch (resolved server-side, never client-asserted).
-- RLS for 'pa' is narrow by construction:
--   * menu/slot/branch/config-public reads in its own tenant (selling
--     prices only — item_cost stays owner-only, untouched by this file);
--   * orders/order_item ONLY where channel='pa' in its tenant+branch, so
--     PA can never read or cancel a web/counter/whatsapp order, and never
--     another tenant's rows;
--   * audit/status-history inserts as itself (source=pa in audit detail).
-- Customer identity resolution goes through app.pa_upsert_customer()
-- (SECURITY DEFINER, returns id only) so 'pa' gets NO customer-table
-- SELECT — no customer-history probing. app_id -> tenant/branch/config
-- resolution goes through app.pa_resolve_app() (exact app_id match,
-- returns only the fields Core needs; secret_env is a name, not a value).
-- ============================================================================

BEGIN;

-- orders.channel gains 'pa' (audit source=pa; cashier queue/KOT/bill flow
-- is channel-agnostic and unchanged).
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_channel_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_channel_check
  CHECK (channel IN ('web','whatsapp','telegram','counter','phone',
                     'android_app','pa'));

-- ----------------------------------------------------------------------------
-- app_definer access for the two PA resolver functions below.
-- ----------------------------------------------------------------------------
GRANT SELECT ON public.tenant_config TO app_definer;
GRANT SELECT ON public.branch TO app_definer;
GRANT INSERT, UPDATE ON public.customer TO app_definer;

DROP POLICY IF EXISTS tenant_config_definer_select ON public.tenant_config;
CREATE POLICY tenant_config_definer_select ON public.tenant_config
  FOR SELECT TO app_definer USING (true);
DROP POLICY IF EXISTS branch_definer_select ON public.branch;
CREATE POLICY branch_definer_select ON public.branch
  FOR SELECT TO app_definer USING (true);
DROP POLICY IF EXISTS customer_definer_insert ON public.customer;
CREATE POLICY customer_definer_insert ON public.customer
  FOR INSERT TO app_definer WITH CHECK (true);
DROP POLICY IF EXISTS customer_definer_update ON public.customer;
CREATE POLICY customer_definer_update ON public.customer
  FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
-- customer_definer_select already exists (0002, phone resolver).

-- ----------------------------------------------------------------------------
-- app_id -> tenant/branch/connector config. Exact match on
-- owner_config.pa_connector.app_id; tenant must be live. Returns ONLY the
-- connector fields (never the whole owner_config, never a secret value).
-- Callable pre-auth by Core (role claim 'preauth'); an unknown app_id
-- returns zero rows, indistinguishable from a wrong-secret rejection.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.pa_resolve_app(p_app_id text)
RETURNS TABLE (
  tenant_id uuid,
  branch_id uuid,
  enabled boolean,
  secret_env text,
  service_pincodes jsonb,
  delivery_service_pincodes jsonb,
  cancel_enabled boolean,
  cancel_window_minutes integer,
  rate_limit_per_minute integer,
  plan_addons jsonb
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT
    tc.tenant_id,
    coalesce(
      (SELECT b.id FROM public.branch b
        WHERE b.tenant_id = tc.tenant_id AND b.status = 'active'
          AND b.id::text = tc.owner_config->'pa_connector'->>'branch_id'),
      (SELECT b.id FROM public.branch b
        WHERE b.tenant_id = tc.tenant_id AND b.status = 'active'
        ORDER BY b.created_at LIMIT 1)
    ) AS branch_id,
    coalesce(tc.public_config->'modules'->'pa_connector'->>'enabled', 'false') = 'true'
      AS enabled,
    tc.owner_config->'pa_connector'->>'secret_env' AS secret_env,
    tc.owner_config->'pa_connector'->'service_pincodes' AS service_pincodes,
    tc.public_config->'delivery'->'service_pincodes' AS delivery_service_pincodes,
    coalesce(
      tc.public_config->'modules'->'pa_connector'->'capabilities'->>'cancel',
      'false') = 'true' AS cancel_enabled,
    CASE
      WHEN tc.public_config->'modules'->'pa_connector'->>'cancel_window_minutes'
             ~ '^[0-9]+$'
        THEN (tc.public_config->'modules'->'pa_connector'->>'cancel_window_minutes')::integer
      WHEN tc.public_config->>'cancel_window_minutes' ~ '^[0-9]+$'
        THEN (tc.public_config->>'cancel_window_minutes')::integer
      ELSE 10
    END AS cancel_window_minutes,
    CASE
      WHEN tc.owner_config->'pa_connector'->>'rate_limit_per_minute' ~ '^[0-9]+$'
        THEN (tc.owner_config->'pa_connector'->>'rate_limit_per_minute')::integer
      ELSE 60
    END AS rate_limit_per_minute,
    coalesce(tc.owner_config->'plan_addons',
             tc.owner_config->'plan'->'addons') AS plan_addons
  FROM public.tenant_config tc
  JOIN public.tenant t ON t.id = tc.tenant_id
  WHERE tc.owner_config->'pa_connector'->>'app_id' = p_app_id
    AND t.status IN ('active','grace','demo')
$$;
ALTER FUNCTION app.pa_resolve_app(text) OWNER TO app_definer;
REVOKE ALL ON FUNCTION app.pa_resolve_app(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.pa_resolve_app(text) FROM anon;
REVOKE ALL ON FUNCTION app.pa_resolve_app(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION app.pa_resolve_app(text) TO core_app;

-- ----------------------------------------------------------------------------
-- Customer resolve-or-create for a PA order. Role 'pa' + tenant claim are
-- enforced inside; returns the customer id ONLY (no history, no other
-- fields). An existing display_name is never overwritten by PA input.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.pa_upsert_customer(p_phone text, p_name text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id uuid;
  v_status text;
BEGIN
  IF app.role() IS DISTINCT FROM 'pa' OR app.tenant_id() IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: pa role required' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.customer (tenant_id, phone_e164, display_name)
  VALUES (app.tenant_id(), p_phone, nullif(btrim(coalesce(p_name, '')), ''))
  ON CONFLICT (tenant_id, phone_e164)
    WHERE phone_e164 IS NOT NULL AND status <> 'anonymised'
  DO UPDATE SET display_name =
    coalesce(public.customer.display_name, EXCLUDED.display_name)
  RETURNING id, status INTO v_id, v_status;
  IF v_status = 'blocked' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: customer is blocked' USING ERRCODE = '42501';
  END IF;
  RETURN v_id;
END $$;
ALTER FUNCTION app.pa_upsert_customer(text, text) OWNER TO app_definer;
REVOKE ALL ON FUNCTION app.pa_upsert_customer(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.pa_upsert_customer(text, text) FROM anon;
REVOKE ALL ON FUNCTION app.pa_upsert_customer(text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION app.pa_upsert_customer(text, text) TO core_app;

-- ----------------------------------------------------------------------------
-- Slot reserve/release: add 'pa' to the allowed roles (bodies otherwise
-- identical to 0003 reserve / 0002 release — atomic SLOT_FULL guard kept).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.reserve_slot(p_slot_id uuid)
RETURNS TABLE (slot_id uuid, starts_at timestamptz, booked_count integer, capacity integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_row public.slot%ROWTYPE;
BEGIN
  IF app.role() NOT IN ('customer','owner','manager','cashier','pa') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: role may not reserve slots' USING ERRCODE = '42501';
  END IF;
  UPDATE public.slot s
     SET booked_count = s.booked_count + 1
   WHERE s.id = p_slot_id
     AND s.tenant_id = app.tenant_id()
     AND (app.branch_id() IS NULL OR s.branch_id = app.branch_id())
     AND s.status = 'open'
     AND s.booked_count < s.capacity
     AND now() <= s.starts_at - make_interval(mins => s.cutoff_minutes)
  RETURNING s.* INTO v_row;
  IF NOT FOUND THEN
    SELECT s.* INTO v_row FROM public.slot s
     WHERE s.id = p_slot_id AND s.tenant_id = app.tenant_id();
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND: slot not found' USING ERRCODE = 'P0002';
    END IF;
    IF app.branch_id() IS NOT NULL AND v_row.branch_id <> app.branch_id() THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: slot belongs to a different branch'
        USING ERRCODE = '22023';
    END IF;
    IF v_row.status <> 'open'
       OR now() > v_row.starts_at - make_interval(mins => v_row.cutoff_minutes) THEN
      RAISE EXCEPTION 'SLOT_CLOSED: slot is closed for booking' USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'SLOT_FULL: slot capacity reached' USING ERRCODE = 'P0001';
  END IF;
  RETURN QUERY SELECT v_row.id, v_row.starts_at, v_row.booked_count, v_row.capacity;
END $$;
ALTER FUNCTION app.reserve_slot(uuid) OWNER TO app_definer;
REVOKE ALL ON FUNCTION app.reserve_slot(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.reserve_slot(uuid) FROM anon;
REVOKE ALL ON FUNCTION app.reserve_slot(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION app.reserve_slot(uuid) TO core_app;

CREATE OR REPLACE FUNCTION app.release_slot(p_slot_id uuid)
RETURNS TABLE (slot_id uuid, booked_count integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  IF app.role() NOT IN ('customer','owner','manager','cashier','system','pa') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: role may not release slots' USING ERRCODE = '42501';
  END IF;
  UPDATE public.slot s
     SET booked_count = greatest(s.booked_count - 1, 0)
   WHERE s.id = p_slot_id AND s.tenant_id = app.tenant_id()
  RETURNING s.booked_count INTO v_count;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: slot not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY SELECT p_slot_id, v_count;
END $$;
ALTER FUNCTION app.release_slot(uuid) OWNER TO app_definer;
REVOKE ALL ON FUNCTION app.release_slot(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.release_slot(uuid) FROM anon;
REVOKE ALL ON FUNCTION app.release_slot(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION app.release_slot(uuid) TO core_app;

-- ----------------------------------------------------------------------------
-- Policies: one permissive policy per table/command (convention kept) —
-- existing predicates are reproduced with the narrow 'pa' branch added.
-- item_cost is deliberately NOT touched: bought price stays owner-only.
-- ----------------------------------------------------------------------------

-- branch / menu structure / slot reads: selling-price surfaces only.
DROP POLICY IF EXISTS branch_select ON public.branch;
CREATE POLICY branch_select ON public.branch FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND app.role() IN ('owner','manager','cashier','chef','delivery',
                            'customer','guest','pa'));

DROP POLICY IF EXISTS menu_item_select ON public.menu_item;
CREATE POLICY menu_item_select ON public.menu_item FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND app.role() IN ('owner','manager','cashier','customer','guest','pa'));

DROP POLICY IF EXISTS menu_session_select ON public.menu_session;
CREATE POLICY menu_session_select ON public.menu_session FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND app.role() IN ('owner','manager','cashier','customer','guest','pa'));

DROP POLICY IF EXISTS menu_variant_select ON public.menu_variant;
CREATE POLICY menu_variant_select ON public.menu_variant FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND app.role() IN ('owner','manager','cashier','customer','guest','pa'));

DROP POLICY IF EXISTS menu_addon_select ON public.menu_addon;
CREATE POLICY menu_addon_select ON public.menu_addon FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND app.role() IN ('owner','manager','cashier','customer','guest','pa'));

DROP POLICY IF EXISTS slot_select ON public.slot;
CREATE POLICY slot_select ON public.slot FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND app.role() IN ('owner','manager','cashier','chef','delivery',
                            'customer','guest','pa'));

-- orders: 'pa' sees/writes ONLY its own channel rows in tenant+branch.
DROP POLICY IF EXISTS orders_select ON public.orders;
CREATE POLICY orders_select ON public.orders FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
              OR (app.role() = 'customer' AND customer_id = app.customer_id())
              OR (app.role() = 'pa' AND app.branch_ok(branch_id)
                  AND channel = 'pa')));
DROP POLICY IF EXISTS orders_insert ON public.orders;
CREATE POLICY orders_insert ON public.orders FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id()
              AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
                   OR (app.role() = 'customer' AND customer_id = app.customer_id())
                   OR (app.role() = 'pa' AND app.branch_ok(branch_id)
                       AND channel = 'pa')));
DROP POLICY IF EXISTS orders_update ON public.orders;
CREATE POLICY orders_update ON public.orders FOR UPDATE TO core_app
  USING (tenant_id = app.tenant_id()
         AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
              OR (app.role() = 'customer' AND customer_id = app.customer_id()
                  AND state IN ('placed','scheduled_pending_acceptance','scheduled'))
              OR (app.role() = 'pa' AND app.branch_ok(branch_id)
                  AND channel = 'pa')))
  WITH CHECK (tenant_id = app.tenant_id()
         AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
              OR (app.role() = 'customer' AND customer_id = app.customer_id())
              OR (app.role() = 'pa' AND app.branch_ok(branch_id)
                  AND channel = 'pa')));

-- order_item: 'pa' only lines of its own channel='pa' orders.
DROP POLICY IF EXISTS order_item_select ON public.order_item;
CREATE POLICY order_item_select ON public.order_item FOR SELECT TO core_app
  USING (tenant_id = app.tenant_id()
         AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
              OR (app.role() = 'customer' AND customer_id = app.customer_id())
              OR (app.role() = 'pa' AND app.branch_ok(branch_id)
                  AND EXISTS (SELECT 1 FROM public.orders o
                               WHERE o.id = order_item.order_id
                                 AND o.tenant_id = app.tenant_id()
                                 AND o.channel = 'pa'))));
DROP POLICY IF EXISTS order_item_insert ON public.order_item;
CREATE POLICY order_item_insert ON public.order_item FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id()
              AND ((app.role() IN ('owner','manager','cashier') AND app.branch_ok(branch_id))
                   OR (app.role() = 'customer' AND customer_id = app.customer_id())
                   OR (app.role() = 'pa' AND app.branch_ok(branch_id)
                       AND EXISTS (SELECT 1 FROM public.orders o
                                    WHERE o.id = order_item.order_id
                                      AND o.tenant_id = app.tenant_id()
                                      AND o.channel = 'pa'))));

-- audit_log insert: 'pa' writes as itself (actor match still enforced).
DROP POLICY IF EXISTS audit_log_insert ON public.audit_log;
CREATE POLICY audit_log_insert ON public.audit_log FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id()
              AND app.role() IN ('owner','manager','cashier','chef','delivery',
                                 'customer','activation','pa')
              AND actor_id IS NOT DISTINCT FROM app.actor_id()
              AND actor_role IS NOT DISTINCT FROM app.role()
              AND (branch_id IS NULL
                   OR branch_id = app.branch_id()
                   OR app.role() = 'owner'));

-- order_status_history insert: 'pa' appends its own transitions.
DROP POLICY IF EXISTS order_status_history_insert ON public.order_status_history;
CREATE POLICY order_status_history_insert ON public.order_status_history
  FOR INSERT TO core_app
  WITH CHECK (tenant_id = app.tenant_id()
              AND app.role() IN ('owner','manager','cashier','chef','delivery',
                                 'customer','system','pa')
              AND actor_role IS NOT DISTINCT FROM app.role());

-- Config public view: 'pa' reads the public section only (pricing truth);
-- staff/owner sections stay schema-absent for it.
CREATE OR REPLACE VIEW public.config_public_view WITH (security_barrier = true) AS
SELECT tc.tenant_id, tc.config_version, tc.public_config
FROM public.tenant_config tc
WHERE tc.tenant_id = app.tenant_id()
  AND app.role() IN ('guest','preauth','customer','owner','manager',
                     'cashier','chef','delivery','pa');
REVOKE ALL ON public.config_public_view FROM PUBLIC;
REVOKE ALL ON public.config_public_view FROM anon;
REVOKE ALL ON public.config_public_view FROM authenticated;
GRANT SELECT ON public.config_public_view TO core_app;

COMMIT;
