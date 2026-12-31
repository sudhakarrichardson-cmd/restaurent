-- ============================================================================
-- PlotFarms-Restaurent — 0005_manual_orders.sql
-- Manual order-taking by owner/manager/cashier (phone / walk-in entry in
-- the Android app and web staff console). Orders enter the SAME pipeline
-- as customer web + PA (server price/GST, atomic slot reserve, cashier
-- accept/KOT/bill/delivery); channel='manual', audit source=manual with
-- entry (phone|walk_in) + created_by staff membership id.
--
-- Customer resolve-or-create goes through restaurent_app.staff_upsert_customer()
-- (SECURITY DEFINER, id only): cashier/manager customer SELECT is
-- branch-order-scoped (B1b), so a phone lookup for a returning customer
-- with no order in this branch would otherwise miss and duplicate.
-- Chef/delivery are refused inside the function and by the Core tool
-- role gate. item_cost untouched (bought price owner-only).
-- ============================================================================

BEGIN;

ALTER TABLE restaurent.orders DROP CONSTRAINT IF EXISTS orders_channel_check;
ALTER TABLE restaurent.orders ADD CONSTRAINT orders_channel_check
  CHECK (channel IN ('web','whatsapp','telegram','counter','phone',
                     'android_app','pa','manual'));

CREATE OR REPLACE FUNCTION restaurent_app.staff_upsert_customer(p_phone text, p_name text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE
  v_id uuid;
  v_status text;
BEGIN
  IF restaurent_app.role() NOT IN ('owner','manager','cashier') OR restaurent_app.tenant_id() IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: owner/manager/cashier role required'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO restaurent.customer (tenant_id, phone_e164, display_name)
  VALUES (restaurent_app.tenant_id(), p_phone, nullif(btrim(coalesce(p_name, '')), ''))
  ON CONFLICT (tenant_id, phone_e164)
    WHERE phone_e164 IS NOT NULL AND status <> 'anonymised'
  DO UPDATE SET display_name =
    coalesce(restaurent.customer.display_name, EXCLUDED.display_name)
  RETURNING id, status INTO v_id, v_status;
  IF v_status = 'blocked' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: customer is blocked' USING ERRCODE = '42501';
  END IF;
  RETURN v_id;
END $$;
ALTER FUNCTION restaurent_app.staff_upsert_customer(text, text) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.staff_upsert_customer(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.staff_upsert_customer(text, text) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.staff_upsert_customer(text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.staff_upsert_customer(text, text) TO restaurent_core;

COMMIT;
