// PlotFarms-Restaurent — state machine guards (Phase 0, contract v1).
// Spec: docs/state-machines/state-machines.md (design §14, §18.4 B4/B5).
// Pure functions, no dependencies. The server is the only writer; these
// guards are the shared definition of "legal transition" for Core, app,
// web and agent. An illegal jump is STATE_CONFLICT with the current state.

export class StateError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StateError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------- order ---
// Design §14.1 states + Phase-0 additions from B4: void, no_show, returned.
// Terminal: delivered, picked_up, rejected, cancelled, void, no_show.
// (returned is not terminal: cashier decides retry / cancel / re-deliver.)
export const ORDER_STATES = Object.freeze([
  'placed', 'scheduled_pending_acceptance', 'scheduled', 'accepted',
  'preparing', 'ready', 'out_for_delivery', 'delivery_failed', 'returned',
  'delivered', 'picked_up', 'rejected', 'cancelled', 'void', 'no_show',
]);

// from -> { to: [actors] }  actors: owner|manager|cashier|chef|delivery|
// customer|system. Context guards (windows, approvals, order type) are
// checked in canTransition() on top of this table.
export const ORDER_TRANSITIONS = Object.freeze({
  placed: {
    accepted: ['owner', 'manager', 'cashier', 'system'], // system = auto-accept config
    rejected: ['owner', 'manager', 'cashier', 'system'], // system = accept-timeout auto-reject
    cancelled: ['customer', 'owner', 'manager', 'cashier', 'system'],
    void: ['owner', 'manager'],
  },
  scheduled_pending_acceptance: {
    scheduled: ['owner', 'manager', 'cashier', 'system'], // accept at booking (locked)
    rejected: ['owner', 'manager', 'cashier', 'system'],
    cancelled: ['customer', 'owner', 'manager', 'cashier', 'system'],
    void: ['owner', 'manager'],
  },
  scheduled: {
    accepted: ['system', 'owner', 'manager', 'cashier'], // auto-release at prep_start; manual early release audited
    cancelled: ['customer', 'owner', 'manager', 'cashier', 'system'],
    void: ['owner', 'manager'],
    no_show: ['owner', 'manager', 'cashier', 'system'], // pickup slot passed + grace, unpaid/uncollected
  },
  accepted: {
    preparing: ['chef', 'cashier', 'owner', 'manager'],
    ready: ['chef', 'cashier', 'owner', 'manager'], // skip-preparing allowed (pre-packed item); KOT still printed
    cancelled: ['customer', 'owner', 'manager', 'cashier'],
    void: ['owner', 'manager'],
  },
  preparing: {
    ready: ['chef', 'cashier', 'owner', 'manager'],
    cancelled: ['owner'], // kitchen started: owner approval only (L15)
  },
  ready: {
    out_for_delivery: ['delivery', 'cashier', 'owner', 'manager'],
    picked_up: ['cashier', 'owner', 'manager', 'customer'], // customer = OTP/self-confirm pickup if enabled
    cancelled: ['owner'], // food ready: owner only
    no_show: ['owner', 'manager', 'cashier', 'system'], // takeaway not collected after grace
  },
  out_for_delivery: {
    delivered: ['delivery', 'owner', 'manager', 'cashier'],
    delivery_failed: ['delivery', 'owner', 'manager', 'cashier'],
  },
  delivery_failed: {
    out_for_delivery: ['delivery', 'cashier', 'owner', 'manager'], // retry
    delivered: ['delivery', 'owner', 'manager', 'cashier'], // customer reached on retry at door
    returned: ['delivery', 'cashier', 'owner', 'manager'],
    cancelled: ['owner', 'manager', 'cashier'],
  },
  returned: {
    out_for_delivery: ['delivery', 'cashier', 'owner', 'manager'], // re-dispatch
    cancelled: ['owner', 'manager'],
  },
  delivered: {},
  picked_up: {},
  rejected: {},
  cancelled: {},
  void: {},
  no_show: {},
});

