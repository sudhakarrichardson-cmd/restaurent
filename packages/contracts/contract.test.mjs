// Contract tests: example payloads vs schemas/ (draft 2020-12) using the
// minimal built-in validator (schema-validate.mjs — see its header for
// supported keywords and limits; production must use a full validator).
// Run: node --test contract.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAgainst, loadSchema } from './schema-validate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const UUID = '3f8a2c1e-0000-4000-8000-000000000001';
const TS = '2026-12-29T07:30:00Z';

function valid(file, payload) {
  const errors = validateAgainst(file, payload);
  assert.deepEqual(errors, [], `${file} should accept example: ${errors.join('; ')}`);
}
function invalid(file, payload, why) {
  const errors = validateAgainst(file, payload);
  assert.ok(errors.length > 0, `${file} should reject (${why})`);
}

const quotedLine = {
  item_id: 'itm_biryani', name: 'Chicken Biryani', variant_name: null, qty: 2,
  unit_price_paise: 22000, gst_rate_bp: 500, hsn_sac: '9963',
  line_gross_before_discount_paise: 44000, discount_paise: 4400,
  taxable_paise: 37714, tax_paise: 1886, cgst_paise: 943, sgst_paise: 943,
  igst_paise: 0, line_total_paise: 39600,
};
const totals = {
  currency: 'INR', subtotal_before_discount_paise: 44000, discount_paise: 4400,
  merchandise_total_paise: 39600, delivery_total_paise: 3000,
  taxable_total_paise: 40571, tax_total_paise: 2029, cgst_total_paise: 1015,
  sgst_total_paise: 1014, igst_total_paise: 0, grand_total_paise: 42600,
};
const bundle = {
  tenant_display_name: 'Sri Sai Tiffins & Meals', description: 'Fictional sample',
  branding: { logo_url: null, primary_color: '#B3541E', web_slug: 'sri-sai-tiffins-fictional' },
  default_language: 'te', languages_enabled: ['te', 'en'], currency: 'INR',
  timezone: 'Asia/Kolkata', modules_enabled: ['inventory'], config_version: 3, demo_mode: false,
};
const branch = {
  branch_id: 'br_main', name: 'Main Branch', address: null, phone: null,
  sessions: [{ name: 'lunch', enabled: true, days: ['mon', 'tue'], start: '11:30', end: '15:30' }],
  order_types: { home_delivery: true, takeaway: true },
  delivery: { radius_km: 5, minimum_order_paise: 14900, free_above_paise: 39900, bands: [{ max_distance_km: 5, charge_paise: 3000 }] },
  scheduled_orders: {
    enabled: true, slot_duration_minutes: 30, advance_window_days: 3,
    cutoff_minutes_before_slot: 60, max_orders_per_slot: 20, kitchen_release_lead_minutes: 30,
  },
};

test('all schema files: valid JSON, draft 2020-12, $id, title', () => {
  const files = readdirSync(join(HERE, 'schemas')).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 55); // common+envelope+error+pagination+config + 23 tools x request/response + PA inbound pair + manual order pair
  for (const file of files) {
    const schema = JSON.parse(readFileSync(join(HERE, 'schemas', file), 'utf8'));
    assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema', file);
    assert.ok(schema.$id?.endsWith(file), `${file} $id`);
    assert.ok(schema.title, `${file} title`);
  }
});

test('envelope + error + pagination', () => {
  valid('envelope.schema.json', { ok: true, request_id: UUID, data: { any: 'thing' } });
  valid('envelope.schema.json', { ok: false, request_id: UUID, error: { code: 'SLOT_FULL', message: 'That slot is full', retryable: false, details: { nearest_slots: [] } } });
  invalid('envelope.schema.json', { ok: true, request_id: UUID, error: { code: 'INTERNAL', message: 'x', retryable: true } }, 'ok=true with error');
  invalid('envelope.schema.json', { ok: false, request_id: UUID }, 'ok=false without error');
  invalid('error.schema.json', { code: 'MADE_UP_CODE', message: 'x', retryable: false }, 'unknown error code');
  // Typed details: named fields only, no free-form cost echo.
  valid('error.schema.json', { code: 'STATE_CONFLICT', message: 'x', retryable: false, details: { current_state: 'preparing' } });
  valid('error.schema.json', { code: 'PRICE_CHANGED', message: 'x', retryable: false,
    details: { fresh_quote: { quote_id: 'q_2', grand_total_paise: 43000, quote_expires_at: TS } } });
  invalid('error.schema.json', { code: 'STATE_CONFLICT', message: 'x', retryable: false,
    details: { bought_price_paise: 5000 } }, 'error details cannot echo cost');
  invalid('error.schema.json', { code: 'VALIDATION_ERROR', message: 'x', retryable: false,
    details: { margin_paise: 9000, field: 'qty' } }, 'error details closed field set');
  valid('pagination.schema.json', { cursor: null, limit: 20 });
  invalid('pagination.schema.json', { limit: 101 }, 'limit over max');
  invalid('pagination.schema.json', { limit: 0 }, 'limit under min');
});

