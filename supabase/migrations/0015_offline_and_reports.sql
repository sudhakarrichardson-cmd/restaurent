-- ============================================================================
-- PlotFarms-Restaurent — 0015_offline_and_reports.sql
-- Phase 3 orders taken while the internet was down, and the kitchen plan.
--   * An order from a phone's waiting list carries its own key, so however
--     often it is sent, and whoever is signed in by then, it exists once.
--   * One that no longer fits (price changed, time full, dish gone) is kept
--     as a conflict for the owner or manager. It is never dropped.
-- ============================================================================

BEGIN;

ALTER TABLE restaurent.orders
  ADD COLUMN IF NOT EXISTS offline_key text,
  ADD COLUMN IF NOT EXISTS offline_number text,
  ADD COLUMN IF NOT EXISTS offline_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS offline_kot_printed boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS orders_offline_key_uidx
  ON restaurent.orders (tenant_id, offline_key) WHERE offline_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS restaurent.offline_conflict (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id          uuid NOT NULL,
  offline_key        text NOT NULL,
  offline_number     text NOT NULL,
  captured_at        timestamptz NOT NULL,
  code               text NOT NULL,
  message            text NOT NULL,
  payload            jsonb NOT NULL,        -- the order as it was taken
  shown_total_paise  bigint,                -- what the customer was told
  server_total_paise bigint,                -- what it costs now, if it can be priced
  state              text NOT NULL DEFAULT 'open' CHECK (state IN ('open','accepted','discarded')),
  order_id           uuid,
  taken_by           uuid,
  resolved_by        uuid,
  resolved_at        timestamptz,
  resolution         text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, offline_key),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS offline_conflict_open_idx
  ON restaurent.offline_conflict (tenant_id, branch_id, created_at) WHERE state = 'open';
ALTER TABLE restaurent.offline_conflict ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.offline_conflict FORCE ROW LEVEL SECURITY;
REVOKE ALL ON restaurent.offline_conflict FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON restaurent.offline_conflict TO restaurent_core;
DROP POLICY IF EXISTS offline_conflict_read ON restaurent.offline_conflict;
CREATE POLICY offline_conflict_read ON restaurent.offline_conflict FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('owner','manager','cashier'));
DROP POLICY IF EXISTS offline_conflict_insert ON restaurent.offline_conflict;
CREATE POLICY offline_conflict_insert ON restaurent.offline_conflict FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
              AND restaurent_app.role() IN ('owner','manager','cashier') AND state = 'open');
DROP POLICY IF EXISTS offline_conflict_update ON restaurent.offline_conflict;
CREATE POLICY offline_conflict_update ON restaurent.offline_conflict FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('owner','manager') AND state = 'open')
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('owner','manager'));

-- The kitchen sees which ticket was already printed while offline.
CREATE OR REPLACE VIEW restaurent.chef_kot_view WITH (security_barrier = true) AS
SELECT o.id AS order_id, o.tenant_id, o.branch_id, o.order_number,
       o.order_type, o.state, o.scheduled_for, o.created_at,
       oi.id AS order_item_id, oi.item_name_snapshot,
       oi.variant_name_snapshot, oi.addons_snapshot, oi.qty, oi.notes,
       o.notes AS order_notes, o.offline_number, o.offline_kot_printed
FROM restaurent.orders o
JOIN restaurent.order_item oi ON oi.order_id = o.id AND oi.tenant_id = o.tenant_id
WHERE o.tenant_id = restaurent_app.tenant_id()
  AND restaurent_app.role() IN ('chef','owner','manager','cashier')
  AND restaurent_app.branch_ok(o.branch_id)
  AND o.state IN ('accepted','preparing','ready');

-- What to cook for booked orders, by time. Dishes and numbers only, so the
-- chef may see it too.
CREATE OR REPLACE FUNCTION restaurent_app.prep_plan(p_branch uuid, p_from timestamptz, p_to timestamptz)
RETURNS TABLE (scheduled_for timestamptz, item text, size text, qty bigint, orders bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS NULL OR restaurent_app.role() NOT IN ('owner','manager','cashier','chef')
     OR NOT restaurent_app.branch_ok(p_branch) THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: staff role required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT o.scheduled_for, i.item_name_snapshot, i.variant_name_snapshot, sum(i.qty)::bigint,
           count(DISTINCT o.id)::bigint
      FROM restaurent.orders o JOIN restaurent.order_item i ON i.order_id = o.id
     WHERE o.tenant_id = restaurent_app.tenant_id() AND o.branch_id = p_branch
       AND o.scheduled_for >= p_from AND o.scheduled_for < p_to
       AND o.state NOT IN ('cancelled','rejected','void','no_show')
     GROUP BY 1, 2, 3 ORDER BY 1, 4 DESC, 2;
END $$;
ALTER FUNCTION restaurent_app.prep_plan(uuid, timestamptz, timestamptz) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.prep_plan(uuid, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.prep_plan(uuid, timestamptz, timestamptz) TO restaurent_core;

COMMIT;
