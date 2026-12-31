// Demo seed: one fictional restaurant tenant with branch, config, menu
// sessions/items/variants/addons, upcoming slots, owner+staff memberships,
// a demo customer, and printed activation/invite codes (dev only).
//
// Runs through withAdmin() (provisioning path — tenant creation is not a
// restaurent_core request operation, see migration 0001). Idempotent: re-running
// against an existing demo tenant is a no-op unless { force: true }.
import { randomUUID } from "node:crypto";
import { normalizeEmail } from "./login-codes.mjs";
import { seedOperations } from "./seed-operations.mjs";
import { ApiError, allowDevAuth, codeHmac, codePrefix, formatCode, generateCode } from "./auth.mjs";

export const DEMO_SLUG = "demo-dosa-house";
export const DEMO_PHONES = {
  owner: "+919000000011",
  manager: "+919000000012",
  cashier: "+919000000013",
  chef: "+919000000014",
  delivery: "+919000000015",
  delivery2: "+919000000016",
  customer: "+919000000021",
  activationOwner: "+919000000099",
  inviteCashier: "+919000000098",
};

const MENU = [
  // name, category, price_paise, veg, sessions, variants, addons
  ["Masala Dosa", "Dosas", 12900, true, ["breakfast", "lunch", "dinner"],
    [["Regular", 12900], ["Ghee Roast", 15900]], [["Extra Chutney", 2000], ["Sambar Vada (1 pc)", 4000]]],
  ["Idli Sambar (4 pc)", "Tiffins", 7900, true, ["breakfast", "snacks"], [], [["Extra Sambar", 2000]]],
  ["Medu Vada (2 pc)", "Tiffins", 6900, true, ["breakfast", "snacks"], [], []],
  ["Veg Biryani", "Rice", 17900, true, ["lunch", "dinner"],
    [["Regular", 17900], ["Family Pack", 49900]], [["Raita", 3000], ["Mirchi Ka Salan", 3000]]],
  ["Chicken Biryani", "Rice", 24900, false, ["lunch", "dinner"],
    [["Regular", 24900], ["Family Pack", 69900]], [["Raita", 3000], ["Boiled Egg (2 pc)", 5000]]],
  ["Paneer Butter Masala", "Curries", 21900, true, ["lunch", "dinner"], [], [["Butter Naan (2 pc)", 7900]]],
  ["Butter Naan (2 pc)", "Breads", 7900, true, ["lunch", "dinner"], [], []],
  ["Filter Coffee", "Beverages", 4900, true, ["breakfast", "lunch", "snacks", "dinner"], [], []],
  ["Sweet Lassi", "Beverages", 8900, true, ["lunch", "snacks", "dinner"], [], []],
  ["Gulab Jamun (4 pc)", "Desserts", 9900, true, ["lunch", "dinner"], [], []],
];

const SESSIONS = [
  ["breakfast", "07:00", "11:00"],
  ["lunch", "11:00", "15:30"],
  ["snacks", "15:30", "18:30"],
  ["dinner", "18:30", "23:00"],
];

export const DEMO_PA_APP_ID = "demo-dosa-house-pa";
export const DEMO_PA_SECRET_ENV = "PA_DEMO_SECRET";