// -------------------------------------------------------------- payment ---
// Separate from order state (§14.1). paid covers online/cash/UPI/split;
// the method breakdown lives on payment rows, not in the state name.
// Design names paid_online/paid_cash/paid_upi are kept as `paid_method`
// detail, not states — split cash+UPI (B4) cannot be one of those names.
export const PAYMENT_STATES = Object.freeze([
  'unpaid', 'payment_pending', 'partially_paid', 'paid',
  'refund_pending', 'partially_refunded', 'refunded', 'refund_failed', 'void',
]);

export const PAYMENT_TRANSITIONS = Object.freeze({
  unpaid: {
    payment_pending: ['customer', 'cashier', 'owner', 'manager', 'system'], // online attempt started
    partially_paid: ['customer', 'cashier', 'delivery', 'owner', 'manager', 'system'],
    paid: ['customer', 'cashier', 'delivery', 'owner', 'manager', 'system'],
    void: ['owner', 'manager', 'system'], // order cancelled/rejected unpaid: nothing to collect
  },
  payment_pending: {
    paid: ['system'], // verified provider callback only
    partially_paid: ['system'],
    unpaid: ['system'], // attempt failed/expired; customer may retry or pay COD
    void: ['owner', 'manager', 'system'],
  },
  partially_paid: {
    paid: ['customer', 'cashier', 'delivery', 'owner', 'manager', 'system'],
    payment_pending: ['customer', 'cashier', 'system'], // pay the balance online
    refund_pending: ['owner', 'manager', 'cashier', 'system'],
    void: ['owner'], // only with refund of the paid part recorded separately
  },
  paid: {
    refund_pending: ['owner', 'manager', 'cashier', 'system'], // system = auto-refund on reject/timeout
  },
  refund_pending: {
    refunded: ['system', 'owner', 'manager'], // provider callback, or manual cash/UPI record
    partially_refunded: ['system', 'owner', 'manager'],
    refund_failed: ['system'],
  },
  partially_refunded: {
    refund_pending: ['owner', 'manager', 'cashier'], // a further partial refund
  },
  refund_failed: {
    refund_pending: ['owner', 'manager', 'system'], // retry
  },
  refunded: {},
  void: {},
});

// ------------------------------------------------------------ scheduled ---
// Slot-booking lifecycle. It mirrors the order states while the order is
// still scheduled; it exists so slot capacity has its own auditable
// lifecycle (reserve -> confirm -> release/expire) independent of kitchen
// states after release.
export const SCHEDULED_STATES = Object.freeze([
  'slot_reserved', // = order scheduled_pending_acceptance; capacity held
  'confirmed', //     = order scheduled; accepted at booking
  'released', //      prep_start reached -> order accepted, KOT printed
  'rejected', 'cancelled', 'expired_unaccepted', 'no_show', 'completed',
]);

export const SCHEDULED_TRANSITIONS = Object.freeze({
  slot_reserved: {
    confirmed: ['owner', 'manager', 'cashier', 'system'],
    rejected: ['owner', 'manager', 'cashier', 'system'],
    cancelled: ['customer', 'owner', 'manager', 'cashier', 'system'],
    expired_unaccepted: ['system'], // prep_start reached still unaccepted: escalate, never auto-accept
  },
  confirmed: {
    released: ['system', 'owner', 'manager', 'cashier'],
    cancelled: ['customer', 'owner', 'manager', 'cashier', 'system'],
    no_show: ['owner', 'manager', 'cashier', 'system'],
  },
  released: {
    completed: ['system'], // order reached delivered/picked_up
    cancelled: ['owner'], // after release = kitchen started rules
    no_show: ['owner', 'manager', 'cashier', 'system'],
  },
  rejected: {},
  cancelled: {},
  expired_unaccepted: {},
  no_show: {},
  completed: {},
});