test('redeem_activation_code (pre-auth whitelist)', () => {
  valid('redeem_activation_code.request.schema.json',
    { code: 'K7M4-9QX2-P3RD-T8WN', device_installation_id: 'dev_1', idempotency_key: UUID, platform: 'android' });
  invalid('redeem_activation_code.request.schema.json',
    { code: 'K7M4-9QX2-P3RD-T8WN', device_installation_id: 'dev_1', platform: 'android' }, 'missing idempotency_key');
  invalid('redeem_activation_code.request.schema.json',
    { code: 'K7M4-9QX2-P3RD-T8WN', device_installation_id: 'dev_1', idempotency_key: UUID, platform: 'android', tenant_id: 'tnt_x' },
    'client-supplied tenant_id forbidden');
  invalid('redeem_activation_code.request.schema.json',
    { code: 'O1I2-L0U3-ABCD-EFGH', device_installation_id: 'dev_1', idempotency_key: UUID, platform: 'android' },
    'lookalike alphabet characters rejected');
  valid('redeem_activation_code.response.schema.json', {
    code_type: 'staff', bundle, pending_activation_token: 'pending-token-123456',
    demo_session_token: null, expires_at: TS, next_step: 'otp_login',
    staff_role_preview: 'cashier', branch_name_preview: 'Main Branch',
  });
  const leaky = structuredClone(bundle);
  leaky.gstin = '37ABCDE1234F1Z5';
  invalid('redeem_activation_code.response.schema.json', {
    code_type: 'owner', bundle: leaky, expires_at: TS, next_step: 'otp_login',
  }, 'GSTIN must not appear in pre-auth bundle');
});

test('get_tenant_config (staff: no owner_view/GSTIN) + get_tenant_config_owner (owner only)', () => {
  valid('get_tenant_config.request.schema.json', { known_config_version: 3, branch_id: null });
  const staffConfig = {
    config_version: 3, not_modified: false, subscription_status: 'active', bundle,
    branches: [branch],
    payments: { cash_on_delivery: true, upi_on_delivery: true, online_payment: true, gst_enabled: true, prices_include_tax: true },
  };
  valid('get_tenant_config.response.schema.json', staffConfig);
  invalid('get_tenant_config.response.schema.json',
    { ...staffConfig, owner_view: { branch_gstins: [], discount_policy: { manager_max_percent_bp: 1000, manager_max_paise: null } } },
    'staff config schema cannot contain owner_view');
  valid('get_tenant_config_owner.request.schema.json', { known_config_version: 3 });
  valid('get_tenant_config_owner.response.schema.json', {
    config_version: 3, not_modified: false,
    owner_view: {
      branch_gstins: [{ branch_id: 'br_main', gstin: '37ABCDE1234F1Z5' }],
      discount_policy: { manager_max_percent_bp: 1000, manager_max_paise: null },
    },
  });
  valid('get_tenant_config_owner.response.schema.json',
    { config_version: 3, not_modified: true, owner_view: null });
});

test('menu_browse (guest, selling price only)', () => {
  valid('menu_browse.request.schema.json', { veg_only: true, pagination: { cursor: null, limit: 20 } });
  valid('menu_browse.response.schema.json', {
    session: 'lunch', session_open: true,
    categories: [{
      category_id: 'cat_meals', name: 'Meals',
      items: [{
        item_id: 'itm_meals', name: 'Veg Meals', description: null, veg: true,
        sessions: ['lunch'], price_paise: 13000, gst_rate_bp: 500, available: true,
        variants: [], addons: [{ addon_id: 'add_curd', name: 'Curd rice add-on', price_paise: 4000, available: true }],
        image_url: null,
      }],
    }],
    page: { next_cursor: null, has_more: false, limit: 20 },
  });
});

