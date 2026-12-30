-- ============================================================================
-- PlotFarms-Restaurent Phase 0 — RLS isolation tests (Blocker B3 spike)
--
-- Run ONLY against a disposable database (local Supabase / docker Postgres).
-- Seeds two tenants with fixed UUIDs, then asserts visibility as restaurent_core
-- with per-role claims, and as anon. Any failure RAISEs and psql exits
-- non-zero under ON_ERROR_STOP. Seed rows are deleted at start (re-runnable)
-- and at end. All data below is fictional; no real secrets.
--
-- Prerequisite: migration 0001_phase0_core.sql applied; run as a superuser /
-- DB owner session (seed + SET ROLE), e.g. local `supabase start` DB or a
-- throwaway docker postgres. See run_rls_tests.sh.
-- ============================================================================

\set ON_ERROR_STOP on

-- Assertion + claim helpers (session-local).
CREATE OR REPLACE FUNCTION pg_temp.assert_eq(actual bigint, expected bigint, label text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF actual IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'FAIL: % (expected %, got %)', label, expected, actual;
  END IF;
  RAISE NOTICE 'PASS: %', label;
END $$;

CREATE OR REPLACE FUNCTION pg_temp.set_claims(
  p_tenant uuid, p_branch uuid, p_actor uuid, p_user uuid,
  p_customer uuid, p_role text, p_prefix text DEFAULT NULL,
  p_invite_role text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('app.tenant_id',     coalesce(p_tenant::text,''),   true);
  PERFORM set_config('app.branch_id',     coalesce(p_branch::text,''),   true);
  PERFORM set_config('app.actor_id',      coalesce(p_actor::text,''),    true);
  PERFORM set_config('app.actor_user_id', coalesce(p_user::text,''),     true);
  PERFORM set_config('app.customer_id',   coalesce(p_customer::text,''), true);
  PERFORM set_config('app.role',          coalesce(p_role,''),           true);
  PERFORM set_config('app.lookup_prefix', coalesce(p_prefix,''),         true);
  PERFORM set_config('app.invite_role',   coalesce(p_invite_role,''),    true);
END $$;

-- ----------------------------------------------------------------------------
-- Seed (as session owner/superuser: bypasses RLS by design; test queries
-- below run as restaurent_core/anon under claims).
-- Tenant A: branches A1,A2. Tenant B: branch B1.
-- ----------------------------------------------------------------------------
DELETE FROM restaurent.tenant WHERE id IN
  ('aaaaaaaa-0000-0000-0000-000000000001','bbbbbbbb-0000-0000-0000-000000000002');

INSERT INTO restaurent.tenant (id, slug, display_name, status) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000001','tenant-a-test','Tenant A Test','active'),
  ('bbbbbbbb-0000-0000-0000-000000000002','tenant-b-test','Tenant B Test','active');

INSERT INTO restaurent.branch (id, tenant_id, name) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000011','aaaaaaaa-0000-0000-0000-000000000001','A Main'),
  ('aaaaaaaa-0000-0000-0000-000000000012','aaaaaaaa-0000-0000-0000-000000000001','A Second'),
  ('bbbbbbbb-0000-0000-0000-000000000011','bbbbbbbb-0000-0000-0000-000000000002','B Main');

INSERT INTO restaurent.tenant_config (tenant_id, public_config, staff_config, owner_config) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000001','{"name":"A"}','{"accept_mins":5}','{"gstin":"TEST-A"}'),
  ('bbbbbbbb-0000-0000-0000-000000000002','{"name":"B"}','{"accept_mins":5}','{"gstin":"TEST-B"}');

-- memberships: id ...1xx, user_id ...2xx (fictional)
INSERT INTO restaurent.membership (id, tenant_id, branch_id, user_id, phone_e164, role) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000101','aaaaaaaa-0000-0000-0000-000000000001',NULL,
   'aaaaaaaa-0000-0000-0000-000000000201','+919000000101','owner'),
  ('aaaaaaaa-0000-0000-0000-000000000102','aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
   'aaaaaaaa-0000-0000-0000-000000000202','+919000000102','manager'),
  ('aaaaaaaa-0000-0000-0000-000000000103','aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
   'aaaaaaaa-0000-0000-0000-000000000203','+919000000103','cashier'),
  ('aaaaaaaa-0000-0000-0000-000000000104','aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
   'aaaaaaaa-0000-0000-0000-000000000204','+919000000104','chef'),
  ('aaaaaaaa-0000-0000-0000-000000000105','aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
   'aaaaaaaa-0000-0000-0000-000000000205','+919000000105','delivery'),
  ('aaaaaaaa-0000-0000-0000-000000000106','aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
   'aaaaaaaa-0000-0000-0000-000000000206','+919000000106','delivery'),
  ('bbbbbbbb-0000-0000-0000-000000000101','bbbbbbbb-0000-0000-0000-000000000002',NULL,
   'bbbbbbbb-0000-0000-0000-000000000201','+919000000201','owner');

INSERT INTO restaurent.customer (id, tenant_id, phone_e164, display_name) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000301','aaaaaaaa-0000-0000-0000-000000000001','+919000000301','Cust A1'),
  ('aaaaaaaa-0000-0000-0000-000000000302','aaaaaaaa-0000-0000-0000-000000000001','+919000000302','Cust A2'),
  ('bbbbbbbb-0000-0000-0000-000000000301','bbbbbbbb-0000-0000-0000-000000000002','+919000000401','Cust B1');

INSERT INTO restaurent.menu_item (id, tenant_id, name, price_paise) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000401','aaaaaaaa-0000-0000-0000-000000000001','Dosa A',12000),
  ('bbbbbbbb-0000-0000-0000-000000000401','bbbbbbbb-0000-0000-0000-000000000002','Dosa B',13000);

INSERT INTO restaurent.item_cost (id, tenant_id, menu_item_id, bought_price_paise, supplier_name, supplier_rate_paise) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000501','aaaaaaaa-0000-0000-0000-000000000001',
   'aaaaaaaa-0000-0000-0000-000000000401',5000,'Supplier A',4800),
  ('bbbbbbbb-0000-0000-0000-000000000501','bbbbbbbb-0000-0000-0000-000000000002',
   'bbbbbbbb-0000-0000-0000-000000000401',6000,'Supplier B',5800);

