-- 0009: a customer may cancel an accepted order while the cancel window is
-- open (packages/contracts/state-machines.mjs). The old policy hid accepted
-- orders from the customer's update, so the shop said "order not found".
-- Core checks the window; once the kitchen starts, the row stays closed.
BEGIN;

DROP POLICY IF EXISTS orders_update ON restaurent.orders;
CREATE POLICY orders_update ON restaurent.orders FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND ((restaurent_app.role() IN ('owner','manager','cashier') AND restaurent_app.branch_ok(branch_id))
              OR (restaurent_app.role() = 'customer' AND customer_id = restaurent_app.customer_id()
                  AND state IN ('placed','scheduled_pending_acceptance','scheduled','accepted'))
              OR (restaurent_app.role() = 'pa' AND restaurent_app.branch_ok(branch_id)
                  AND channel = 'pa')))
  WITH CHECK (tenant_id = restaurent_app.tenant_id()
         AND ((restaurent_app.role() IN ('owner','manager','cashier') AND restaurent_app.branch_ok(branch_id))
              OR (restaurent_app.role() = 'customer' AND customer_id = restaurent_app.customer_id())
              OR (restaurent_app.role() = 'pa' AND restaurent_app.branch_ok(branch_id)
                  AND channel = 'pa')));

COMMIT;
