// PlotFarms-Restaurent contract types v1 — mirror of schemas/*.schema.json.
// Money: integer paise. GST rates: basis points (500 = 5%). Times: UTC ISO-8601.
// If this file and a schema disagree, the schema wins and this file is a bug.

export type Paise = number; // integer >= 0 unless noted
export type GstRateBp = number; // integer 0..10000
export type Uuid = string;
export type Timestamp = string; // UTC ISO-8601
export type BusinessDate = string; // YYYY-MM-DD, tenant-local
export type PhoneE164 = string;
export type Currency = 'INR';
export type Role = 'owner' | 'manager' | 'cashier' | 'chef' | 'delivery' | 'customer' | 'system';
export type SessionName = 'breakfast' | 'lunch' | 'snacks' | 'dinner';
/** 'dine_in' is the bill of a table (add-on); only dine-in.mjs creates it. */
export type OrderType = 'delivery' | 'takeaway' | 'dine_in';
export type Channel = 'web' | 'whatsapp' | 'telegram' | 'counter' | 'phone' | 'android_app';
export type PaymentMethod = 'cash' | 'upi' | 'online';
export type PaymentMode = 'cash_on_delivery' | 'upi_on_delivery' | 'online_now' | 'pay_at_counter';

export type OrderState =
  | 'placed' | 'scheduled_pending_acceptance' | 'scheduled' | 'accepted'
  | 'preparing' | 'ready' | 'out_for_delivery' | 'delivery_failed' | 'returned'
  | 'delivered' | 'picked_up' | 'rejected' | 'cancelled' | 'void' | 'no_show';

export type PaymentState =
  | 'unpaid' | 'payment_pending' | 'partially_paid' | 'paid'
  | 'refund_pending' | 'partially_refunded' | 'refunded' | 'refund_failed' | 'void';

export type ErrorCode =
  | 'VALIDATION_ERROR' | 'UNAUTHENTICATED' | 'FORBIDDEN_SCOPE' | 'TENANT_MISMATCH'
  | 'CHOICE_REQUIRED' | 'APPROVAL_NEEDED' | 'APPROVAL_INVALID' | 'COUPON_INVALID' | 'ORDERS_PAUSED'
  | 'MODULE_DISABLED' | 'NOT_FOUND' | 'STATE_CONFLICT' | 'OUT_OF_STOCK'
  | 'OUTSIDE_DELIVERY_AREA' | 'MIN_ORDER_NOT_MET' | 'SESSION_CLOSED' | 'SLOT_FULL'
  | 'SLOT_CLOSED' | 'PRICE_CHANGED' | 'PRINTER_UNAVAILABLE' | 'PAYMENT_FAILED'
  | 'UPSTREAM_UNAVAILABLE' | 'RATE_LIMITED' | 'ACTIVATION_CODE_INVALID'
  | 'ACTIVATION_CODE_EXPIRED' | 'ACTIVATION_CODE_USED' | 'ACTIVATION_CODE_REVOKED'
  | 'DEVICE_REVOKED' | 'SUBSCRIPTION_SUSPENDED' | 'IDEMPOTENCY_CONFLICT'
  | 'IDEMPOTENCY_IN_PROGRESS' | 'CONFIRMATION_REQUIRED' | 'CONFIRMATION_EXPIRED'
  | 'CONFIRMATION_MISMATCH' | 'DISCOUNT_EXCEEDS_SUBTOTAL' | 'DISCOUNT_CAP_EXCEEDED'
  | 'REFUND_EXCEEDS_PAID' | 'REFUND_EXCEEDS_LINE' | 'OTP_REQUIRED' | 'OTP_INVALID'
  | 'INTERNAL';

export interface ApiErrorDetails {
  // Closed field set (error.schema.json): no free-form cost echo.
  current_state?: OrderState;
  field?: string;
  nearest_slots?: Array<{ slot_id: string; start_at: Timestamp }>;
  fresh_quote?: { quote_id: string; grand_total_paise: Paise; quote_expires_at: Timestamp };
  minimum_order_paise?: Paise;
  merchandise_total_paise?: Paise;
  radius_km?: number;
  retry_after_seconds?: number;
}
export interface ApiError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: ApiErrorDetails;
}
export type Envelope<T> =
  | { ok: true; request_id: Uuid; data: T }
  | { ok: false; request_id: Uuid; error: ApiError };