-- orders: A1 ready/assigned-delivery1, A2 accepted branch2, A3 delivered
-- (completed, assigned delivery1), A4 ready assigned delivery2, B1 placed.
INSERT INTO restaurent.orders (id, tenant_id, branch_id, customer_id, order_type, state,
                           delivery_address, customer_phone_snapshot,
                           collect_amount_paise, total_paise, assigned_delivery_membership_id) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000601','aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
   'aaaaaaaa-0000-0000-0000-000000000301','delivery','ready','1 Test Street','+919000000301',24000,24000,
   'aaaaaaaa-0000-0000-0000-000000000105'),
  ('aaaaaaaa-0000-0000-0000-000000000602','aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000012',
   'aaaaaaaa-0000-0000-0000-000000000302','takeaway','accepted',NULL,'+919000000302',0,12000,NULL),
  ('aaaaaaaa-0000-0000-0000-000000000603','aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
   'aaaaaaaa-0000-0000-0000-000000000301','delivery','delivered','1 Test Street','+919000000301',0,12000,
   'aaaaaaaa-0000-0000-0000-000000000105'),
  ('aaaaaaaa-0000-0000-0000-000000000604','aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
   'aaaaaaaa-0000-0000-0000-000000000301','delivery','ready','2 Test Street','+919000000301',12000,12000,
   'aaaaaaaa-0000-0000-0000-000000000106'),
  ('bbbbbbbb-0000-0000-0000-000000000601','bbbbbbbb-0000-0000-0000-000000000002','bbbbbbbb-0000-0000-0000-000000000011',
   'bbbbbbbb-0000-0000-0000-000000000301','delivery','placed','9 Other Street','+919000000401',13000,13000,NULL);

INSERT INTO restaurent.order_item (tenant_id, branch_id, order_id, customer_id, menu_item_id,
                               item_name_snapshot, qty, unit_price_paise) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011','aaaaaaaa-0000-0000-0000-000000000601',
   'aaaaaaaa-0000-0000-0000-000000000301','aaaaaaaa-0000-0000-0000-000000000401','Dosa A',2,12000),
  ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000012','aaaaaaaa-0000-0000-0000-000000000602',
   'aaaaaaaa-0000-0000-0000-000000000302','aaaaaaaa-0000-0000-0000-000000000401','Dosa A',1,12000),
  ('bbbbbbbb-0000-0000-0000-000000000002','bbbbbbbb-0000-0000-0000-000000000011','bbbbbbbb-0000-0000-0000-000000000601',
   'bbbbbbbb-0000-0000-0000-000000000301','bbbbbbbb-0000-0000-0000-000000000401','Dosa B',1,13000);

INSERT INTO restaurent.payment (tenant_id, branch_id, order_id, customer_id, method, state, amount_paise) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011','aaaaaaaa-0000-0000-0000-000000000601',
   'aaaaaaaa-0000-0000-0000-000000000301','cash','payment_pending',24000);

INSERT INTO restaurent.activation_code (tenant_id, branch_id, code_type, lookup_prefix, code_hmac, invite_role, invited_phone_e164, status, expires_at) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000001',NULL,'owner_activation','K7M4','test-hmac-not-a-real-secret','owner',NULL,'issued',now()+interval '7 days'),
  ('bbbbbbbb-0000-0000-0000-000000000002',NULL,'owner_activation','Q9X2','test-hmac-not-a-real-secret','owner',NULL,'issued',now()+interval '7 days'),
  ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011','staff_invite','S7K9','test-hmac-not-a-real-secret','cashier','+919000000107','issued',now()+interval '3 days');

INSERT INTO restaurent.audit_log (tenant_id, actor_id, actor_role, action) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000101','owner','test.seed');

-- ============================================================================
-- Catalog checks: forced RLS everywhere; no anon/authenticated/PUBLIC grants;
-- chef/delivery views carry no price/cost columns.
-- ============================================================================
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='restaurent' AND c.relkind='r'
     AND c.relname IN ('tenant','branch','tenant_config','membership','customer',
                       'menu_item','item_cost','orders','order_item','payment',
                       'activation_code','audit_log')
     AND NOT (c.relrowsecurity AND c.relforcerowsecurity)),
  0, 'catalog: RLS enabled+forced on all Phase 0 tables');

SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM information_schema.role_table_grants
   WHERE table_schema='restaurent' AND grantee IN ('anon','authenticated','PUBLIC')
     AND table_name IN ('tenant','branch','tenant_config','membership','customer',
                        'menu_item','item_cost','orders','order_item','payment',
                        'activation_code','audit_log','chef_kot_view',
                        'delivery_assigned_view','config_public_view',
                        'config_staff_view','config_owner_view')),
  0, 'catalog: no table grants to anon/authenticated/PUBLIC');

SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM information_schema.columns
   WHERE table_schema='restaurent' AND table_name='chef_kot_view'
     AND (column_name ILIKE '%price%' OR column_name ILIKE '%cost%'
          OR column_name ILIKE '%total%' OR column_name ILIKE '%collect%'
          OR column_name ILIKE '%phone%' OR column_name ILIKE '%address%')),
  0, 'chef_kot_view: no price/cost/total/collect/phone/address columns');

SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM information_schema.columns
   WHERE table_schema='restaurent' AND table_name='delivery_assigned_view'
     AND (column_name ILIKE '%cost%' OR column_name = 'total_paise')),
  0, 'delivery_assigned_view: no cost/total columns (collect only)');

-- Definer functions exist, are owned by NOLOGIN restaurent_definer, and restaurent_core
-- is not a member of restaurent_definer (functions are the only path).
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM pg_proc pr
   JOIN pg_namespace n ON n.oid = pr.pronamespace
   JOIN pg_roles r ON r.oid = pr.proowner
   WHERE n.nspname = 'restaurent_app' AND r.rolname = 'restaurent_definer'
     AND pr.proname IN ('chef_update_order_state','delivery_update_order_state',
                        'chef_set_item_availability','reserve_activation_code',
                        'redeem_activation_code','resolve_tenant_slug')),
  6, 'catalog: transition/resolver functions owned by restaurent_definer');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM pg_roles WHERE rolname='restaurent_definer' AND rolcanlogin),
  0, 'catalog: restaurent_definer is NOLOGIN');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM pg_auth_members am
   JOIN pg_roles r1 ON r1.oid = am.roleid
   JOIN pg_roles r2 ON r2.oid = am.member
   WHERE r1.rolname = 'restaurent_definer' AND r2.rolname = 'restaurent_core'),
  0, 'catalog: restaurent_core is not a member of restaurent_definer');