test('cart_quote', () => {
  valid('cart_quote.request.schema.json', {
    order_type: 'delivery', lines: [{ item_id: 'itm_biryani', qty: 2 }],
    address: { address_text: 'Main Road, Kavali' },
    discount: { amount_paise: null, percent_bp: 1000, reason: 'regular customer' },
  });
  invalid('cart_quote.request.schema.json', { order_type: 'delivery', lines: [] }, 'empty cart');
  invalid('cart_quote.request.schema.json',
    { order_type: 'takeaway', lines: [{ item_id: 'x', qty: 1, unit_price_paise: 1 }] },
    'client-sent price forbidden');
  valid('cart_quote.response.schema.json', {
    quote_id: 'q_1', quote_expires_at: TS, branch_id: 'br_main', order_type: 'delivery',
    lines: [quotedLine],
    delivery: {
      charge_paise: 3000, list_charge_paise: 3000, free_delivery_applied: false,
      distance_km: 3, gst_rate_bp: 500, taxable_paise: 2857, tax_paise: 143,
      cgst_paise: 72, sgst_paise: 71, igst_paise: 0, total_paise: 3000,
    },
    totals, gst_enabled: true, prices_include_tax: true, supply_type: 'intra_state',
    eta_minutes: 45, schedule: null, free_delivery_gap_paise: 300,
  });
});

test('order_place (OTP customer, scheduled)', () => {
  valid('order_place.request.schema.json', {
    idempotency_key: UUID, quote_id: 'q_1', order_type: 'delivery', channel: 'web',
    lines: [{ item_id: 'itm_biryani', qty: 2 }],
    customer: { name: 'Sample', phone: '+919000000000' },
    address: { address_text: 'Main Road, Kavali' },
    schedule: { slot_id: 'slot_1', scheduled_for: TS },
    payment_mode: 'cash_on_delivery',
  });
  invalid('order_place.request.schema.json', {
    order_type: 'delivery', channel: 'web', lines: [{ item_id: 'x', qty: 1 }],
    customer: { phone: '+919000000000' }, payment_mode: 'cash_on_delivery',
  }, 'missing idempotency_key');
  invalid('order_place.request.schema.json', {
    idempotency_key: UUID, order_type: 'delivery', channel: 'web',
    lines: [{ item_id: 'x', qty: 1 }], customer: { phone: '9000000000' },
    payment_mode: 'cash_on_delivery',
  }, 'phone not E.164');
  valid('order_place.response.schema.json', {
    order_id: 'ord_1', order_number: 'A-101', branch_id: 'br_main',
    state: 'scheduled_pending_acceptance', payment_state: 'unpaid',
    order_type: 'delivery', channel: 'web', lines: [quotedLine], totals,
    collect_amount_paise: 42600, scheduled_for: TS, slot_id: 'slot_1',
    prep_start: TS, eta_minutes: null, placed_at: TS,
  });
});

test('order_accept', () => {
  valid('order_accept.request.schema.json', { order_id: 'ord_1', idempotency_key: 'accept:ord_1', eta_minutes: 40 });
  valid('order_accept.response.schema.json', {
    order_id: 'ord_1', state: 'scheduled', payment_state: 'unpaid',
    accepted_at: TS, eta_minutes: 40, invoice_number: 'BR1/26-27/000123', kot_queued: false,
  });
  invalid('order_accept.response.schema.json',
    { order_id: 'ord_1', state: 'cooking', payment_state: 'unpaid', kot_queued: true }, 'unknown order state');
});

test('order_status role views: chef/delivery cannot carry prices', () => {
  valid('order_status.request.schema.json', { order_id: 'ord_1' });
  const base = {
    order_id: 'ord_1', order_number: 'A-101', state: 'preparing', payment_state: 'unpaid',
    order_type: 'delivery', placed_at: TS, scheduled_for: null, eta_minutes: 30,
    status_history: [{ state: 'placed', at: TS }, { state: 'accepted', at: TS }],
  };
  valid('order_status.response.schema.json',
    { ...base, view: 'full', lines: [quotedLine], totals, collect_amount_paise: 42600 });
  const { payment_state: _chefPaymentState, ...chefBase } = base;
  valid('order_status.response.schema.json',
    { ...chefBase, view: 'chef', items: [{ name: 'Chicken Biryani', variant_name: null, qty: 2, note: 'less spicy' }] });
  invalid('order_status.response.schema.json',
    { ...base, view: 'chef', items: [{ name: 'X', qty: 1 }] }, 'chef view with payment_state');
  valid('order_status.response.schema.json', {
    ...base, view: 'delivery', delivery_address: 'Main Road, Kavali',
    customer_phone: '+919000000000',
    items_count: 2, collect_amount_paise: 42600,
  });
  invalid('order_status.response.schema.json', {
    ...base, view: 'delivery', delivery_address: 'x', customer_name: 'Sample',
    items_count: 1, collect_amount_paise: 100,
  }, 'delivery view with customer_name');
  invalid('order_status.response.schema.json',
    { ...base, view: 'chef', items: [{ name: 'X', qty: 1 }], totals }, 'chef view with totals');
  invalid('order_status.response.schema.json', {
    ...base, view: 'delivery', delivery_address: 'x', items_count: 1,
    collect_amount_paise: 100, lines: [quotedLine],
  }, 'delivery view with priced lines');
});

