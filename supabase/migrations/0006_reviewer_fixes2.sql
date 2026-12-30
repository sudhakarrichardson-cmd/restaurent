-- ============================================================================
-- PlotFarms-Restaurent — 0006_reviewer_fixes2.sql
-- Reviewer PASS-WITH-FIXES follow-up:
--   * Manual orders align to design L20 / FR-MAN-02/07/08: source
--     manual_phone/manual_walk_in, entry surface android_app/web_console,
--     created_by + creator-role snapshot + accepted_by on the order row
--     and on order_status_history (audit detail carries the same facts).
--     Anonymous walk-in takeaway keeps customer_id NULL (already nullable).
--   * PA app_id uniqueness: one tenant_config per app_id, enforced by a
--     unique expression index (duplicate app_id can no longer resolve to
--     an arbitrary tenant). If existing data already duplicates an app_id
--     this migration fails loudly — fix the config, never pick a winner.
--   * restaurent_app.pa_resolve_app: a CONFIGURED branch_id that is invalid/inactive/
--     another tenant's resolves to NULL branch (Core then fails with a
--     config error after HMAC) — no silent fallback to the first branch.
--     Fallback to first active branch only when branch_id is not set.
--     Also returns declared capabilities / order_types / scheduled-module
--     state so Core can enforce scheduled/delivery/takeaway capabilities.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- Order provenance (FR-MAN-08 / FR-DATA-04). created_by/accepted_by are
-- membership ids with deliberately NO foreign key (like audit_log.actor_id):
-- order history must survive membership removal. Creator role is a snapshot
-- because a membership's role can change after the order was taken.
-- ----------------------------------------------------------------------------
ALTER TABLE restaurent.orders
  ADD COLUMN IF NOT EXISTS source text
    CHECK (source IS NULL OR source IN
      ('web','whatsapp','telegram','counter','phone','android_app','pa',
       'manual','manual_phone','manual_walk_in')),
  ADD COLUMN IF NOT EXISTS entry_surface text
    CHECK (entry_surface IS NULL OR entry_surface IN
      ('chat','customer_web','pa_connector','android_app','web_console')),
  ADD COLUMN IF NOT EXISTS created_by uuid,
  ADD COLUMN IF NOT EXISTS creator_role text
    CHECK (creator_role IS NULL OR creator_role IN
      ('owner','manager','cashier','chef','delivery')),
  ADD COLUMN IF NOT EXISTS accepted_by uuid;

-- channel gains the manual sources (legacy 'manual' stays allowed so rows
-- written before this migration remain valid; new manual rows use
-- manual_phone/manual_walk_in as both channel and source).
ALTER TABLE restaurent.orders DROP CONSTRAINT IF EXISTS orders_channel_check;
ALTER TABLE restaurent.orders ADD CONSTRAINT orders_channel_check
  CHECK (channel IN ('web','whatsapp','telegram','counter','phone',
                     'android_app','pa','manual',
                     'manual_phone','manual_walk_in'));

-- Backfill provenance for pre-existing rows from the channel we do know.
UPDATE restaurent.orders SET source = channel WHERE source IS NULL;
UPDATE restaurent.orders SET entry_surface = CASE channel
    WHEN 'web' THEN 'customer_web'
    WHEN 'pa' THEN 'pa_connector'
    WHEN 'whatsapp' THEN 'chat'
    WHEN 'telegram' THEN 'chat'
    WHEN 'android_app' THEN 'android_app'
    ELSE entry_surface
  END
 WHERE entry_surface IS NULL;

CREATE INDEX IF NOT EXISTS orders_tenant_source_idx
  ON restaurent.orders (tenant_id, source, created_at);
CREATE INDEX IF NOT EXISTS orders_tenant_created_by_idx
  ON restaurent.orders (tenant_id, created_by, created_at)
  WHERE created_by IS NOT NULL;