-- Composite FKs: cross-tenant branch/order references are impossible even
-- for a session that bypasses RLS (seed/owner session here).
DO $$
BEGIN
  BEGIN
    INSERT INTO restaurent.orders (tenant_id, branch_id, order_type, state)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001',
            'bbbbbbbb-0000-0000-0000-000000000011','takeaway','placed');
    RAISE EXCEPTION 'FAIL: order with other-tenant branch inserted';
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE NOTICE 'PASS: composite FK rejects other-tenant branch on order';
  END;
  BEGIN
    INSERT INTO restaurent.order_item (tenant_id, branch_id, order_id,
                                   item_name_snapshot, qty, unit_price_paise)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001',
            'aaaaaaaa-0000-0000-0000-000000000011',
            'bbbbbbbb-0000-0000-0000-000000000601','Dosa B',1,13000);
    RAISE EXCEPTION 'FAIL: order_item pointing at other-tenant order inserted';
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE NOTICE 'PASS: composite FK rejects other-tenant order on order_item';
  END;
  BEGIN
    INSERT INTO restaurent.activation_code (tenant_id, code_type, lookup_prefix,
                                        code_hmac, invite_role, status)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001','staff_invite','M8N3',
            'test-hmac','owner','issued');
    RAISE EXCEPTION 'FAIL: staff_invite with invite_role=owner inserted';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'PASS: staff_invite cannot carry invite_role=owner';
  END;
  BEGIN
    INSERT INTO restaurent.activation_code (tenant_id, code_type, lookup_prefix,
                                        code_hmac, invite_role, status)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001','staff_invite','O1I2',
            'test-hmac','cashier','issued');
    RAISE EXCEPTION 'FAIL: lookalike-alphabet prefix inserted';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'PASS: lookup_prefix rejects lookalike alphabet (0/O/1/I/L/U)';
  END;
END $$;

-- Enum alignment: full order states + android_app channel + payment_state
-- accepted; old payment vocabulary rejected.
BEGIN;
INSERT INTO restaurent.orders (tenant_id, branch_id, order_type, state, payment_state, channel)
VALUES ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
        'delivery','delivery_failed','partially_paid','android_app'),
       ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
        'takeaway','no_show','void','counter'),
       ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
        'delivery','returned','refund_pending','web'),
       ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
        'takeaway','void','refunded','phone');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent.orders
   WHERE tenant_id='aaaaaaaa-0000-0000-0000-000000000001'
     AND state IN ('delivery_failed','no_show','returned','void')),
  4, 'enums: delivery_failed/no_show/returned/void + android_app + payment_state accepted');
DO $$
BEGIN
  BEGIN
    INSERT INTO restaurent.payment (tenant_id, branch_id, order_id, method, state, amount_paise)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
            'aaaaaaaa-0000-0000-0000-000000000601','cash','pending',100);
    RAISE EXCEPTION 'FAIL: old payment state pending inserted';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'PASS: old payment vocabulary (pending/collected/failed) rejected';
  END;
END $$;
ROLLBACK;

-- ============================================================================
-- OWNER (tenant A): sees own tenant, all branches, cost; never tenant B.
-- ============================================================================
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',NULL,
  'aaaaaaaa-0000-0000-0000-000000000101','aaaaaaaa-0000-0000-0000-000000000201',NULL,'owner');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders),4,'owner A: own orders all branches');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders WHERE tenant_id='bbbbbbbb-0000-0000-0000-000000000002'),0,'owner A: zero tenant B orders');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.item_cost),1,'owner A: can read own item_cost');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.item_cost WHERE tenant_id='bbbbbbbb-0000-0000-0000-000000000002'),0,'owner A: zero tenant B item_cost');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.customer),2,'owner A: own customers');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.config_owner_view),1,'owner A: owner config view');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.audit_log),1,'owner A: can read audit');
ROLLBACK;

-- ============================================================================
-- MANAGER / CASHIER (tenant A, branch A1): branch orders, B1b customers,
-- NO cost, NO owner config, NO cross-tenant, NO other-branch orders.
-- ============================================================================
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
  'aaaaaaaa-0000-0000-0000-000000000102','aaaaaaaa-0000-0000-0000-000000000202',NULL,'manager');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders),3,'manager A1: branch orders only');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders WHERE branch_id='aaaaaaaa-0000-0000-0000-000000000012'),0,'manager A1: zero other-branch orders');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders WHERE tenant_id='bbbbbbbb-0000-0000-0000-000000000002'),0,'manager A: zero tenant B orders');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.item_cost),0,'manager: cannot read item_cost');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.config_owner_view),0,'manager: no owner config');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.config_staff_view),1,'manager: staff config ok');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.customer),1,'manager A1: B1b customer (branch order) only');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.audit_log),0,'manager: no audit read');
DO $$
BEGIN
  BEGIN
    INSERT INTO restaurent.item_cost (tenant_id, stock_label, bought_price_paise)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001','x',100);
    RAISE EXCEPTION 'FAIL: manager inserted item_cost';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: manager item_cost insert denied by RLS';
  END;
END $$;
ROLLBACK;

BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
  'aaaaaaaa-0000-0000-0000-000000000103','aaaaaaaa-0000-0000-0000-000000000203',NULL,'cashier');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders),3,'cashier A1: branch orders only');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.item_cost),0,'cashier: cannot read item_cost');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.config_owner_view),0,'cashier: no owner config');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.menu_item),1,'cashier: own menu with selling price');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.menu_item WHERE tenant_id='bbbbbbbb-0000-0000-0000-000000000002'),0,'cashier: zero tenant B menu');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.customer WHERE tenant_id='bbbbbbbb-0000-0000-0000-000000000002'),0,'cashier: zero tenant B customers');
-- audit: insert in-tenant ok, read denied, update denied (no grant)
INSERT INTO restaurent.audit_log (tenant_id, actor_id, actor_role, action)
VALUES ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000103','cashier','test.cashier');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.audit_log),0,'cashier: audit insert ok but read zero');
DO $$
BEGIN
  BEGIN
    UPDATE restaurent.audit_log SET action='tampered';
    RAISE EXCEPTION 'FAIL: cashier updated audit_log';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: audit_log update denied (append-only)';
  END;
  BEGIN
    INSERT INTO restaurent.audit_log (tenant_id, actor_id, actor_role, action)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001',
            'aaaaaaaa-0000-0000-0000-000000000102','manager','test.impersonate');
    RAISE EXCEPTION 'FAIL: cashier wrote audit row as manager';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: audit insert actor must match claims';
  END;