test('get_available_slots (locked defaults shape)', () => {
  valid('get_available_slots.request.schema.json', { date: '2026-12-30', order_type: 'delivery', session: 'lunch' });
  valid('get_available_slots.response.schema.json', {
    date: '2026-12-30', timezone: 'Asia/Kolkata', branch_id: 'br_main', closed_reason: null,
    slots: [{
      slot_id: 'slot_1', start_at: TS, end_at: TS, session: 'lunch',
      capacity_orders: 20, booked_orders: 20, remaining_orders: 0,
      bookable: false, unavailable_reason: 'full',
    }],
  });
  invalid('get_available_slots.request.schema.json', { date: '30-12-2026', order_type: 'delivery' }, 'bad date format');
});

test('kot_list is price-free by schema', () => {
  valid('kot_list.request.schema.json', { states: ['accepted', 'preparing'] });
  const payload = {
    orders: [{
      order_id: 'ord_1', order_number: 'A-101', state: 'accepted', order_type: 'delivery',
      channel: 'web', accepted_at: TS, prep_start: null, scheduled_for: null, kot_printed: true,
      items: [{ name: 'Chicken Biryani', variant_name: null, qty: 2, addons: ['Raita'], note: null }],
    }],
    page: { next_cursor: null, has_more: false, limit: 20 },
  };
  valid('kot_list.response.schema.json', payload);
  const withPrice = structuredClone(payload);
  withPrice.orders[0].grand_total_paise = 42600;
  invalid('kot_list.response.schema.json', withPrice, 'KOT with total');
  const withItemPrice = structuredClone(payload);
  withItemPrice.orders[0].items[0].price_paise = 22000;
  invalid('kot_list.response.schema.json', withItemPrice, 'KOT item with price');
});

test('delivery_assigned_list is address+collect only', () => {
  valid('delivery_assigned_list.request.schema.json', {});
  const payload = {
    orders: [{
      order_id: 'ord_1', order_number: 'A-101', state: 'delivery_failed',
      delivery_address: 'Main Road, Kavali',
      customer_phone: '+919000000000', items_count: 2, collect_amount_paise: 42600,
      payment_state: 'unpaid', scheduled_for: null, eta_minutes: 15,
    }],
    page: { next_cursor: null, has_more: false, limit: 20 },
  };
  valid('delivery_assigned_list.response.schema.json', payload);
  const leaky = structuredClone(payload);
  leaky.orders[0].margin_paise = 9000;
  invalid('delivery_assigned_list.response.schema.json', leaky, 'delivery list with margin');
  const named = structuredClone(payload);
  named.orders[0].customer_name = 'Sample';
  invalid('delivery_assigned_list.response.schema.json', named, 'delivery list with customer_name');
});

test('daily_sales (owner-only; cost only here)', () => {
  valid('daily_sales.request.schema.json', { business_date: '2026-12-29', branch_id: null });
  valid('daily_sales.response.schema.json', {
    business_date: '2026-12-29', branch_id: null, currency: 'INR',
    orders_total: 42, orders_delivered: 38, orders_cancelled: 2, orders_rejected: 1,
    gross_sales_paise: 900000, discount_total_paise: 10000, taxable_total_paise: 845000,
    cgst_total_paise: 21125, sgst_total_paise: 21125, igst_total_paise: 0,
    delivery_charges_paise: 30000, refunds_total_paise: 22000, net_sales_paise: 878000,
    collections: { cash_paise: 400000, upi_paise: 300000, online_paise: 150000, outstanding_cod_paise: 28000 },
    by_channel: [{ channel: 'web', orders: 20, net_sales_paise: 500000 }],
    by_session: [{ session: 'lunch', orders: 25, net_sales_paise: 600000 }],
    top_items: [{ item_id: 'itm_biryani', name: 'Chicken Biryani', qty: 30, net_sales_paise: 660000 }],
    cost: null,
  });
});