export interface PaginationRequest { cursor?: string | null; limit?: number }
export interface Page { next_cursor: string | null; has_more: boolean; limit: number }

export interface CartLineInput {
  item_id: string;
  variant_id?: string | null;
  addon_ids?: string[];
  qty: number;
  note?: string | null;
}
export interface QuotedLine {
  item_id: string; name: string; variant_name: string | null;
  qty: number; unit_price_paise: Paise; gst_rate_bp: GstRateBp; hsn_sac: string | null;
  line_gross_before_discount_paise: Paise; discount_paise: Paise;
  taxable_paise: Paise; tax_paise: Paise;
  cgst_paise: Paise; sgst_paise: Paise; igst_paise: Paise;
  line_total_paise: Paise;
}
export interface MoneyTotals {
  currency: Currency;
  subtotal_before_discount_paise: Paise; discount_paise: Paise;
  merchandise_total_paise: Paise; delivery_total_paise: Paise;
  taxable_total_paise: Paise; tax_total_paise: Paise;
  cgst_total_paise: Paise; sgst_total_paise: Paise; igst_total_paise: Paise;
  grand_total_paise: Paise;
}
export interface AddressInput {
  address_text: string; landmark?: string | null;
  latitude?: number | null; longitude?: number | null; saved_address_id?: string | null;
}
export interface ScheduleInput { slot_id: string; scheduled_for: Timestamp }
export interface DiscountInput {
  amount_paise?: Paise | null; percent_bp?: number | null; reason: string;
}

// ---- redeem_activation_code (pre-auth) ----
export interface PublicBundle {
  tenant_display_name: string; description: string | null;
  branding: { logo_url: string | null; primary_color: string; web_slug: string };
  default_language: 'te' | 'en'; languages_enabled: Array<'te' | 'en'>;
  currency: Currency; timezone: string; modules_enabled: string[];
  config_version: number; demo_mode: boolean;
  // No GSTIN / printer / staff / cost / order fields — by schema.
}
export interface RedeemActivationCodeRequest {
  // 30-symbol no-lookalike alphabet, groups of 4, checksum last char.
  code: string; device_installation_id: string; idempotency_key: string;
  platform: 'android' | 'web' | 'ios'; app_version?: string | null;
}
export interface RedeemActivationCodeResponse {
  code_type: 'owner' | 'staff' | 'restaurant' | 'demo';
  bundle: PublicBundle;
  pending_activation_token?: string | null;
  demo_session_token?: string | null;
  expires_at: Timestamp;
  next_step: 'otp_login' | 'demo_browse';
  staff_role_preview?: 'manager' | 'cashier' | 'chef' | 'delivery' | null;
  branch_name_preview?: string | null;
}

// ---- get_tenant_config ----
export interface BranchPublicConfig {
  branch_id: string; name: string; address?: string | null; phone?: string | null;
  sessions: Array<{ name: SessionName; enabled: boolean; days: string[]; start?: string | null; end?: string | null }>;
  order_types: { home_delivery: boolean; takeaway: boolean };
  delivery: {
    radius_km: number; minimum_order_paise: Paise; free_above_paise: Paise | null;
    bands: Array<{ max_distance_km: number; charge_paise: Paise }>;
  };
  scheduled_orders: {
    enabled: boolean; slot_duration_minutes: number; advance_window_days: number;
    cutoff_minutes_before_slot: number; max_orders_per_slot: number;
    kitchen_release_lead_minutes: number;
  };
}
export interface GetTenantConfigRequest { known_config_version?: number | null; branch_id?: string | null }
export interface GetTenantConfigResponse {
  config_version: number; not_modified: boolean;
  subscription_status: 'trial' | 'active' | 'grace' | 'suspended';
  bundle?: PublicBundle | null;
  branches: BranchPublicConfig[];
  payments: {
    cash_on_delivery: boolean; upi_on_delivery: boolean; online_payment: boolean;
    gst_enabled: boolean; prices_include_tax: boolean;
  };
  // No owner_view/GSTIN in the staff schema — see GetTenantConfigOwner*.
}
// ---- get_tenant_config_owner (owner only) ----
export interface GetTenantConfigOwnerRequest {
  known_config_version?: number | null; branch_id?: string | null;
}
export interface GetTenantConfigOwnerResponse {
  config_version: number; not_modified: boolean;
  owner_view: {
    branch_gstins: Array<{ branch_id: string; gstin: string | null }>;
    discount_policy: { manager_max_percent_bp: number; manager_max_paise: Paise | null };
  } | null; // null only when not_modified
}