END $$;
-- B1b on UPDATE: branch customer updatable, other-branch customer 0 rows.
DO $$
DECLARE n integer;
BEGIN
  UPDATE restaurent.customer SET display_name='Cust A2 renamed'
   WHERE id='aaaaaaaa-0000-0000-0000-000000000302';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: cashier A1 updated other-branch customer'; END IF;
  RAISE NOTICE 'PASS: cashier cannot update customer without branch order (B1b)';
  UPDATE restaurent.customer SET display_name='Cust A1 renamed'
   WHERE id='aaaaaaaa-0000-0000-0000-000000000301';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: cashier A1 could not update branch customer'; END IF;
  RAISE NOTICE 'PASS: cashier can update branch customer (B1b positive)';
END $$;
ROLLBACK;

-- Customer insert needs branch context for manager/cashier.
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',NULL,
  'aaaaaaaa-0000-0000-0000-000000000102','aaaaaaaa-0000-0000-0000-000000000202',NULL,'manager');
DO $$
BEGIN
  BEGIN
    INSERT INTO restaurent.customer (tenant_id, phone_e164, display_name)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001','+919000000399','No Branch Cust');
    RAISE EXCEPTION 'FAIL: manager without branch claim inserted customer';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: manager customer insert requires branch claim';
  END;
END $$;
ROLLBACK;

-- Staff with NO branch claim must see nothing branch-scoped (fail closed).
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',NULL,
  'aaaaaaaa-0000-0000-0000-000000000102','aaaaaaaa-0000-0000-0000-000000000202',NULL,'manager');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders),0,'manager no branch claim: zero orders (fail closed)');
ROLLBACK;

-- ============================================================================
-- CHEF: KOT view only (branch, active states), no base orders/menu/cost.
-- ============================================================================
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
  'aaaaaaaa-0000-0000-0000-000000000104','aaaaaaaa-0000-0000-0000-000000000204',NULL,'chef');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.chef_kot_view),1,'chef A1: KOT rows for branch ready order');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.chef_kot_view WHERE tenant_id='bbbbbbbb-0000-0000-0000-000000000002'),0,'chef: zero tenant B KOT');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders),0,'chef: zero base orders (no prices)');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.order_item),0,'chef: zero base order_items');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.menu_item),0,'chef: zero priced menu');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.item_cost),0,'chef: zero item_cost');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.customer),0,'chef: zero customers');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.payment),0,'chef: zero payments');
-- Direct UPDATE has no policy (and no SELECT visibility): 0 rows.
DO $$
DECLARE n integer;
BEGIN
  UPDATE restaurent.orders SET state='preparing'
   WHERE id='aaaaaaaa-0000-0000-0000-000000000601';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: chef direct-updated orders'; END IF;
  RAISE NOTICE 'PASS: chef direct orders UPDATE matches 0 rows (definer fn only)';
  UPDATE restaurent.menu_item SET is_available=false
   WHERE id='aaaaaaaa-0000-0000-0000-000000000401';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: chef direct-updated menu_item'; END IF;
  RAISE NOTICE 'PASS: chef direct menu_item UPDATE matches 0 rows (definer fn only)';
END $$;
-- Illegal transition from ready, and other-branch order: denied.
DO $$
BEGIN
  BEGIN
    PERFORM * FROM restaurent_app.chef_update_order_state(
      'aaaaaaaa-0000-0000-0000-000000000601','preparing');
    RAISE EXCEPTION 'FAIL: chef moved ready -> preparing';
  EXCEPTION WHEN raise_exception THEN
    RAISE NOTICE 'PASS: chef illegal transition STATE_CONFLICT';
  END;
  BEGIN
    PERFORM * FROM restaurent_app.chef_update_order_state(
      'aaaaaaaa-0000-0000-0000-000000000602','preparing');  -- branch A2, claim A1
    RAISE EXCEPTION 'FAIL: chef updated other-branch order';
  EXCEPTION WHEN no_data_found THEN
    RAISE NOTICE 'PASS: chef other-branch order NOT_FOUND';
  END;
  BEGIN
    PERFORM * FROM restaurent_app.chef_set_item_availability(
      'bbbbbbbb-0000-0000-0000-000000000401', false);  -- tenant B item
    RAISE EXCEPTION 'FAIL: chef toggled other-tenant item';
  EXCEPTION WHEN no_data_found THEN
    RAISE NOTICE 'PASS: chef cross-tenant availability NOT_FOUND';
  END;
END $$;
-- Positive: sold-out toggle via definer function.
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.chef_set_item_availability(
     'aaaaaaaa-0000-0000-0000-000000000401', false)
   WHERE is_available = false),
  1, 'chef: availability toggle via definer function succeeds');
ROLLBACK;

-- Chef positive KOT transition on branch A2 order (accepted -> preparing
-- -> ready, idempotent repeat).
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000012',
  'aaaaaaaa-0000-0000-0000-000000000104','aaaaaaaa-0000-0000-0000-000000000204',NULL,'chef');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.chef_update_order_state(
     'aaaaaaaa-0000-0000-0000-000000000602','preparing') WHERE state='preparing'),
  1, 'chef: accepted -> preparing via definer function succeeds');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.chef_update_order_state(
     'aaaaaaaa-0000-0000-0000-000000000602','preparing') WHERE state='preparing'),
  1, 'chef: idempotent repeat returns current state');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.chef_update_order_state(
     'aaaaaaaa-0000-0000-0000-000000000602','ready') WHERE state='ready'),
  1, 'chef: preparing -> ready via definer function succeeds');
ROLLBACK;

-- ============================================================================
-- DELIVERY: assigned + active only; completed/unassigned/other-tenant zero.
-- ============================================================================
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
  'aaaaaaaa-0000-0000-0000-000000000105','aaaaaaaa-0000-0000-0000-000000000205',NULL,'delivery');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.delivery_assigned_view),1,'delivery1: only own assigned active order');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.delivery_assigned_view WHERE order_id='aaaaaaaa-0000-0000-0000-000000000603'),0,'delivery1: completed order access ended');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.delivery_assigned_view WHERE order_id='aaaaaaaa-0000-0000-0000-000000000604'),0,'delivery1: not other rider order');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders),0,'delivery: zero base orders');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.item_cost),0,'delivery: zero item_cost');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.customer),0,'delivery: zero customers');