test('staff-facing schemas contain no cost/margin/bought-price fields anywhere', () => {
  const staffFiles = [
    'menu_browse.response.schema.json', 'kot_list.response.schema.json',
    'delivery_assigned_list.response.schema.json', 'get_available_slots.response.schema.json',
    'redeem_activation_code.response.schema.json', 'get_tenant_config.response.schema.json',
    'order_reject.response.schema.json', 'order_cancel_request.response.schema.json',
    'order_kitchen_update.response.schema.json', 'order_assign_delivery.response.schema.json',
    'order_delivery_update.response.schema.json', 'payment_record.response.schema.json',
    'menu_item_create.response.schema.json', 'menu_item_update.response.schema.json',
    'menu_item_availability_set.response.schema.json', 'create_staff_invite.response.schema.json',
    'order_queue.response.schema.json',
  ];
  const propertyNames = (node, acc = []) => {
    if (node && typeof node === 'object') {
      if (node.properties) acc.push(...Object.keys(node.properties));
      for (const v of Object.values(node)) propertyNames(v, acc);
    }
    return acc;
  };
  for (const file of staffFiles) {
    const names = propertyNames(loadSchema(file)).join(' ').toLowerCase();
    for (const banned of ['bought_price', 'margin', 'food_cost', 'supplier_rate']) {
      assert.ok(!names.includes(banned), `${file} must not have a ${banned} field`);
    }
  }
  const kotNames = propertyNames(loadSchema('kot_list.response.schema.json')).join(' ');
  assert.ok(!kotNames.includes('_paise'), 'kot_list must contain no money fields at all');
  for (const chefFile of ['order_kitchen_update.response.schema.json',
                          'menu_item_availability_set.response.schema.json']) {
    const names = propertyNames(loadSchema(chefFile)).join(' ');
    assert.ok(!names.includes('_paise'), `${chefFile} must be price-free (chef-safe)`);
    assert.ok(!names.includes('payment'), `${chefFile} must be payment-free (chef-safe)`);
  }
  const staffConfigNames = propertyNames(loadSchema('get_tenant_config.response.schema.json')).join(' ');
  assert.ok(!staffConfigNames.includes('owner_view'), 'staff config must not contain owner_view');
  assert.ok(!staffConfigNames.includes('gstin'), 'staff config must not contain gstin');
});

test('config.schema.json accepts fictional sample, rejects locked-default violations', () => {
  const config = {
    schema_version: 1,
    tenant: {
      tenant_id: 'tnt_fictional_srisai', display_name: 'Sri Sai Tiffins & Meals',
      description: 'Fictional sample', country: 'IN', currency: 'INR',
      timezone: 'Asia/Kolkata', default_language: 'te', languages_enabled: ['te', 'en'],
      voice_ordering_enabled: true,
    },
    branding: { logo_url: null, primary_color: '#B3541E', web_slug: 'sri-sai-tiffins-fictional', custom_domain: null },
    plan: { tier: 'standard', trial: false, addons: ['table_reservations'] },
    connectivity: { mode: 'both' },
    channels: {
      whatsapp: { mode: 'own_number', own_number: '+910000000000', shared_number_routing_code: null },
      telegram: { enabled: true, routing_code: 'SRISAI' },
      web_ordering: { enabled: true, guest_browse: true, customer_otp_login: true },
    },
    branches: [{
      branch_id: 'br_fictional_main', name: 'Main Branch (Fictional)', address: null, phone: null,
      state_code: '37',
      gst: { enabled: true, scheme: 'regular', gstin: '37ABCDE1234F1Z5', prices_include_tax: true, delivery_rate_bp: 500, invoice_series_prefix: 'BR1' },
      sessions: [
        { name: 'breakfast', enabled: true, days: ['mon','tue','wed','thu','fri','sat','sun'], start: '07:00', end: '11:00' },
        { name: 'dinner', enabled: false, days: [], start: null, end: null },
      ],
      order_types: { home_delivery: true, takeaway: true, dine_in: false },
      delivery: {
        radius_km: 5, minimum_order_paise: 14900, free_above_paise: 39900,
        bands: [{ max_distance_km: 5, charge_paise: 3000 }],
        outside_area_message_key: 'delivery_outside_area_polite',
      },
      order_acceptance: { mode: 'staff', accept_time_limit_minutes: 5, on_timeout: 'escalate_to_owner' },
      cancellation: {
        free_cancel_window_minutes: 10, scheduled_free_cancel_until_minutes_before_slot: 60,
        after_kitchen_start: 'owner_approval_for_refund',
      },
      scheduled_orders: {
        enabled: true, slot_duration_minutes: 30, advance_window_days: 3,
        cutoff_minutes_before_slot: 60, max_orders_per_slot: 20,
        kitchen_release_lead_minutes: 30, accept_at_booking: true,
        price_at_booking_honoured: true, session_wise_availability: true,
        blackout_dates: [], payment_timing: 'either',
      },
      printers: {
        kitchen_kot: { transport: 'bluetooth', paper_mm: 80, prices_on_kot: false },
        counter_bill: { transport: 'bluetooth', paper_mm: 80 },
      },
    }],
    payments: {
      cash_on_delivery: true, upi_on_delivery: true, online_payment: true,
      discount_policy: { manager_max_percent_bp: 1000, manager_max_paise: null, owner_max_percent_bp: 10000 },
    },
    modules: {
      inventory: true, purchase_orders: true, employee_management: false,
      table_reservations: true, dine_in: false, coupons_loyalty: false, recipe_bom_food_cost: false,
    },
    roles: { enabled: ['owner','manager','cashier','chef','delivery'], bought_price_visible_to: ['owner'], kot_prices_visible_to: [] },
    activation: {
      code_entry_enabled: true, qr_scan_enabled: true, require_otp_after_code: true,
      owner_code_expiry_days: 7, staff_invite_expiry_hours: 72,
      allow_restaurant_code_reuse: true, demo_mode: false,
    },
    ai_agent: { orchestrator: true, customer_concierge: true, marketing_offers: false },
  };
  valid('config.schema.json', config);

  const badOtp = structuredClone(config);
  badOtp.channels.web_ordering.customer_otp_login = false;
  invalid('config.schema.json', badOtp, 'OTP-to-order is locked');

  const badKot = structuredClone(config);
  badKot.branches[0].printers.kitchen_kot.prices_on_kot = true;
  invalid('config.schema.json', badKot, 'KOT prices locked off');

  const badSlot = structuredClone(config);
  badSlot.branches[0].scheduled_orders.price_at_booking_honoured = false;
  invalid('config.schema.json', badSlot, 'price-at-booking honoured is locked');

  const badGstin = structuredClone(config);
  badGstin.branches[0].gst.gstin = 'NOT-A-GSTIN';
  invalid('config.schema.json', badGstin, 'GSTIN pattern');

  const withPa = structuredClone(config);
  withPa.modules.pa_connector = {
    enabled: false,
    capabilities: {
      check_availability: true, place_order: true, order_status: true,
      cancel: true, scheduled_orders: true, delivery: true, takeaway: true,
    },
    cancel_window_minutes: 10,
  };
  withPa.plan.addons = ['pa_connector'];
  valid('config.schema.json', withPa);
  const paSecret = structuredClone(withPa);
  paSecret.modules.pa_connector.secret = 'nope';
  invalid('config.schema.json', paSecret, 'PA secret value never in config (secret_env name only, owner section)');

  const withSecret = structuredClone(config);
  withSecret.whatsapp_token = 'secret';
  invalid('config.schema.json', withSecret, 'secrets never in config');
});

