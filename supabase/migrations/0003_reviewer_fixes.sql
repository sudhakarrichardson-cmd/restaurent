-- PlotFarms-Restaurent — 0003_reviewer_fixes.sql
-- Reviewer findings 5-7 (backend): order note column (web checkout note),
-- atomic payment-amount application under row lock, slot reservation
-- branch enforcement, conditional state updates in the chef/delivery
-- definer functions. Same security model as 0001/0002: SECURITY DEFINER
-- functions owned by NOLOGIN restaurent_definer, pinned search_path, claims
-- checked inside, execute for restaurent_core only.

BEGIN;

-- Web checkout sends an order-level kitchen note; keep it on the order
-- (line notes stay on order_item.notes).
ALTER TABLE restaurent.orders
  ADD COLUMN IF NOT EXISTS notes text;

-- ----------------------------------------------------------------------------
-- Atomic payment recording (finding 6). Locks the order FOR UPDATE,
-- validates the amount against the CURRENT collect amount under the lock,
-- and applies collect/payment_state in the same statement path. Concurrent
-- payment_record calls serialise on the row lock: the loser re-reads the
-- reduced collect amount and is refused if it would over-collect.
-- Replaces the read-then-apply_payment_state flow in Core (that function
-- remains for compatibility but Core no longer uses it).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restaurent_app.record_payment_amount(
  p_order_id uuid, p_amount_paise bigint)