DO $$
DECLARE n integer;
BEGIN
  UPDATE restaurent.orders SET state='out_for_delivery'
   WHERE id='aaaaaaaa-0000-0000-0000-000000000604';  -- assigned to delivery2
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: delivery1 updated unassigned order'; END IF;
  RAISE NOTICE 'PASS: delivery cannot update unassigned order';
  UPDATE restaurent.orders SET state='out_for_delivery'
   WHERE id='bbbbbbbb-0000-0000-0000-000000000601';  -- other tenant
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: delivery updated cross-tenant order'; END IF;
  RAISE NOTICE 'PASS: delivery cannot update cross-tenant order';
  UPDATE restaurent.orders SET state='out_for_delivery'
   WHERE id='aaaaaaaa-0000-0000-0000-000000000601';  -- own assigned order
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: delivery direct-updated assigned order'; END IF;
  RAISE NOTICE 'PASS: delivery direct orders UPDATE matches 0 rows (definer fn only)';
END $$;
-- Function negatives: unassigned + missing reason.
DO $$
BEGIN
  BEGIN
    PERFORM * FROM restaurent_app.delivery_update_order_state(
      'aaaaaaaa-0000-0000-0000-000000000604','out_for_delivery');
    RAISE EXCEPTION 'FAIL: delivery1 moved unassigned order via function';
  EXCEPTION WHEN no_data_found THEN
    RAISE NOTICE 'PASS: delivery function unassigned NOT_FOUND';
  END;
  BEGIN
    PERFORM * FROM restaurent_app.delivery_update_order_state(
      'aaaaaaaa-0000-0000-0000-000000000601','delivery_failed');
    RAISE EXCEPTION 'FAIL: delivery_failed without reason accepted';
  EXCEPTION WHEN invalid_parameter_value THEN
    RAISE NOTICE 'PASS: delivery_failed requires reason';
  END;
END $$;
-- Function positives: ready -> out -> failed (access kept) -> retry ->
-- delivered (access ends).
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.delivery_update_order_state(
     'aaaaaaaa-0000-0000-0000-000000000601','out_for_delivery')
   WHERE state='out_for_delivery'),
  1, 'delivery: ready -> out_for_delivery via definer function succeeds');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.delivery_update_order_state(
     'aaaaaaaa-0000-0000-0000-000000000601','delivery_failed','customer not reachable')
   WHERE state='delivery_failed'),
  1, 'delivery: out_for_delivery -> delivery_failed with reason succeeds');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.delivery_assigned_view),1,
  'delivery: delivery_failed keeps assigned access for retry/return');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.delivery_update_order_state(
     'aaaaaaaa-0000-0000-0000-000000000601','out_for_delivery')
   WHERE state='out_for_delivery'),
  1, 'delivery: delivery_failed -> out_for_delivery retry succeeds');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.delivery_update_order_state(
     'aaaaaaaa-0000-0000-0000-000000000601','delivered') WHERE state='delivered'),
  1, 'delivery: out_for_delivery -> delivered succeeds');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.delivery_assigned_view),0,
  'delivery: delivered ends assigned access');
ROLLBACK;

-- ============================================================================
-- CUSTOMER: own orders only; menu browse; no cost/staff config.
-- ============================================================================
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',NULL,NULL,NULL,
  'aaaaaaaa-0000-0000-0000-000000000301','customer');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders),3,'customer A1: own orders only');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders WHERE customer_id='aaaaaaaa-0000-0000-0000-000000000302'),0,'customer: zero other customer orders');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders WHERE tenant_id='bbbbbbbb-0000-0000-0000-000000000002'),0,'customer: zero tenant B orders');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.customer),1,'customer: own record only');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.item_cost),0,'customer: zero item_cost');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.config_staff_view),0,'customer: no staff config');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.config_public_view),1,'customer: public config ok');
ROLLBACK;

-- ============================================================================
-- GUEST: browse menu + public config for resolved tenant; nothing else.
-- ============================================================================
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',NULL,NULL,NULL,NULL,'guest');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.menu_item),1,'guest A: browse own menu');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.menu_item WHERE tenant_id='bbbbbbbb-0000-0000-0000-000000000002'),0,'guest: zero tenant B menu');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.config_public_view),1,'guest: public config ok');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.config_staff_view),0,'guest: no staff config');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.config_owner_view),0,'guest: no owner config');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders),0,'guest: zero orders');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.item_cost),0,'guest: zero item_cost');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.customer),0,'guest: zero customers');
ROLLBACK;

-- No claims at all: fail closed.
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims(NULL,NULL,NULL,NULL,NULL,NULL);
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders),0,'no claims: zero orders');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.menu_item),0,'no claims: zero menu');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.item_cost),0,'no claims: zero item_cost');
ROLLBACK;

-- ============================================================================
-- PREAUTH code lookup: exactly prefix-matched row; wrong prefix zero.
-- ============================================================================
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims(NULL,NULL,NULL,NULL,NULL,'preauth','K7M4');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.activation_code),1,'preauth: prefix match sees one code row');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.activation_code WHERE lookup_prefix='Q9X2'),0,'preauth: cannot see other tenant code');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders),0,'preauth: zero orders');
ROLLBACK;

BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims(NULL,NULL,NULL,NULL,NULL,'preauth','ZZZZ');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.activation_code),0,'preauth wrong prefix: zero rows');
ROLLBACK;

-- Membership resolution: own rows only before tenant claim is bound.
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims(NULL,NULL,NULL,'aaaaaaaa-0000-0000-0000-000000000203',NULL,'auth_resolve');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.membership),1,'auth_resolve: own membership only');
ROLLBACK;

-- ============================================================================
-- PREAUTH reserve/redeem via definer functions; no direct UPDATE.
-- ============================================================================
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims(NULL,NULL,NULL,NULL,NULL,'preauth','S7K9');
DO $$
DECLARE n integer;
BEGIN
  UPDATE restaurent.activation_code SET status='redeemed'
   WHERE lookup_prefix='S7K9';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: preauth direct-updated activation_code'; END IF;
  RAISE NOTICE 'PASS: preauth direct activation_code UPDATE matches 0 rows';
  UPDATE restaurent.activation_code SET invite_role='owner'
   WHERE lookup_prefix='S7K9';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: preauth rewrote invite_role'; END IF;
  RAISE NOTICE 'PASS: preauth cannot rewrite invite_role';
  BEGIN
    PERFORM * FROM restaurent_app.reserve_activation_code('S7K9','wrong-hmac','dev-1');
    RAISE EXCEPTION 'FAIL: reserve with wrong HMAC accepted';
  EXCEPTION WHEN raise_exception THEN
    RAISE NOTICE 'PASS: reserve wrong HMAC ACTIVATION_CODE_INVALID';
  END;