test('slice write tools: reject/cancel/kitchen/assign/delivery/payment', () => {
  valid('order_reject.request.schema.json',
    { order_id: 'ord_1', idempotency_key: UUID, reason: 'Kitchen closed early' });
  invalid('order_reject.request.schema.json',
    { order_id: 'ord_1', idempotency_key: UUID }, 'reject reason mandatory');
  valid('order_reject.response.schema.json', {
    order_id: 'ord_1', state: 'rejected', payment_state: 'refund_pending',
    rejected_at: TS, customer_notified: true,
  });

  valid('order_cancel_request.request.schema.json',
    { order_id: 'ord_1', idempotency_key: UUID, reason: 'Changed mind' });
  valid('order_cancel_request.response.schema.json', {
    order_id: 'ord_1', state: 'preparing', payment_state: 'paid',
    cancel_status: 'pending_owner_approval', refund_amount_paise: null,
    credit_note_number: null, customer_notified: false,
  });
  valid('order_cancel_request.response.schema.json', {
    order_id: 'ord_1', state: 'cancelled', payment_state: 'refund_pending',
    cancel_status: 'cancelled', refund_amount_paise: 42600,
    credit_note_number: 'BR1/26-27/CN0007', customer_notified: true,
  });

  valid('order_kitchen_update.request.schema.json',
    { order_id: 'ord_1', idempotency_key: UUID, to_state: 'preparing' });
  invalid('order_kitchen_update.request.schema.json',
    { order_id: 'ord_1', idempotency_key: UUID, to_state: 'cancelled' },
    'chef cannot cancel via kitchen update');
  valid('order_kitchen_update.response.schema.json',
    { order_id: 'ord_1', state: 'preparing', updated_at: TS });
  invalid('order_kitchen_update.response.schema.json',
    { order_id: 'ord_1', state: 'preparing', updated_at: TS, grand_total_paise: 42600 },
    'kitchen update response price-free');

  valid('order_assign_delivery.request.schema.json',
    { order_id: 'ord_1', idempotency_key: UUID, delivery_membership_id: 'mem_rider1' });
  valid('order_assign_delivery.response.schema.json', {
    order_id: 'ord_1', state: 'ready',
    assigned_delivery_membership_id: 'mem_rider1', assigned_at: TS,
  });

  valid('order_delivery_update.request.schema.json',
    { order_id: 'ord_1', idempotency_key: UUID, to_state: 'delivery_failed', reason: 'No answer at door' });
  invalid('order_delivery_update.request.schema.json',
    { order_id: 'ord_1', idempotency_key: UUID, to_state: 'cancelled' },
    'delivery cannot cancel');
  valid('order_delivery_update.response.schema.json', {
    order_id: 'ord_1', state: 'delivered', collect_amount_paise: 0, updated_at: TS,
  });
  invalid('order_delivery_update.response.schema.json', {
    order_id: 'ord_1', state: 'delivered', collect_amount_paise: 0,
    updated_at: TS, customer_name: 'Sample',
  }, 'delivery update response has no customer_name');

  valid('payment_record.request.schema.json',
    { order_id: 'ord_1', idempotency_key: UUID, method: 'upi', amount_paise: 20000 });
  invalid('payment_record.request.schema.json',
    { order_id: 'ord_1', idempotency_key: UUID, method: 'online', amount_paise: 20000 },
    'online payment is callback-only, never hand-recorded');
  invalid('payment_record.request.schema.json',
    { order_id: 'ord_1', idempotency_key: UUID, method: 'cash', amount_paise: 0 },
    'zero collection');
  valid('payment_record.response.schema.json', {
    payment_id: 'pay_1', order_id: 'ord_1', payment_state: 'partially_paid',
    amount_recorded_paise: 20000, amount_paid_total_paise: 20000,
    collect_amount_paise: 22600, recorded_at: TS,
  });
});

