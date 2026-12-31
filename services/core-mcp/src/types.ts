// Core service types (vertical slice). The runtime is plain ESM (.mjs)
// today; these types pin the HTTP/tool surface so the TypeScript
// migration (ADR 0001) is a rename, and `npm run typecheck` verifies
// them against the contract pack types.
import type { ErrorCode, Role, Uuid } from "../../../packages/contracts/types.js";

export type { ErrorCode, Role, Uuid };

/** Authenticated actor resolved from the signed token — never client input. */
export interface Actor {
  tenantId: Uuid;
  tenantSlug: string | null;
  branchId: Uuid | null;
  actorId: Uuid | null;
  userId: Uuid | null;
  customerId: Uuid | null;
  role: Role | "guest" | "preauth" | "activation";
  phone: string | null;
}

export type ToolName =
  | "get_tenant_config"
  | "get_tenant_config_owner"
  | "menu_browse"
  | "cart_quote"
  | "get_available_slots"
  | "order_place"
  | "order_status"
  | "order_queue"
  | "order_accept"
  | "order_reject"
  | "kot_list"
  | "order_kitchen_update"
  | "order_assign_delivery"
  | "delivery_assigned_list"
  | "order_delivery_update"
  | "payment_record"
  | "order_cancel_request"
  | "menu_item_create"
  | "menu_item_update"
  | "menu_item_availability_set"
  | "daily_sales"
  | "create_staff_invite"
  | "redeem_activation_code"
  | "kitchen_menu"
  | "order_history"
  | "feedback_submit"
  | "feedback_list"
  | "handover_request"
  | "confirm_action"
  | "chat_list"
  | "chat_messages"
  | "chat_reply"
  | "chat_mode";

export interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: { code: ErrorCode | string; message: string; details?: unknown };
}

export interface OtpRequestInput {
  phone: string;
  tenantSlug?: string;
  pending_activation_token?: string;
}

export interface OtpVerifyInput extends OtpRequestInput {
  /** Original shape; web/Android send `otp` (Android sends both). */
  code?: string;
  otp?: string;
}

export interface AuthResult {
  token: string;
  expiresAt: string;
  role: string;
  branchId: Uuid | null;
  actorId: Uuid | null;
  customerId: Uuid | null;
}