// ----------------------------------------------------------- reservation ---
// Table reservations module (§2.2.10). Module-gated; not in the §18.11 slice
// build, but the contract is fixed now so the module plugs in later.
export const RESERVATION_STATES = Object.freeze([
  'requested', 'confirmed', 'counter_proposed', 'seated', 'completed',
  'rejected', 'cancelled', 'no_show', 'expired',
]);

export const RESERVATION_TRANSITIONS = Object.freeze({
  requested: {
    confirmed: ['owner', 'manager', 'cashier', 'system'], // system = auto-confirm config within capacity
    counter_proposed: ['owner', 'manager', 'cashier'],
    rejected: ['owner', 'manager', 'cashier'],
    cancelled: ['customer', 'owner', 'manager', 'cashier'],
    expired: ['system'], // no staff response within response window
  },
  counter_proposed: {
    confirmed: ['customer', 'owner', 'manager', 'cashier'], // customer accepts the counter time
    cancelled: ['customer', 'owner', 'manager', 'cashier'],
    expired: ['system'], // counter offer not answered in time
  },
  confirmed: {
    seated: ['owner', 'manager', 'cashier'],
    cancelled: ['customer', 'owner', 'manager', 'cashier'],
    no_show: ['owner', 'manager', 'cashier', 'system'], // grace period after slot passed
  },
  seated: {
    completed: ['owner', 'manager', 'cashier', 'system'],
  },
  completed: {},
  rejected: {},
  cancelled: {},
  no_show: {},
  expired: {},
});

export const MACHINES = Object.freeze({
  order: { states: ORDER_STATES, transitions: ORDER_TRANSITIONS },
  payment: { states: PAYMENT_STATES, transitions: PAYMENT_TRANSITIONS },
  scheduled: { states: SCHEDULED_STATES, transitions: SCHEDULED_TRANSITIONS },
  reservation: { states: RESERVATION_STATES, transitions: RESERVATION_TRANSITIONS },
});

export function isTerminal(machine, state) {
  const m = MACHINES[machine];
  if (!m) throw new StateError('VALIDATION_ERROR', `unknown machine ${machine}`);
  return Object.keys(m.transitions[state] ?? {}).length === 0;
}

/**
 * Check a transition. Returns { ok: true } or
 * { ok: false, code, message, current_state } — never throws for a
 * merely-illegal transition, so callers can return STATE_CONFLICT with
 * the current state (§14.2). Throws only for unknown machine/state names.
 *
 * ctx (all optional, checked when present):
 *   actor            role attempting the transition (required for actor check)
 *   order_type       'delivery' | 'takeaway' | 'dine_in' (a table: 'accepted'
 *                    while open, 'picked_up' once paid; dine-in.mjs)
 *   reason           mandatory for rejected / delivery_failed / void
 *   owner_approved   true when owner approved a kitchen-started cancel/refund
 *   within_cancel_window  false blocks customer self-cancel
 *   kitchen_started  true once preparing (or scheduled released)
 *   assigned_delivery_id / actor_id  delivery actor must be the assignee
 *   amount_paid_paise / amount_due_paise  payment amount guards
 */