END $$;
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.reserve_activation_code(
     'S7K9','test-hmac-not-a-real-secret','dev-1')
   WHERE invite_role='cashier' AND status='reserved'),
  1, 'preauth: reserve staff invite via definer function succeeds');
DO $$
BEGIN
  BEGIN
    PERFORM * FROM restaurent_app.redeem_activation_code(
      'S7K9','test-hmac-not-a-real-secret','dev-2');
    RAISE EXCEPTION 'FAIL: redeem from other device accepted';
  EXCEPTION WHEN raise_exception THEN
    RAISE NOTICE 'PASS: redeem bound to reserving device';
  END;
END $$;
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.redeem_activation_code(
     'S7K9','test-hmac-not-a-real-secret','dev-1')
   WHERE status='redeemed'),
  1, 'preauth: redeem via definer function succeeds once');
DO $$
BEGIN
  BEGIN
    PERFORM * FROM restaurent_app.redeem_activation_code(
      'S7K9','test-hmac-not-a-real-secret','dev-1');
    RAISE EXCEPTION 'FAIL: second redeem accepted';
  EXCEPTION WHEN raise_exception THEN
    RAISE NOTICE 'PASS: second redeem ACTIVATION_CODE_USED';
  END;
END $$;
ROLLBACK;

-- ============================================================================
-- MEMBERSHIP activation binding: role must equal restaurent_app.invite_role claim.
-- ============================================================================
-- Staff invite (cashier, branch A1): cashier insert succeeds.
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
  NULL,'aaaaaaaa-0000-0000-0000-000000000207',NULL,'activation',NULL,'cashier');
INSERT INTO restaurent.membership (tenant_id, branch_id, user_id, phone_e164, role)
VALUES ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
        'aaaaaaaa-0000-0000-0000-000000000207','+919000000107','cashier');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.membership),1,
  'activation: staff invite creates matching cashier membership');
ROLLBACK;

-- Staff invite cannot mint owner.
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
  NULL,'aaaaaaaa-0000-0000-0000-000000000207',NULL,'activation',NULL,'cashier');
DO $$
BEGIN
  BEGIN
    INSERT INTO restaurent.membership (tenant_id, branch_id, user_id, phone_e164, role)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001',NULL,
            'aaaaaaaa-0000-0000-0000-000000000207','+919000000107','owner');
    RAISE EXCEPTION 'FAIL: staff invite minted owner membership';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: staff invite cannot insert owner membership';
  END;
  BEGIN
    INSERT INTO restaurent.membership (tenant_id, branch_id, user_id, phone_e164, role)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000012',
            'aaaaaaaa-0000-0000-0000-000000000207','+919000000107','cashier');
    RAISE EXCEPTION 'FAIL: staff invite inserted into other branch';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: staff invite branch bound to invite branch claim';
  END;
END $$;
ROLLBACK;

-- Owner activation code (invite_role=owner): owner insert succeeds.
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',NULL,
  NULL,'aaaaaaaa-0000-0000-0000-000000000208',NULL,'activation',NULL,'owner');
INSERT INTO restaurent.membership (tenant_id, branch_id, user_id, phone_e164, role)
VALUES ('aaaaaaaa-0000-0000-0000-000000000001',NULL,
        'aaaaaaaa-0000-0000-0000-000000000208','+919000000108','owner');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.membership),1,
  'activation: owner code creates owner membership');
ROLLBACK;

-- ============================================================================
-- PA CONNECTOR role 'pa' (migration 0004): selling-price menu + own
-- channel='pa' orders in tenant+branch only; item_cost/customer invisible.
-- ============================================================================
UPDATE restaurent.tenant_config
   SET public_config = '{"name":"A","modules":{"pa_connector":{"enabled":true,"capabilities":{"cancel":true}}}}'::jsonb,
       owner_config = '{"gstin":"TEST-A","pa_connector":{"app_id":"rls-pa-app","secret_env":"PA_RLS_SECRET"}}'::jsonb
 WHERE tenant_id = 'aaaaaaaa-0000-0000-0000-000000000001';
INSERT INTO restaurent.orders (id, tenant_id, branch_id, order_type, state, channel)
VALUES ('aaaaaaaa-0000-0000-0000-000000000701','aaaaaaaa-0000-0000-0000-000000000001',
        'aaaaaaaa-0000-0000-0000-000000000011','takeaway','placed','pa'),
       ('aaaaaaaa-0000-0000-0000-000000000702','aaaaaaaa-0000-0000-0000-000000000001',
        'aaaaaaaa-0000-0000-0000-000000000011','takeaway','placed','web');

BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',
  'aaaaaaaa-0000-0000-0000-000000000011',
  'aaaaaaaa-0000-0000-0000-000000000109',NULL,NULL,'pa');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.menu_item),1,
  'pa: own-tenant menu visible (selling price)');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.item_cost),0,
  'pa: item_cost invisible (Rule 7)');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.customer),0,
  'pa: customer table invisible (no history probing)');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders),1,
  'pa: only channel=pa orders visible, web order hidden');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.config_public_view),1,
  'pa: public config visible');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.config_owner_view),0,
  'pa: owner config invisible');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.pa_resolve_app('rls-pa-app')),1,
  'pa_resolve_app: exact app_id resolves');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent_app.pa_resolve_app('no-such-app')),0,
  'pa_resolve_app: unknown app_id resolves to nothing');
SELECT pg_temp.assert_eq(
  (SELECT (restaurent_app.pa_upsert_customer('+919000000777','PA Cust') IS NOT NULL)::int),1,
  'pa_upsert_customer: returns id only');
DO $$
BEGIN
  BEGIN
    INSERT INTO restaurent.orders (tenant_id, branch_id, order_type, state, channel)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001',
            'aaaaaaaa-0000-0000-0000-000000000011','takeaway','placed','web');
    RAISE EXCEPTION 'FAIL: pa inserted a web-channel order';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: pa cannot insert non-pa channel orders';
  END;
  BEGIN
    INSERT INTO restaurent.orders (tenant_id, branch_id, order_type, state, channel)
    VALUES ('bbbbbbbb-0000-0000-0000-000000000002',
            'bbbbbbbb-0000-0000-0000-000000000011','takeaway','placed','pa');
    RAISE EXCEPTION 'FAIL: pa inserted into other tenant';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: pa cannot insert into other tenant';
  END;