// ---- menu_browse (guest) ----
export interface MenuBrowseRequest {
  branch_id?: string | null; session?: SessionName | null;
  category_id?: string | null; veg_only?: boolean; pagination?: PaginationRequest;
}
export interface MenuItem {
  item_id: string; name: string; description: string | null; veg: boolean;
  sessions: SessionName[]; price_paise: Paise; gst_rate_bp: GstRateBp; available: boolean;
  variants: Array<{ variant_id: string; name: string; price_paise: Paise; available: boolean }>;
  addons: Array<{ addon_id: string; name: string; price_paise: Paise; available: boolean }>;
  image_url?: string | null;
  // Selling price only — no cost fields exist.
}
export interface MenuBrowseResponse {
  session?: SessionName | null; session_open: boolean;
  categories: Array<{ category_id: string; name: string; items: MenuItem[] }>;
  page: Page;
}

// ---- cart_quote ----
export interface CartQuoteRequest {
  branch_id?: string | null; order_type: OrderType; lines: CartLineInput[];
  address?: AddressInput | null; schedule?: ScheduleInput | null;
  discount?: DiscountInput | null;
}
export interface CartQuoteResponse {
  quote_id: string; quote_expires_at: Timestamp;
  branch_id: string; order_type: OrderType; lines: QuotedLine[];
  delivery?: {
    charge_paise: Paise; list_charge_paise: Paise; free_delivery_applied: boolean;
    distance_km: number; gst_rate_bp: GstRateBp; taxable_paise: Paise; tax_paise: Paise;
    cgst_paise: Paise; sgst_paise: Paise; igst_paise: Paise; total_paise: Paise;
  } | null;
  totals: MoneyTotals;
  gst_enabled: boolean; prices_include_tax: boolean;
  supply_type: 'intra_state' | 'inter_state';
  eta_minutes?: number | null; schedule?: ScheduleInput | null;
  free_delivery_gap_paise?: Paise | null;
}

// ---- order_place ----
export interface OrderPlaceRequest {
  idempotency_key: string; quote_id?: string | null;
  branch_id?: string | null; order_type: OrderType; channel: Channel;
  lines: CartLineInput[];
  customer: { name?: string | null; phone: PhoneE164 };
  address?: AddressInput | null; schedule?: ScheduleInput | null;
  payment_mode: PaymentMode; discount?: DiscountInput | null;
  confirmation_token?: string | null;
}
export interface OrderPlaceResponse {
  order_id: string; order_number: string; branch_id: string;
  state: OrderState; payment_state: PaymentState;
  order_type: OrderType; channel: Channel;
  lines: QuotedLine[]; totals: MoneyTotals; collect_amount_paise: Paise;
  scheduled_for?: Timestamp | null; slot_id?: string | null; prep_start?: Timestamp | null;
  eta_minutes?: number | null; placed_at: Timestamp;
}

// ---- order_accept ----
export interface OrderAcceptRequest {
  order_id: string; idempotency_key: string;
  eta_minutes?: number | null; branch_id?: string | null;
}
export interface OrderAcceptResponse {
  order_id: string; state: OrderState; payment_state: PaymentState;
  accepted_at?: Timestamp | null; eta_minutes?: number | null;
  invoice_number?: string | null; kot_queued: boolean;
}

// ---- order_status (role views) ----
export interface OrderStatusRequest { order_id: string }
interface OrderStatusBase {
  order_id: string; order_number: string; state: OrderState;
  order_type: OrderType; placed_at: Timestamp;
  scheduled_for?: Timestamp | null; eta_minutes?: number | null;
  status_history: Array<{ state: OrderState; at: Timestamp }>;
}
export interface OrderStatusFull extends OrderStatusBase {
  view: 'full'; payment_state: PaymentState;
  lines: QuotedLine[]; totals: MoneyTotals; collect_amount_paise: Paise;
  customer_name?: string | null; delivery_address?: string | null;
}
export interface OrderStatusChef extends OrderStatusBase {
  view: 'chef';
  items: Array<{ name: string; variant_name?: string | null; qty: number; note?: string | null }>;
  // Price-free AND payment-free by schema (no payment_state field).
}
export interface OrderStatusDelivery extends OrderStatusBase {
  view: 'delivery'; payment_state: PaymentState; delivery_address: string;
  customer_phone?: PhoneE164 | null;
  items_count: number; collect_amount_paise: Paise;
  // Address + phone + collect + state only; no customer name.
}
export type OrderStatusResponse = OrderStatusFull | OrderStatusChef | OrderStatusDelivery;