test('slice write tools: menu create/update/availability, staff invite, queue', () => {
  valid('menu_item_create.request.schema.json', {
    idempotency_key: UUID, name: 'Masala Dosa', description: null, veg: true,
    price_paise: 9000, gst_rate_bp: 500, hsn_sac: '9963', category_id: 'cat_tiffins',
    sessions: ['breakfast', 'dinner'], available: true,
  });
  invalid('menu_item_create.request.schema.json', {
    idempotency_key: UUID, name: 'Masala Dosa', veg: true, price_paise: 9000,
    gst_rate_bp: 500, sessions: ['breakfast'], bought_price_paise: 4000,
  }, 'menu create cannot carry bought price');
  valid('menu_item_create.response.schema.json', {
    item_id: 'itm_dosa', name: 'Masala Dosa', price_paise: 9000,
    gst_rate_bp: 500, available: true, config_version: 4,
  });

  valid('menu_item_update.request.schema.json',
    { item_id: 'itm_dosa', idempotency_key: UUID, price_paise: 9500 });
  valid('menu_item_update.request.schema.json',
    { item_id: 'itm_dosa', variant_id: 'var_ghee', idempotency_key: UUID, price_paise: 9500 });
  invalid('menu_item_update.request.schema.json',
    { item_id: 'itm_dosa', idempotency_key: UUID, supplier_rate_paise: 3800 },
    'menu update cannot carry supplier rate');
  valid('menu_item_update.response.schema.json', {
    item_id: 'itm_dosa', name: 'Masala Dosa', price_paise: 9500,
    gst_rate_bp: 500, available: true, config_version: 5,
  });

  valid('menu_item_availability_set.request.schema.json',
    { item_id: 'itm_dosa', idempotency_key: UUID, available: false });
  valid('menu_item_availability_set.response.schema.json',
    { item_id: 'itm_dosa', available: false, updated_at: TS });

  valid('create_staff_invite.request.schema.json', {
    idempotency_key: UUID, invite_role: 'cashier', branch_id: 'br_main',
    invited_phone: '+919000000107', expires_in_hours: 72,
  });
  invalid('create_staff_invite.request.schema.json', {
    idempotency_key: UUID, invite_role: 'owner', branch_id: 'br_main',
  }, 'staff invite can never invite owner');
  valid('create_staff_invite.response.schema.json', {
    invite_id: 'inv_1', code_type: 'staff_invite', invite_role: 'cashier',
    branch_id: 'br_main', code_once: 'S7K9-9QX2-P3RD-T8WN', expires_at: TS,
  });

  valid('order_queue.request.schema.json',
    { branch_id: 'br_main', states: ['placed', 'accepted'], pagination: { cursor: null, limit: 20 } });
  const queue = {
    orders: [{
      order_id: 'ord_1', order_number: 'A-101', state: 'placed',
      payment_state: 'unpaid', order_type: 'delivery', channel: 'android_app',
      placed_at: TS, scheduled_for: null, eta_minutes: null, items_count: 2,
      grand_total_paise: 42600, collect_amount_paise: 42600,
      customer_name: 'Sample', customer_phone: '+919000000000',
    }],
    page: { next_cursor: null, has_more: false, limit: 20 },
  };
  valid('order_queue.response.schema.json', queue);
  const leakyQueue = structuredClone(queue);
  leakyQueue.orders[0].food_cost_paise = 18000;
  invalid('order_queue.response.schema.json', leakyQueue, 'queue with food cost');
});