END $$;
ROLLBACK;

-- pa_upsert_customer refuses non-pa roles.
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',
  'aaaaaaaa-0000-0000-0000-000000000011',
  'aaaaaaaa-0000-0000-0000-000000000103',NULL,NULL,'cashier');
DO $$
BEGIN
  BEGIN
    PERFORM restaurent_app.pa_upsert_customer('+919000000778','Nope');
    RAISE EXCEPTION 'FAIL: cashier used pa_upsert_customer';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: pa_upsert_customer is pa-role only';
  END;
END $$;
ROLLBACK;

-- ============================================================================
-- MANUAL ORDERS (migration 0005): staff_upsert_customer is front-staff only.
-- ============================================================================
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',
  'aaaaaaaa-0000-0000-0000-000000000011',
  'aaaaaaaa-0000-0000-0000-000000000103',NULL,NULL,'cashier');
SELECT pg_temp.assert_eq(
  (SELECT (restaurent_app.staff_upsert_customer('+919000000779','Manual Cust') IS NOT NULL)::int),1,
  'staff_upsert_customer: cashier returns id only');
ROLLBACK;

BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',
  'aaaaaaaa-0000-0000-0000-000000000011',
  'aaaaaaaa-0000-0000-0000-000000000104',NULL,NULL,'chef');
DO $$
BEGIN
  BEGIN
    PERFORM restaurent_app.staff_upsert_customer('+919000000780','Nope');
    RAISE EXCEPTION 'FAIL: chef used staff_upsert_customer';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: staff_upsert_customer refuses chef/delivery';
  END;
END $$;
ROLLBACK;

-- ============================================================================
-- ANON: permission denied on tables and views (leaked publishable key test).
-- ============================================================================
BEGIN;
SET LOCAL ROLE anon;
DO $$
BEGIN
  BEGIN
    PERFORM * FROM restaurent.menu_item;
    RAISE EXCEPTION 'FAIL: anon could select menu_item';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: anon denied on menu_item';
  END;
  BEGIN
    PERFORM * FROM restaurent.config_public_view;
    RAISE EXCEPTION 'FAIL: anon could select config_public_view';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: anon denied on config_public_view';
  END;
  BEGIN
    PERFORM * FROM restaurent.item_cost;
    RAISE EXCEPTION 'FAIL: anon could select item_cost';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: anon denied on item_cost';
  END;
  BEGIN
    PERFORM * FROM restaurent_app.delivery_update_order_state(
      'aaaaaaaa-0000-0000-0000-000000000601','delivered');
    RAISE EXCEPTION 'FAIL: anon could execute delivery transition function';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS: anon denied on definer transition functions';
  END;
END $$;
ROLLBACK;

-- ============================================================================
-- REVIEWER FIXES 2 (migration 0006): PA app_id uniqueness, configured
-- branch hard-fail (no silent fallback), manual-order provenance columns.
-- ============================================================================
DO $$
BEGIN
  BEGIN
    UPDATE restaurent.tenant_config
       SET owner_config = '{"pa_connector":{"app_id":"rls-pa-app","secret_env":"PA_RLS_SECRET"}}'::jsonb
     WHERE tenant_id = 'bbbbbbbb-0000-0000-0000-000000000002';
    RAISE EXCEPTION 'FAIL: duplicate PA app_id across tenants accepted';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'PASS: PA app_id unique across tenants';
  END;
END $$;

-- Configured-but-invalid branch_id resolves to NULL branch (Core then
-- fails PA_INVALID_CONFIG after HMAC), never the first active branch.
UPDATE restaurent.tenant_config
   SET owner_config = '{"pa_connector":{"app_id":"rls-pa-app","secret_env":"PA_RLS_SECRET","branch_id":"aaaaaaaa-0000-0000-0000-000000000099"}}'::jsonb
 WHERE tenant_id = 'aaaaaaaa-0000-0000-0000-000000000001';
SELECT pg_temp.assert_eq(
  (SELECT (branch_id IS NULL AND configured_branch_id IS NOT NULL)::int
     FROM restaurent_app.pa_resolve_app('rls-pa-app')),1,
  'pa_resolve_app: invalid configured branch_id = NULL branch, no fallback');
-- Valid configured branch resolves to exactly that branch.
UPDATE restaurent.tenant_config
   SET owner_config = '{"pa_connector":{"app_id":"rls-pa-app","secret_env":"PA_RLS_SECRET","branch_id":"aaaaaaaa-0000-0000-0000-000000000011"}}'::jsonb
 WHERE tenant_id = 'aaaaaaaa-0000-0000-0000-000000000001';
SELECT pg_temp.assert_eq(
  (SELECT (branch_id = 'aaaaaaaa-0000-0000-0000-000000000011')::int
     FROM restaurent_app.pa_resolve_app('rls-pa-app')),1,
  'pa_resolve_app: valid configured branch_id resolves to that branch');
-- Unset branch_id falls back to first active branch (only then).
UPDATE restaurent.tenant_config
   SET owner_config = '{"pa_connector":{"app_id":"rls-pa-app","secret_env":"PA_RLS_SECRET"}}'::jsonb
 WHERE tenant_id = 'aaaaaaaa-0000-0000-0000-000000000001';
SELECT pg_temp.assert_eq(
  (SELECT (branch_id IS NOT NULL AND configured_branch_id IS NULL)::int
     FROM restaurent_app.pa_resolve_app('rls-pa-app')),1,
  'pa_resolve_app: unset branch_id falls back to first active branch');

-- Anonymous manual walk-in takeaway row: customer_id NULL, source
-- manual_walk_in, provenance columns present; PA role cannot see it.
INSERT INTO restaurent.orders
  (id, tenant_id, branch_id, customer_id, order_type, state, channel,
   source, entry_surface, created_by, creator_role, accepted_by)
VALUES
  ('aaaaaaaa-0000-0000-0000-000000000703','aaaaaaaa-0000-0000-0000-000000000001',
   'aaaaaaaa-0000-0000-0000-000000000011',NULL,'takeaway','accepted',
   'manual_walk_in','manual_walk_in','android_app',
   'aaaaaaaa-0000-0000-0000-000000000103','cashier',
   'aaaaaaaa-0000-0000-0000-000000000103');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent.orders
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000703'
      AND customer_id IS NULL AND source = 'manual_walk_in'
      AND entry_surface = 'android_app' AND creator_role = 'cashier'
      AND created_by = accepted_by),1,
  'manual: anonymous walk-in row with provenance stored');
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',
  'aaaaaaaa-0000-0000-0000-000000000011',
  'aaaaaaaa-0000-0000-0000-000000000109',NULL,NULL,'pa');