// ---- get_available_slots ----
export interface GetAvailableSlotsRequest {
  branch_id?: string | null; date: BusinessDate; order_type: OrderType;
  session?: SessionName | null;
}
export interface Slot {
  slot_id: string; start_at: Timestamp; end_at: Timestamp;
  session?: SessionName | null;
  capacity_orders: number; booked_orders: number; remaining_orders: number;
  bookable: boolean;
  unavailable_reason?: 'full' | 'cutoff_passed' | 'blackout' | 'session_closed' | null;
}
export interface GetAvailableSlotsResponse {
  date: BusinessDate; timezone: string; branch_id: string;
  closed_reason?: 'blackout' | 'beyond_advance_window' | 'branch_closed' | 'session_closed' | null;
  slots: Slot[];
}

// ---- kot_list (price-free) ----
export interface KotListRequest {
  branch_id?: string | null;
  states?: Array<'accepted' | 'preparing' | 'ready'>;
  pagination?: PaginationRequest;
}
export interface KotOrder {
  order_id: string; order_number: string;
  state: 'accepted' | 'preparing' | 'ready';
  order_type: OrderType; channel: Channel;
  accepted_at?: Timestamp | null; prep_start?: Timestamp | null;
  scheduled_for?: Timestamp | null; kot_printed: boolean;
  items: Array<{
    name: string; variant_name?: string | null; qty: number;
    addons: string[]; note?: string | null;
  }>;
  // No money/customer/payment fields — by schema.
}
export interface KotListResponse { orders: KotOrder[]; page: Page }

// ---- delivery_assigned_list (address + collect only) ----
export interface DeliveryAssignedListRequest {
  branch_id?: string | null;
  states?: Array<'ready' | 'out_for_delivery' | 'delivery_failed'>;
  pagination?: PaginationRequest;
}
export interface DeliveryAssignedOrder {
  order_id: string; order_number: string;
  // delivery_failed keeps access (retry/return); ends at delivered/returned.
  state: 'ready' | 'out_for_delivery' | 'delivery_failed';
  delivery_address: string;
  customer_phone?: PhoneE164 | null;
  items_count: number; collect_amount_paise: Paise;
  payment_state: PaymentState; scheduled_for?: Timestamp | null;
  eta_minutes?: number | null;
}
export interface DeliveryAssignedListResponse { orders: DeliveryAssignedOrder[]; page: Page }

// ---- daily_sales (owner-only) ----
export interface DailySalesRequest { branch_id?: string | null; business_date: BusinessDate }
export interface DailySalesResponse {
  business_date: BusinessDate; branch_id?: string | null; currency: Currency;
  orders_total: number; orders_delivered: number;
  orders_cancelled: number; orders_rejected: number;
  gross_sales_paise: Paise; discount_total_paise: Paise;
  taxable_total_paise: Paise; cgst_total_paise: Paise; sgst_total_paise: Paise;
  igst_total_paise: Paise; delivery_charges_paise: Paise;
  refunds_total_paise: Paise; net_sales_paise: Paise;
  collections: {
    cash_paise: Paise; upi_paise: Paise; online_paise: Paise;
    outstanding_cod_paise: Paise;
  };
  by_channel: Array<{ channel: Channel; orders: number; net_sales_paise: Paise }>;
  by_session: Array<{ session: SessionName; orders: number; net_sales_paise: Paise }>;
  top_items: Array<{ item_id: string; name: string; qty: number; net_sales_paise: Paise }>;
  cost?: { food_cost_paise: Paise; gross_margin_paise: Paise; note?: string } | null;
  // Cost/margin exist ONLY in this owner-only schema. Staff report variants
  // must be separate schemas without these fields.
}

// ---- order_reject ----
export interface OrderRejectRequest {
  order_id: string; idempotency_key: string; reason: string;
  branch_id?: string | null;
}
export interface OrderRejectResponse {
  order_id: string; state: OrderState; payment_state: PaymentState;
  rejected_at?: Timestamp | null; customer_notified: boolean;
}