export function canTransition(machine, from, to, ctx = {}) {
  const m = MACHINES[machine];
  if (!m) throw new StateError('VALIDATION_ERROR', `unknown machine ${machine}`);
  if (!m.states.includes(from)) throw new StateError('VALIDATION_ERROR', `unknown ${machine} state ${from}`);
  if (!m.states.includes(to)) throw new StateError('VALIDATION_ERROR', `unknown ${machine} state ${to}`);

  const deny = (code, message) => ({ ok: false, code, message, current_state: from, machine, from, to });

  // State-idempotent repeat: repeating the transition that already happened
  // (accept on accepted, delivered on delivered) returns current state, ok.
  if (from === to) return { ok: true, idempotent_repeat: true, current_state: from };

  const actors = m.transitions[from]?.[to];
  if (!actors) {
    return deny('STATE_CONFLICT', `${machine} cannot go from ${from} to ${to}`);
  }
  if (ctx.actor !== undefined && !actors.includes(ctx.actor)) {
    return deny('FORBIDDEN_SCOPE', `actor ${ctx.actor} may not move ${machine} ${from} -> ${to}`);
  }

  // Reason-mandatory transitions.
  if (machine === 'order' && ['rejected', 'delivery_failed', 'void'].includes(to)) {
    if (!ctx.reason || String(ctx.reason).trim() === '') {
      return deny('VALIDATION_ERROR', `reason is mandatory for ${to}`);
    }
  }
  if (machine === 'reservation' && to === 'rejected' && ctx.reason_required === true && !ctx.reason) {
    return deny('VALIDATION_ERROR', 'reason is mandatory for rejected reservation');
  }

  // Order-type guards.
  if (machine === 'order' && ctx.order_type !== undefined) {
    if (to === 'out_for_delivery' && ctx.order_type !== 'delivery') {
      return deny('STATE_CONFLICT', 'takeaway order cannot go out_for_delivery');
    }
    if (to === 'picked_up' && ctx.order_type === 'delivery') {
      return deny('STATE_CONFLICT', 'delivery order cannot be picked_up');
    }
    if (to === 'delivered' && ctx.order_type !== 'delivery') {
      return deny('STATE_CONFLICT', 'takeaway order cannot be delivered');
    }
  }

  // Customer self-cancel only inside the free-cancel window; after kitchen
  // start only the owner path exists (table already restricts actors, this
  // covers accepted-but-window-passed and scheduled cut-off passed).
  if ((machine === 'order' || machine === 'scheduled') && to === 'cancelled' && ctx.actor === 'customer') {
    if (ctx.within_cancel_window === false) {
      return deny('STATE_CONFLICT', 'outside free-cancel window; staff/owner approval required');
    }
    if (ctx.kitchen_started === true) {
      return deny('STATE_CONFLICT', 'kitchen started; owner approval required to cancel');
    }
  }
  if (machine === 'order' && to === 'cancelled' && ctx.kitchen_started === true
      && ctx.actor !== 'owner' && ctx.owner_approved !== true) {
    return deny('FORBIDDEN_SCOPE', 'cancel after kitchen start requires owner approval');
  }

  // Delivery actor must be the assignee (when both ids are known).
  if (machine === 'order' && ctx.actor === 'delivery'
      && ctx.assigned_delivery_id !== undefined && ctx.actor_id !== undefined
      && ctx.assigned_delivery_id !== ctx.actor_id) {
    return deny('FORBIDDEN_SCOPE', 'delivery staff may only update their assigned orders');
  }

  // Payment amount guards.
  if (machine === 'payment') {
    if (to === 'paid' && ctx.amount_paid_paise !== undefined && ctx.amount_due_paise !== undefined
        && ctx.amount_paid_paise < ctx.amount_due_paise) {
      return deny('STATE_CONFLICT', 'amount paid is less than amount due; state is partially_paid');
    }
    if (to === 'partially_paid' && ctx.amount_paid_paise !== undefined && ctx.amount_due_paise !== undefined
        && (ctx.amount_paid_paise <= 0 || ctx.amount_paid_paise >= ctx.amount_due_paise)) {
      return deny('STATE_CONFLICT', 'partial payment must be > 0 and < amount due');
    }
    if (to === 'refund_pending' && ctx.refund_amount_paise !== undefined
        && ctx.amount_paid_paise !== undefined && ctx.refund_amount_paise > ctx.amount_paid_paise) {
      return deny('REFUND_EXCEEDS_PAID', 'refund exceeds amount paid');
    }
  }

  return { ok: true, current_state: to };
}

/** Throwing variant for server write paths. Returns the new state. */
export function transition(machine, from, to, ctx = {}) {
  const result = canTransition(machine, from, to, ctx);
  if (!result.ok) {
    throw new StateError(result.code, result.message, { current_state: from, machine, from, to });
  }
  return to;
}