-- Status history carries the same provenance snapshot (FR-MAN-08: order
-- row, order_status_history and audit_event all record it).
ALTER TABLE restaurent.order_status_history
  ADD COLUMN IF NOT EXISTS source text
    CHECK (source IS NULL OR source IN
      ('web','whatsapp','telegram','counter','phone','android_app','pa',
       'manual','manual_phone','manual_walk_in')),
  ADD COLUMN IF NOT EXISTS entry_surface text
    CHECK (entry_surface IS NULL OR entry_surface IN
      ('chat','customer_web','pa_connector','android_app','web_console')),
  ADD COLUMN IF NOT EXISTS created_by uuid,
  ADD COLUMN IF NOT EXISTS creator_role text
    CHECK (creator_role IS NULL OR creator_role IN
      ('owner','manager','cashier','chef','delivery')),
  ADD COLUMN IF NOT EXISTS accepted_by uuid;

-- ----------------------------------------------------------------------------
-- PA app_id uniqueness across ALL tenants: app_id is the routing key, so
-- two tenants claiming one app_id is a config error, never a coin flip.
-- ----------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS tenant_config_pa_app_id_uidx
  ON restaurent.tenant_config ((owner_config->'pa_connector'->>'app_id'))
  WHERE owner_config->'pa_connector'->>'app_id' IS NOT NULL
    AND owner_config->'pa_connector'->>'app_id' <> '';

-- ----------------------------------------------------------------------------
-- restaurent_app.pa_resolve_app v2 (return shape grows, so DROP + CREATE).
-- Configured-but-invalid branch_id -> branch_id NULL (hard config error in
-- Core after HMAC verification); only an UNSET branch_id falls back to the
-- first active branch. capabilities/order_types/scheduled_enabled let Core
-- enforce declared PA capabilities (scheduled/delivery/takeaway/cancel).
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS restaurent_app.pa_resolve_app(text);
CREATE FUNCTION restaurent_app.pa_resolve_app(p_app_id text)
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
  plan_addons jsonb,
  configured_branch_id text,
  capabilities jsonb,
  order_types jsonb,
  scheduled_enabled boolean
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
  SELECT
    tc.tenant_id,
    CASE
      WHEN nullif(btrim(coalesce(
             tc.owner_config->'pa_connector'->>'branch_id', '')), '')
             IS NOT NULL
        THEN (SELECT b.id FROM restaurent.branch b
               WHERE b.tenant_id = tc.tenant_id AND b.status = 'active'
                 AND b.id::text =
                   btrim(tc.owner_config->'pa_connector'->>'branch_id'))
      ELSE (SELECT b.id FROM restaurent.branch b
             WHERE b.tenant_id = tc.tenant_id AND b.status = 'active'
             ORDER BY b.created_at LIMIT 1)
    END AS branch_id,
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
             tc.owner_config->'plan'->'addons') AS plan_addons,
    nullif(btrim(coalesce(
      tc.owner_config->'pa_connector'->>'branch_id', '')), '')
      AS configured_branch_id,
    tc.public_config->'modules'->'pa_connector'->'capabilities'
      AS capabilities,
    tc.public_config->'order_types' AS order_types,
    CASE
      WHEN jsonb_typeof(tc.public_config->'modules'->'scheduled_orders')
             = 'boolean'
        THEN (tc.public_config->'modules'->>'scheduled_orders') = 'true'
      WHEN jsonb_typeof(tc.public_config->'modules'->'scheduled_orders')
             = 'object'
        THEN coalesce(
               tc.public_config->'modules'->'scheduled_orders'->>'enabled',
               'true') = 'true'
      ELSE true
    END AS scheduled_enabled
  FROM restaurent.tenant_config tc
  JOIN restaurent.tenant t ON t.id = tc.tenant_id
  WHERE tc.owner_config->'pa_connector'->>'app_id' = p_app_id
    AND t.status IN ('active','grace','demo')
$$;
ALTER FUNCTION restaurent_app.pa_resolve_app(text) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.pa_resolve_app(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.pa_resolve_app(text) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.pa_resolve_app(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.pa_resolve_app(text) TO restaurent_core;

COMMIT;