// ---- order_cancel_request ----
export interface OrderCancelRequestRequest {
  order_id: string; idempotency_key: string; reason?: string | null;
  confirmation_token?: string | null; branch_id?: string | null;
}
export interface OrderCancelRequestResponse {
  order_id: string; state: OrderState; payment_state: PaymentState;
  cancel_status: 'cancelled' | 'pending_owner_approval';
  refund_amount_paise?: Paise | null; credit_note_number?: string | null;
  customer_notified: boolean;
}

// ---- order_kitchen_update (chef-safe: price/payment-free response) ----
export interface OrderKitchenUpdateRequest {
  order_id: string; idempotency_key: string;
  to_state: 'preparing' | 'ready'; branch_id?: string | null;
}
export interface OrderKitchenUpdateResponse {
  order_id: string; state: OrderState; updated_at: Timestamp;
}

// ---- order_assign_delivery ----
export interface OrderAssignDeliveryRequest {
  order_id: string; idempotency_key: string;
  delivery_membership_id: string; branch_id?: string | null;
}
export interface OrderAssignDeliveryResponse {
  order_id: string; state: OrderState;
  assigned_delivery_membership_id: string; assigned_at: Timestamp;
}

// ---- order_delivery_update ----
export interface OrderDeliveryUpdateRequest {
  order_id: string; idempotency_key: string;
  to_state: 'out_for_delivery' | 'delivered' | 'delivery_failed' | 'returned';
  reason?: string | null; // mandatory for delivery_failed (server-enforced)
  branch_id?: string | null;
}
export interface OrderDeliveryUpdateResponse {
  order_id: string; state: OrderState;
  collect_amount_paise: Paise; updated_at: Timestamp;
  // No customer name / line prices / totals.
}

// ---- payment_record (cash/UPI collection; online is callback-only) ----
export interface PaymentRecordRequest {
  order_id: string; idempotency_key: string;
  method: 'cash' | 'upi'; amount_paise: Paise; branch_id?: string | null;
}
export interface PaymentRecordResponse {
  payment_id: string; order_id: string; payment_state: PaymentState;
  amount_recorded_paise: Paise; amount_paid_total_paise: Paise;
  collect_amount_paise: Paise; recorded_at: Timestamp;
}

// ---- menu_item_create / menu_item_update / menu_item_availability_set ----
export interface MenuItemCreateRequest {
  idempotency_key: string; name: string; description?: string | null;
  veg: boolean; price_paise: Paise; gst_rate_bp: GstRateBp;
  hsn_sac?: string | null; category_id?: string | null;
  sessions: SessionName[]; available?: boolean;
  confirmation_token?: string | null;
  // Selling price only — no bought-price/cost field exists.
}
export interface MenuItemSummary {
  item_id: string; name: string; price_paise: Paise;
  gst_rate_bp: GstRateBp; available: boolean; config_version: number;
}
export type MenuItemCreateResponse = MenuItemSummary;
export interface MenuItemUpdateRequest {
  item_id: string; idempotency_key: string; name?: string;
  description?: string | null; veg?: boolean; price_paise?: Paise;
  gst_rate_bp?: GstRateBp; hsn_sac?: string | null;
  category_id?: string | null; sessions?: SessionName[];
  archived?: boolean; confirmation_token?: string | null;
}
export type MenuItemUpdateResponse = MenuItemSummary;
export interface MenuItemAvailabilitySetRequest {
  item_id: string; idempotency_key: string; available: boolean;
  branch_id?: string | null;
}
export interface MenuItemAvailabilitySetResponse {
  item_id: string; available: boolean; updated_at: Timestamp;
  // Price-free (chef-safe).
}

// ---- create_staff_invite (invite_role can never be owner) ----
export interface CreateStaffInviteRequest {
  idempotency_key: string;
  invite_role: 'manager' | 'cashier' | 'chef' | 'delivery';
  branch_id: string; invited_phone?: PhoneE164 | null;
  expires_in_hours?: number;
}
export interface CreateStaffInviteResponse {
  invite_id: string; code_type: 'staff_invite';
  invite_role: 'manager' | 'cashier' | 'chef' | 'delivery';
  branch_id: string; code_once: string; expires_at: Timestamp;
  // code_once shown exactly once; stored only as HMAC+prefix; never log.
}