export async function seedDemo(db, { force = false, paConnector = false } = {}) {
  // Finding 4: demo seed only on explicit ALLOW_DEV_AUTH=1 opt-in.
  if (!allowDevAuth()) {
    throw new ApiError("FORBIDDEN_SCOPE",
      "demo seed requires explicit ALLOW_DEV_AUTH=1 (local demo only)", 403);
  }
  // Testing real login emails: one mailbox for every demo person.
  const setLoginEmail = async (q, tenantId) => {
    if (!process.env.DEMO_LOGIN_EMAIL) return;
    const email = normalizeEmail(process.env.DEMO_LOGIN_EMAIL);
    await q("UPDATE restaurent.membership SET email = $2 WHERE tenant_id = $1", [tenantId, email]);
    await q("UPDATE restaurent.customer SET email = $2 WHERE tenant_id = $1 AND phone_e164 = $3",
      [tenantId, email, DEMO_PHONES.customer]);
  };
  return db.withAdmin(async (q) => {
    const existing = await q("SELECT id FROM restaurent.tenant WHERE slug = $1", [DEMO_SLUG]);
    if (existing.length && !force) {
      await setLoginEmail(q, existing[0].id);
      // A demo restaurant made before chat existed gets it switched on.
      await q(`UPDATE restaurent.tenant_config SET config_version = config_version + 1,
                 public_config = jsonb_set(public_config, '{modules,chat_ordering}', 'true')
                WHERE tenant_id = $1 AND public_config->'modules'->'chat_ordering' IS NULL
                  AND jsonb_typeof(public_config->'modules') = 'object'`, [existing[0].id]);
      await seedOperations(q, existing[0].id);
      return { alreadySeeded: true, tenantSlug: DEMO_SLUG, phones: DEMO_PHONES };
    }
    if (existing.length) {
      await q("DELETE FROM restaurent.tenant WHERE id = $1", [existing[0].id]);
    }

    const tenantId = randomUUID();
    const branchId = randomUUID();
    await q(
      "INSERT INTO restaurent.tenant (id, slug, display_name, status) VALUES ($1,$2,$3,'demo')",
      [tenantId, DEMO_SLUG, "Demo Dosa House (fictional)"],
    );
    await q(
      "INSERT INTO restaurent.branch (id, tenant_id, name) VALUES ($1,$2,$3)",
      [branchId, tenantId, "Main Branch"],
    );

    const publicConfig = {
      name: "Demo Dosa House (fictional)",
      slug: DEMO_SLUG,
      currency: "INR",
      timezone: "Asia/Kolkata",
      phone: "+919000000010",
      website: {
        tagline: "Dosas, biryani and filter coffee in Kavali",
        tagline_te: "కావలిలో దోశలు, బిర్యానీ, ఫిల్టర్ కాఫీ",
        story: "Demo Dosa House is a made-up restaurant, used to try out this website. "
          + "Your own story goes here.\n\nTell visitors who cooks, which dishes you are known for, "
          + "and what a first visit is like. Two or three short paragraphs are enough.",
        story_te: "డెమో దోశ హౌస్ అనేది ఈ వెబ్‌సైట్‌ను పరీక్షించడానికి కల్పించిన రెస్టారెంట్. "
          + "మీ సొంత కథ ఇక్కడ వస్తుంది.\n\nఎవరు వండుతారు, మీ ప్రత్యేక వంటకాలు ఏమిటి, "
          + "మొదటిసారి వచ్చేవారికి ఎలా ఉంటుందో చెప్పండి. రెండు మూడు చిన్న పేరాలు చాలు.",
        address: "Example Street (made-up address)\nKavali, Andhra Pradesh 524201",
        address_te: "ఉదాహరణ వీధి (కల్పిత చిరునామా)\nకావలి, ఆంధ్రప్రదేశ్ 524201",
      },
      order_types: ["delivery", "takeaway"],
      payment_methods: ["cash_on_delivery", "upi_on_delivery", "pay_at_counter"],
      modules: {
        web_ordering: true, manual_orders: true, website: true,
        scheduled_orders: true, chat_ordering: true, voice_ordering: true,
        // PA Connector plugin: OFF by default; demo-on only via explicit
        // seed option (PA_CONNECTOR_DEMO=1 / demo:seed -- --pa).
        pa_connector: {
          enabled: paConnector === true,
          capabilities: {
            check_availability: true, place_order: true,
            order_status: true, cancel: true,
            scheduled_orders: true, delivery: true, takeaway: true,
          },
          cancel_window_minutes: 10,
        },
      },
      gst: { enabled: true, prices_include_tax: true, supply_type: "intra_state", delivery_rate_bp: 500 },
      delivery: {
        // Slice pricing: flat charge + free-above; client distance is
        // ignored, zone eligibility is area/pincode (finding 5). Bands
        // retained for the future geocoded phase only.
        flat_charge_paise: 3000,
        free_above_paise: 49900,
        service_pincodes: ["524201"],
        service_areas: ["kavali"],
        radius_km: 8,
        bands: [
          { max_distance_km: 3, charge_paise: 3000 },
          { max_distance_km: 5, charge_paise: 5000 },
          { max_distance_km: 8, charge_paise: 7000 },
        ],
      },
      minimum_order_paise: 9900,
      cancel_window_minutes: 10,
      accept_timeout_minutes: 5,
      prep_minutes: 20,
    };
    await q(
      `INSERT INTO restaurent.tenant_config (tenant_id, public_config, staff_config, owner_config)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb)`,
      [
        tenantId,
        JSON.stringify(publicConfig),
        JSON.stringify({ accept_timeout_minutes: 5, kot_print: true, bill_print: true }),
        JSON.stringify({
          plan: "demo",
          // PA Connector connection details (owner-only section).
          // secret_env is the NAME of a server env var — never a value.
          pa_connector: {
            app_id: DEMO_PA_APP_ID,
            secret_env: DEMO_PA_SECRET_ENV,
            branch_id: branchId,
            service_pincodes: ["524201"],
            rate_limit_per_minute: 60,
          },
        }),
      ],
    );

    // Fictional GSTIN: correct shape, not a registered business.
    // (Skipped on a pre-0007 schema, which the migration tests still seed.)
    const [{ has_tax }] = await q(
      "SELECT to_regclass('restaurent.branch_tax_profile') IS NOT NULL AS has_tax");
    if (has_tax) await q(
      `INSERT INTO restaurent.branch_tax_profile
         (tenant_id, branch_id, legal_name, address, gstin, invoice_prefix)
       VALUES ($1,$2,'Demo Dosa House (fictional)','1 Demo Street, Kavali 524201',
               '37ABCDE1234F1Z5','DEM')`,
      [tenantId, branchId],
    );

    const memberships = {};
    for (const role of ["owner", "manager", "cashier", "chef", "delivery"]) {
      const id = randomUUID();
      memberships[role] = id;
      await q(
        `INSERT INTO restaurent.membership (id, tenant_id, branch_id, user_id, phone_e164, role)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, tenantId, role === "owner" ? null : branchId, randomUUID(), DEMO_PHONES[role], role],
      );
    }
    const delivery2Id = randomUUID();
    await q(
      `INSERT INTO restaurent.membership (id, tenant_id, branch_id, user_id, phone_e164, role)
       VALUES ($1,$2,$3,$4,$5,'delivery')`,
      [delivery2Id, tenantId, branchId, randomUUID(), DEMO_PHONES.delivery2],
    );
    memberships.delivery2 = delivery2Id;
    const sessionIds = {};
    for (const [i, [name, starts, ends]] of SESSIONS.entries()) {
      const id = randomUUID();
      sessionIds[name] = id;
      await q(
        `INSERT INTO restaurent.menu_session (id, tenant_id, branch_id, name, starts_at, ends_at, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, tenantId, branchId, name, starts, ends, i],
      );
    }

    const itemIds = {};
    for (const [i, [name, category, price, isVeg, sessions, variants, addons]] of MENU.entries()) {
      const id = randomUUID();
      itemIds[name] = id;
      await q(
        `INSERT INTO restaurent.menu_item
           (id, tenant_id, name, category, is_veg, price_paise, gst_rate_bp, hsn_sac, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,500,'9963',$7)`,
        [id, tenantId, name, category, isVeg, price, i],
      );
      for (const session of sessions) {
        await q(
          "INSERT INTO restaurent.menu_item_session (tenant_id, menu_item_id, session_id) VALUES ($1,$2,$3)",
          [tenantId, id, sessionIds[session]],
        );
      }
      for (const [vName, vPrice] of variants) {
        await q(
          "INSERT INTO restaurent.menu_variant (tenant_id, menu_item_id, name, price_paise) VALUES ($1,$2,$3,$4)",
          [tenantId, id, vName, vPrice],
        );
      }
      for (const [aName, aPrice] of addons) {
        await q(
          "INSERT INTO restaurent.menu_addon (tenant_id, menu_item_id, name, price_paise) VALUES ($1,$2,$3,$4)",
          [tenantId, id, aName, aPrice],
        );
      }
    }
    // Owner-only bought prices (item_cost) — staff/chef must never see these.
    await q(
      `INSERT INTO restaurent.item_cost (tenant_id, branch_id, menu_item_id, bought_price_paise, created_by)
       VALUES ($1,$2,$3,5500,$4), ($1,$2,$5,11000,$4)`,
      [tenantId, branchId, itemIds["Masala Dosa"], memberships.owner, itemIds["Chicken Biryani"]],
    );

    // Slots for today + next 2 days (Indian time, wherever the server is; demo only).
    const slotTimes = [["lunch", 12, 30], ["lunch", 13, 0], ["dinner", 19, 30], ["dinner", 20, 0]];
    let firstFutureSlot = true;
    for (let day = 0; day < 3; day++) {
      for (const [session, hour, minute] of slotTimes) {
        const india = 330 * 60_000, wholeDay = 86_400_000;
        const midnight = Math.floor((Date.now() + india) / wholeDay) * wholeDay - india;
        const starts = new Date(midnight + day * wholeDay + (hour * 60 + minute) * 60_000);
        const ends = new Date(starts.getTime() + 30 * 60_000);
        const isFuture = starts.getTime() - 30 * 60_000 > Date.now();
        // One small-capacity slot so SLOT_FULL is easy to demo/test.
        const capacity = isFuture && firstFutureSlot ? 2 : 20;
        if (isFuture) firstFutureSlot = false;
        await q(
          `INSERT INTO restaurent.slot
             (tenant_id, branch_id, session_id, starts_at, ends_at, capacity, cutoff_minutes)
           VALUES ($1,$2,$3,$4,$5,$6,30)`,
          [tenantId, branchId, sessionIds[session], starts.toISOString(), ends.toISOString(), capacity],
        );
      }
    }

    const customerId = randomUUID();
    await q(
      `INSERT INTO restaurent.customer (id, tenant_id, phone_e164, display_name, language)
       VALUES ($1,$2,$3,'Demo Customer','te')`,
      [customerId, tenantId, DEMO_PHONES.customer],
    );
    await q(
      `INSERT INTO restaurent.customer_address
         (tenant_id, customer_id, label, line1, city, pincode, distance_km, is_default)
       VALUES ($1,$2,'Home','12 Demo Street','Kavali','524201',2.5,true)`,
      [tenantId, customerId],
    );

    // Activation (owner) + staff invite codes. Plaintext returned once for
    // local printing; DB holds prefix + HMAC only.
    // Finding 9: retry on lookup_prefix collision (globally unique).
    const insertCode = async (sql, paramsFor) => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const code = generateCode();
        const rows = await q(sql, paramsFor(code));
        if (rows.length) return code;
      }
      throw new Error("could not allocate a unique activation code prefix");
    };
    const activationCode = await insertCode(
      `INSERT INTO restaurent.activation_code
         (tenant_id, branch_id, code_type, lookup_prefix, code_hmac, invite_role,
          invited_phone_e164, expires_at)
       VALUES ($1,NULL,'owner_activation',$2,$3,'owner',$4, now() + interval '30 days')
       ON CONFLICT (lookup_prefix) DO NOTHING RETURNING id`,
      (code) => [tenantId, codePrefix(code), codeHmac(code), DEMO_PHONES.activationOwner],
    );
    const inviteCode = await insertCode(
      `INSERT INTO restaurent.activation_code
         (tenant_id, branch_id, code_type, lookup_prefix, code_hmac, invite_role,
          invited_phone_e164, expires_at, issued_by)
       VALUES ($1,$2,'staff_invite',$3,$4,'cashier',$5, now() + interval '7 days', $6)
       ON CONFLICT (lookup_prefix) DO NOTHING RETURNING id`,
      (code) => [tenantId, branchId, codePrefix(code), codeHmac(code),
        DEMO_PHONES.inviteCashier, memberships.owner],
    );

    await setLoginEmail(q, tenantId);
    await seedOperations(q, tenantId);

    return {
      alreadySeeded: false,
      paConnector: {
        enabled: paConnector === true,
        appId: DEMO_PA_APP_ID, secretEnv: DEMO_PA_SECRET_ENV,
      },
      tenantId,
      tenantSlug: DEMO_SLUG,
      branchId,
      phones: DEMO_PHONES,
      memberships,
      customerId,
      activationCode: formatCode(activationCode),
      staffInviteCode: formatCode(inviteCode),
    };
  });
}