test('PA connector schemas: frozen interface, Rule 7 fields schema-absent', () => {
  valid('pa_inbound.request.schema.json', {
    app_id: 'demo-pa', action: 'place_order', pa_request_id: 'req-1',
    order_type: 'delivery',
    customer: { name: 'Sample', phone: '9000000001' },
    address: { line1: '1 Sample St', pincode: '524201' },
    items: [{ name: 'Masala Dosa', qty: 2 }],
  });
  invalid('pa_inbound.request.schema.json',
    { app_id: 'demo-pa', action: 'refund' }, 'unknown PA action');
  valid('pa_inbound.response.schema.json', {
    action: 'check_availability', availability: 'partial', order_type: 'delivery',
    items: [
      { item_id: 'i1', name: 'Masala Dosa', variant_id: null, qty: 2,
        status: 'available', rate_paise: 12900, amount_paise: 25800 },
      { item_id: null, name: 'Nope', variant_id: null, qty: 1,
        status: 'unavailable', rate_paise: null, amount_paise: 0 },
    ],
    subtotal_paise: 25800, delivery_paise: 3000, tax_paise: 1372,
    total_paise: 28800, currency: 'INR',
    minimum_order_paise: 9900, minimum_order_met: true,
  });
  valid('pa_inbound.response.schema.json', {
    action: 'order_status', app_order_id: UUID, order_number: 1001,
    status: 'preparing', status_text: 'Your food is being prepared.',
    order_type: 'takeaway', payment_state: 'unpaid', total_paise: 12900,
    currency: 'INR', scheduled_for: null,
    items: [{ name: 'Masala Dosa', variant_name: null, qty: 1,
      rate_paise: 12900, amount_paise: 12900 }],
  });
  // Rule 7: cost/margin/supplier/history can never ride a PA response.
  const leaky = {
    action: 'place_order', app_order_id: UUID, order_number: 1001,
    pa_request_id: 'req-1', status: 'placed', status_text: 'Order placed.',
    order_type: 'delivery', total_paise: 15900, currency: 'INR',
    scheduled_for: null, idempotent_replay: false, bought_price_paise: 5500,
  };
  invalid('pa_inbound.response.schema.json', leaky, 'PA response with bought price');
  const walkNames = (node, acc = []) => {
    if (node && typeof node === 'object') {
      if (node.properties) acc.push(...Object.keys(node.properties));
      for (const v of Object.values(node)) walkNames(v, acc);
    }
    return acc;
  };
  const names = walkNames(loadSchema('pa_inbound.response.schema.json')).join(' ');
  for (const banned of ['bought', 'margin', 'cost', 'supplier', 'history']) {
    assert.ok(!names.includes(banned), `PA response schema must not contain ${banned}`);
  }
});

test('manual order schemas: staff entry shape, no cost fields', () => {
  valid('order_manual_create.request.schema.json', {
    entry: 'phone', entry_surface: 'web_console',
    customer: { name: 'Sample', phone: '9000000001' },
    order_type: 'delivery',
    lines: [{ item_id: 'itm_1', qty: 2 }],
    address: { line1: '1 Sample St', pincode: '524201' },
    payment_method: 'cash_on_delivery', idempotency_key: UUID,
  });
  // Anonymous walk-in takeaway: no customer at all (FR-MAN-02).
  valid('order_manual_create.request.schema.json', {
    entry: 'walk_in', entry_surface: 'android_app', branch_id: UUID,
    order_type: 'takeaway',
    lines: [{ item_id: 'itm_1', qty: 1 }],
    payment_method: 'pay_at_counter',
    payment_collected: { method: 'upi', amount_paise: 15900 },
    idempotency_key: UUID,
  });
  invalid('order_manual_create.request.schema.json', {
    entry: 'whatsapp', entry_surface: 'web_console',
    customer: { name: 'Sample', phone: '9000000001' },
    order_type: 'takeaway', lines: [{ item_id: 'itm_1', qty: 1 }],
    idempotency_key: UUID,
  }, 'entry is phone|walk_in only');
  invalid('order_manual_create.request.schema.json', {
    entry: 'phone',
    customer: { name: 'Sample', phone: '9000000001' },
    order_type: 'takeaway', lines: [{ item_id: 'itm_1', qty: 1 }],
    idempotency_key: UUID,
  }, 'entry_surface is required (FR-MAN-08)');
  valid('order_manual_create.response.schema.json', {
    orderId: UUID, orderNumber: 1001, state: 'accepted',
    channel: 'manual_walk_in', source: 'manual_walk_in', entry: 'walk_in',
    entrySurface: 'android_app', createdBy: UUID, creatorRole: 'cashier',
    acceptedBy: UUID, customerId: null, totalPaise: 15900,
    idempotencyKey: UUID,
  });
});