SELECT pg_temp.assert_eq(
  (SELECT count(*) FROM restaurent.orders
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000703'),0,
  'pa: manual order invisible');
ROLLBACK;


-- 0007: tax profile is owner-only; the counter and the invoice columns are
-- out of reach for restaurent_core whatever the claims say.
INSERT INTO restaurent.branch_tax_profile
  (tenant_id, branch_id, legal_name, address, gstin, invoice_prefix)
VALUES ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000011',
        'A','A','37ABCDE1234F1Z5','AAA');
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',NULL,
  'aaaaaaaa-0000-0000-0000-000000000101',NULL,NULL,'owner');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.branch_tax_profile),1,
  'owner reads own tax profile');
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',
  'aaaaaaaa-0000-0000-0000-000000000011',
  'aaaaaaaa-0000-0000-0000-000000000103',NULL,NULL,'cashier');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.branch_tax_profile),0,
  'cashier cannot read tax profile');
SELECT pg_temp.set_claims('bbbbbbbb-0000-0000-0000-000000000002',NULL,
  'bbbbbbbb-0000-0000-0000-000000000101',NULL,NULL,'owner');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.branch_tax_profile),0,
  'other tenant owner cannot read tax profile');
SELECT pg_temp.assert_eq(
  has_table_privilege('restaurent_core','restaurent.invoice_counter','SELECT')::int,0,
  'restaurent_core has no access to the invoice counter');
ROLLBACK;

-- 0008: only the login step may ask which email a phone's account has.
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',NULL,
  'aaaaaaaa-0000-0000-0000-000000000101',NULL,NULL,'owner');
DO $$ BEGIN
  BEGIN PERFORM * FROM restaurent_app.login_account(); RAISE EXCEPTION 'owner could look up a login email';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM restaurent_app.recent_codes_to_email('a@b.c', 60); RAISE EXCEPTION 'owner could count codes';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
SELECT pg_temp.assert_eq(
  has_function_privilege('anon','restaurent_app.login_account()','EXECUTE')::int,0,
  'anon cannot look up a login email');
ROLLBACK;

-- 0010: chats. The gateway role reaches chat tables only; staff see their own
-- restaurant's customer chats, never the owner's own chat.
INSERT INTO restaurent.conversation
  (id, tenant_id, channel, endpoint, external_id, role, customer_id, membership_id) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000901','aaaaaaaa-0000-0000-0000-000000000001','whatsapp','e','c1','customer',
   'aaaaaaaa-0000-0000-0000-000000000301',NULL),
  ('aaaaaaaa-0000-0000-0000-000000000902','aaaaaaaa-0000-0000-0000-000000000001','whatsapp','e','o1','owner',
   NULL,'aaaaaaaa-0000-0000-0000-000000000101'),
  ('bbbbbbbb-0000-0000-0000-000000000901','bbbbbbbb-0000-0000-0000-000000000002','whatsapp','e','c1','customer',
   'bbbbbbbb-0000-0000-0000-000000000301',NULL);
INSERT INTO restaurent.chat_message (tenant_id, conversation_id, direction, author, body, provider_id)
  SELECT tenant_id, id, 'in', 'person', 'hello', 'p1' FROM restaurent.conversation;
INSERT INTO restaurent.agent_confirmation
  (tenant_id, conversation_id, actor_id, actor_role, tool, payload, summary, proposed_message_id, expires_at)
  SELECT tenant_id, conversation_id, 'aaaaaaaa-0000-0000-0000-000000000101', 'owner', 'x', '{}', '{}', id, now() + interval '1 hour'
    FROM restaurent.chat_message WHERE conversation_id = 'aaaaaaaa-0000-0000-0000-000000000902';
BEGIN;
SET LOCAL ROLE restaurent_core;
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',
  'aaaaaaaa-0000-0000-0000-000000000011','aaaaaaaa-0000-0000-0000-000000000103',NULL,NULL,'cashier');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.conversation),1,'cashier sees customer chats only');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.chat_message),1,'cashier reads customer messages only');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.agent_confirmation),0,'cashier sees no confirmation of the owner');
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',
  'aaaaaaaa-0000-0000-0000-000000000011','aaaaaaaa-0000-0000-0000-000000000104',NULL,NULL,'chef');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.conversation),0,'chef sees no chats');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent_app.chef_menu()
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000401'),1,'chef sees dish names of the own restaurant');
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',NULL,
  'aaaaaaaa-0000-0000-0000-000000000302',NULL,'aaaaaaaa-0000-0000-0000-000000000302','customer');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.chat_message),0,'customer cannot read another chat');
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',NULL,NULL,NULL,NULL,'channel');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.conversation),2,'gateway: one restaurant at a time');
SELECT pg_temp.assert_eq((SELECT count(*) FROM restaurent.orders)
  + (SELECT count(*) FROM restaurent.menu_item) + (SELECT count(*) FROM restaurent.customer)
  + (SELECT count(*) FROM restaurent.item_cost) + (SELECT count(*) FROM restaurent.agent_confirmation),0,
  'gateway: no orders, menu, customers, costs or confirmations');
SELECT pg_temp.assert_eq(has_table_privilege('restaurent_core','restaurent.chat_binding','SELECT')::int,0,
  'restaurent_core cannot read which chats belong to which restaurant');
SELECT pg_temp.set_claims('aaaaaaaa-0000-0000-0000-000000000001',NULL,
  'aaaaaaaa-0000-0000-0000-000000000101',NULL,NULL,'owner');
DO $$ BEGIN
  BEGIN PERFORM * FROM restaurent_app.chat_outbox_claim(ARRAY['whatsapp'], 5); RAISE EXCEPTION 'owner could take queued messages';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM * FROM restaurent_app.chef_menu(); RAISE EXCEPTION 'owner could use the chef view';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN INSERT INTO restaurent.chat_message (tenant_id, conversation_id, direction, author, body, provider_id)
    VALUES ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000901','in','person','yes','p2');
    RAISE EXCEPTION 'staff could write as the customer';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
ROLLBACK;

-- Cleanup seed (cascade).
DELETE FROM restaurent.tenant WHERE id IN
  ('aaaaaaaa-0000-0000-0000-000000000001','bbbbbbbb-0000-0000-0000-000000000002');

SELECT 'ALL RLS ISOLATION TESTS PASSED' AS result;