// ---- order_queue (counter staff; cost-free) ----
export interface OrderQueueRequest {
  branch_id?: string | null; states?: OrderState[];
  pagination?: PaginationRequest;
}
export interface OrderQueueItem {
  order_id: string; order_number: string; state: OrderState;
  payment_state: PaymentState; order_type: OrderType; channel: Channel;
  placed_at: Timestamp; scheduled_for?: Timestamp | null;
  eta_minutes?: number | null; items_count: number;
  grand_total_paise: Paise; collect_amount_paise: Paise;
  customer_name?: string | null; customer_phone?: PhoneE164 | null;
}
export interface OrderQueueResponse { orders: OrderQueueItem[]; page: Page }

// ---- tenant config (config.schema.json, abridged mirror) ----
export interface TenantConfig {
  schema_version: 1;
  tenant: {
    tenant_id: string; display_name: string; description?: string | null;
    country: 'IN'; currency: Currency; timezone: string;
    default_language: 'te' | 'en'; languages_enabled: Array<'te' | 'en'>;
    voice_ordering_enabled: boolean;
  };
  branding: {
    logo_url?: string | null; primary_color: string; web_slug: string;
    custom_domain?: string | null;
  };
  plan: { tier: 'basic' | 'standard' | 'premium'; trial: boolean; addons: string[] };
  connectivity: { mode: 'both' | 'online_only' | 'offline' };
  channels: {
    whatsapp: { mode: 'shared_plotfarms' | 'own_number' | 'both'; own_number?: string | null; shared_number_routing_code?: string | null };
    telegram: { enabled: boolean; routing_code?: string | null };
    web_ordering: { enabled: boolean; guest_browse: true; customer_otp_login: true };
  };
  branches: Array<{
    branch_id: string; name: string; address?: string | null; phone?: string | null;
    state_code: string;
    gst: {
      enabled: boolean; scheme: 'regular' | 'composition'; gstin: string | null;
      prices_include_tax: boolean; delivery_rate_bp: GstRateBp;
      invoice_series_prefix?: string | null;
    };
    sessions: Array<{ name: SessionName; enabled: boolean; days: string[]; start?: string | null; end?: string | null }>;
    order_types: { home_delivery: boolean; takeaway: boolean; dine_in: boolean };
    delivery: {
      radius_km: number; minimum_order_paise: Paise; free_above_paise: Paise | null;
      bands: Array<{ max_distance_km: number; charge_paise: Paise }>;
      outside_area_message_key: string;
    };
    order_acceptance: {
      mode: 'staff' | 'auto'; accept_time_limit_minutes: number;
      on_timeout: 'escalate_to_owner' | 'auto_reject';
    };
    cancellation: {
      free_cancel_window_minutes: number;
      scheduled_free_cancel_until_minutes_before_slot: number;
      after_kitchen_start: 'owner_approval_for_refund';
    };
    scheduled_orders: {
      enabled: boolean; slot_duration_minutes: number; advance_window_days: number;
      cutoff_minutes_before_slot: number; max_orders_per_slot: number;
      kitchen_release_lead_minutes: number; accept_at_booking: true;
      price_at_booking_honoured: true; session_wise_availability: boolean;
      blackout_dates: BusinessDate[];
      payment_timing: 'pay_now' | 'on_delivery_pickup' | 'either';
    };
    printers: {
      kitchen_kot: { transport: 'bluetooth' | 'usb' | 'wifi_lan'; paper_mm: 58 | 80; prices_on_kot: false };
      counter_bill: { transport: 'bluetooth' | 'usb' | 'wifi_lan'; paper_mm: 58 | 80 };
    };
  }>;
  payments: {
    cash_on_delivery: boolean; upi_on_delivery: boolean; online_payment: boolean;
    discount_policy: {
      manager_max_percent_bp: number; manager_max_paise: Paise | null;
      owner_max_percent_bp: number;
    };
  };
  modules: {
    inventory: boolean; purchase_orders: boolean; employee_management: boolean;
    table_reservations: boolean; dine_in: boolean; coupons_loyalty: boolean;
    recipe_bom_food_cost: boolean;
  };
  roles: {
    enabled: Array<'owner' | 'manager' | 'cashier' | 'chef' | 'delivery'>;
    bought_price_visible_to: Array<'owner'>;
    kot_prices_visible_to: [];
  };
  activation: {
    code_entry_enabled: boolean; qr_scan_enabled: boolean;
    require_otp_after_code: true; owner_code_expiry_days: number;
    staff_invite_expiry_hours: number; allow_restaurant_code_reuse: boolean;
    demo_mode: boolean;
  };
  ai_agent?: Record<string, boolean>;
}