RETURNS TABLE (order_id uuid, branch_id uuid, customer_id uuid,
               assigned_delivery_membership_id uuid,
               payment_state text, collect_amount_paise bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE
  v_row restaurent.orders%ROWTYPE;
  v_remaining bigint;
  v_state text;
BEGIN
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: amountPaise must be a positive integer (paise)'
      USING ERRCODE = '22023';
  END IF;
  SELECT o.* INTO v_row FROM restaurent.orders o
   WHERE o.id = p_order_id AND o.tenant_id = restaurent_app.tenant_id()
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: order not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT ((restaurent_app.role() IN ('owner','manager','cashier') AND restaurent_app.branch_ok(v_row.branch_id))
          OR (restaurent_app.role() = 'delivery'
              AND v_row.assigned_delivery_membership_id = restaurent_app.actor_id()
              AND v_row.state IN ('ready','out_for_delivery','delivery_failed'))) THEN
    -- Delivery: same visibility window as delivery_assigned_view.
    RAISE EXCEPTION 'NOT_FOUND: order not assigned to you' USING ERRCODE = 'P0002';
  END IF;
  IF p_amount_paise > v_row.collect_amount_paise THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: amount % exceeds collect amount % paise',
      p_amount_paise, v_row.collect_amount_paise USING ERRCODE = '22023';
  END IF;
  v_remaining := v_row.collect_amount_paise - p_amount_paise;
  v_state := CASE WHEN v_remaining = 0 THEN 'paid' ELSE 'partially_paid' END;
  UPDATE restaurent.orders o
     SET payment_state = v_state,
         collect_amount_paise = v_remaining,
         updated_at = now()
   WHERE o.id = v_row.id
     AND o.collect_amount_paise = v_row.collect_amount_paise;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STATE_CONFLICT: collect amount changed concurrently; retry'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN QUERY SELECT v_row.id, v_row.branch_id, v_row.customer_id,
                      v_row.assigned_delivery_membership_id, v_state, v_remaining;
END $$;
ALTER FUNCTION restaurent_app.record_payment_amount(uuid, bigint) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.record_payment_amount(uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.record_payment_amount(uuid, bigint) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.record_payment_amount(uuid, bigint) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.record_payment_amount(uuid, bigint) TO restaurent_core;

-- ----------------------------------------------------------------------------
-- Slot reservation: also enforce the branch claim (finding 7) so a slot
-- from another branch cannot be reserved even if Core's check is bypassed.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restaurent_app.reserve_slot(p_slot_id uuid)
RETURNS TABLE (slot_id uuid, starts_at timestamptz, booked_count integer, capacity integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE
  v_row restaurent.slot%ROWTYPE;
BEGIN
  IF restaurent_app.role() NOT IN ('customer','owner','manager','cashier') THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: role may not reserve slots' USING ERRCODE = '42501';
  END IF;
  UPDATE restaurent.slot s
     SET booked_count = s.booked_count + 1
   WHERE s.id = p_slot_id
     AND s.tenant_id = restaurent_app.tenant_id()
     AND (restaurent_app.branch_id() IS NULL OR s.branch_id = restaurent_app.branch_id())
     AND s.status = 'open'
     AND s.booked_count < s.capacity
     AND now() <= s.starts_at - make_interval(mins => s.cutoff_minutes)
  RETURNING s.* INTO v_row;
  IF NOT FOUND THEN
    SELECT s.* INTO v_row FROM restaurent.slot s
     WHERE s.id = p_slot_id AND s.tenant_id = restaurent_app.tenant_id();
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND: slot not found' USING ERRCODE = 'P0002';
    END IF;
    IF restaurent_app.branch_id() IS NOT NULL AND v_row.branch_id <> restaurent_app.branch_id() THEN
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
ALTER FUNCTION restaurent_app.reserve_slot(uuid) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.reserve_slot(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.reserve_slot(uuid) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.reserve_slot(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.reserve_slot(uuid) TO restaurent_core;

-- ----------------------------------------------------------------------------
-- Chef/delivery transitions: conditional UPDATE on the validated state
-- (finding 6; the FOR UPDATE lock already serialises, this is the
-- belt-and-braces guard so a state change can never be overwritten).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restaurent_app.chef_update_order_state(
  p_order_id uuid, p_new_state text)
RETURNS TABLE (order_id uuid, state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE
  v_row restaurent.orders%ROWTYPE;
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'chef' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: chef role required' USING ERRCODE = '42501';
  END IF;
  IF p_new_state NOT IN ('preparing','ready') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: chef may set preparing/ready only'
      USING ERRCODE = '22023';
  END IF;
  SELECT o.* INTO v_row FROM restaurent.orders o
   WHERE o.id = p_order_id
     AND o.tenant_id = restaurent_app.tenant_id()
     AND o.branch_id = restaurent_app.branch_id()
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: order not visible to chef' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.state = p_new_state THEN
    RETURN QUERY SELECT v_row.id, v_row.state;
    RETURN;
  END IF;
  IF NOT ((v_row.state = 'accepted'  AND p_new_state IN ('preparing','ready'))
       OR (v_row.state = 'preparing' AND p_new_state = 'ready')) THEN
    RAISE EXCEPTION 'STATE_CONFLICT: chef cannot move % -> %', v_row.state, p_new_state
      USING ERRCODE = 'P0001';
  END IF;
  UPDATE restaurent.orders o
     SET state = p_new_state, updated_at = now()
   WHERE o.id = v_row.id AND o.state = v_row.state;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STATE_CONFLICT: order state changed concurrently; retry'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN QUERY SELECT v_row.id, p_new_state;
END $$;
ALTER FUNCTION restaurent_app.chef_update_order_state(uuid, text) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.chef_update_order_state(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.chef_update_order_state(uuid, text) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.chef_update_order_state(uuid, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.chef_update_order_state(uuid, text) TO restaurent_core;

CREATE OR REPLACE FUNCTION restaurent_app.delivery_update_order_state(
  p_order_id uuid, p_new_state text, p_reason text DEFAULT NULL)
RETURNS TABLE (order_id uuid, state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE
  v_row restaurent.orders%ROWTYPE;
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'delivery' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: delivery role required' USING ERRCODE = '42501';
  END IF;
  IF p_new_state NOT IN ('out_for_delivery','delivered','delivery_failed','returned') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: delivery may set out_for_delivery/delivered/delivery_failed/returned only'
      USING ERRCODE = '22023';
  END IF;
  IF p_new_state = 'delivery_failed'
     AND (p_reason IS NULL OR btrim(p_reason) = '') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: reason is mandatory for delivery_failed'
      USING ERRCODE = '22023';
  END IF;
  SELECT o.* INTO v_row FROM restaurent.orders o
   WHERE o.id = p_order_id
     AND o.tenant_id = restaurent_app.tenant_id()
     AND o.branch_id = restaurent_app.branch_id()
     AND o.assigned_delivery_membership_id = restaurent_app.actor_id()
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: order not assigned to caller' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.state = p_new_state THEN
    RETURN QUERY SELECT v_row.id, v_row.state;
    RETURN;
  END IF;
  IF NOT ((v_row.state = 'ready'           AND p_new_state = 'out_for_delivery')
       OR (v_row.state = 'out_for_delivery' AND p_new_state IN ('delivered','delivery_failed'))
       OR (v_row.state = 'delivery_failed'  AND p_new_state IN ('out_for_delivery','delivered','returned'))) THEN
    RAISE EXCEPTION 'STATE_CONFLICT: delivery cannot move % -> %', v_row.state, p_new_state
      USING ERRCODE = 'P0001';
  END IF;
  UPDATE restaurent.orders o
     SET state = p_new_state,
         state_reason = CASE WHEN p_new_state = 'delivery_failed'
                             THEN p_reason ELSE o.state_reason END,
         updated_at = now()
   WHERE o.id = v_row.id AND o.state = v_row.state;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STATE_CONFLICT: order state changed concurrently; retry'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN QUERY SELECT v_row.id, p_new_state;
END $$;
ALTER FUNCTION restaurent_app.delivery_update_order_state(uuid, text, text) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.delivery_update_order_state(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION restaurent_app.delivery_update_order_state(uuid, text, text) FROM anon;
REVOKE ALL ON FUNCTION restaurent_app.delivery_update_order_state(uuid, text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.delivery_update_order_state(uuid, text, text) TO restaurent_core;

COMMIT;
