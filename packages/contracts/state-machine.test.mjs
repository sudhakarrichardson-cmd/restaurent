// Tests for state-machines.mjs. Run: node --test state-machine.test.mjs
// Maps to design §6.3 boundary cases (see docs/state-machines/state-machines.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canTransition, transition, isTerminal, MACHINES } from './state-machines.mjs';

const ok = (m, from, to, ctx) => assert.equal(canTransition(m, from, to, ctx).ok, true, `${m} ${from}->${to}`);
const no = (m, from, to, ctx, code = 'STATE_CONFLICT') => {
  const r = canTransition(m, from, to, ctx);
  assert.equal(r.ok, false, `${m} ${from}->${to} should fail`);
  assert.equal(r.code, code);
  assert.equal(r.current_state, from);
};

test('order happy path ASAP delivery', () => {
  ok('order', 'placed', 'accepted', { actor: 'cashier' });
  ok('order', 'accepted', 'preparing', { actor: 'chef' });
  ok('order', 'preparing', 'ready', { actor: 'chef' });
  ok('order', 'ready', 'out_for_delivery', { actor: 'delivery', order_type: 'delivery' });
  ok('order', 'out_for_delivery', 'delivered', { actor: 'delivery', order_type: 'delivery' });
  assert.equal(isTerminal('order', 'delivered'), true);
});

test('order happy path scheduled takeaway (accept at booking, release later)', () => {
  ok('order', 'scheduled_pending_acceptance', 'scheduled', { actor: 'cashier' });
  ok('scheduled', 'slot_reserved', 'confirmed', { actor: 'system' }); // auto-accept config
  ok('order', 'scheduled', 'accepted', { actor: 'system' }); // prep_start auto-release
  ok('scheduled', 'confirmed', 'released', { actor: 'system' });
  ok('order', 'ready', 'picked_up', { actor: 'cashier', order_type: 'takeaway' });
});

test('invalid jumps are STATE_CONFLICT with current state', () => {
  no('order', 'placed', 'preparing', { actor: 'chef' });
  no('order', 'placed', 'delivered', { actor: 'delivery' });
  no('order', 'delivered', 'preparing', { actor: 'chef' });
  no('order', 'cancelled', 'accepted', { actor: 'cashier' });
  no('order', 'scheduled', 'preparing', { actor: 'chef' }); // must release to accepted first
  no('order', 'scheduled_pending_acceptance', 'accepted', { actor: 'system' }); // unaccepted never auto-releases
  no('payment', 'unpaid', 'refunded', { actor: 'system' });
  no('reservation', 'seated', 'cancelled', { actor: 'cashier' });
});

test('state-idempotent repeats succeed', () => {
  const r = canTransition('order', 'accepted', 'accepted', { actor: 'cashier' });
  assert.equal(r.ok, true);
  assert.equal(r.idempotent_repeat, true);
  ok('order', 'delivered', 'delivered', { actor: 'delivery' });
});

test('actor restrictions: chef cannot accept/cancel, customer cannot prepare', () => {
  no('order', 'placed', 'accepted', { actor: 'chef' }, 'FORBIDDEN_SCOPE');
  no('order', 'accepted', 'preparing', { actor: 'customer' }, 'FORBIDDEN_SCOPE');
  no('order', 'preparing', 'cancelled', { actor: 'manager', reason: 'x' }, 'FORBIDDEN_SCOPE');
  ok('order', 'preparing', 'cancelled', { actor: 'owner', reason: 'customer request' });
  no('order', 'ready', 'cancelled', { actor: 'cashier' }, 'FORBIDDEN_SCOPE');
});

test('reason mandatory: rejected, delivery_failed, void', () => {
  no('order', 'placed', 'rejected', { actor: 'cashier' }, 'VALIDATION_ERROR');
  ok('order', 'placed', 'rejected', { actor: 'cashier', reason: 'kitchen closed' });
  no('order', 'out_for_delivery', 'delivery_failed', { actor: 'delivery' }, 'VALIDATION_ERROR');
  ok('order', 'out_for_delivery', 'delivery_failed', { actor: 'delivery', reason: 'phone unreachable' });
  no('order', 'placed', 'void', { actor: 'manager' }, 'VALIDATION_ERROR');
  ok('order', 'placed', 'void', { actor: 'manager', reason: 'duplicate counter entry' });
  no('order', 'placed', 'void', { actor: 'cashier', reason: 'x' }, 'FORBIDDEN_SCOPE');
});

test('order-type guards', () => {
  no('order', 'ready', 'out_for_delivery', { actor: 'delivery', order_type: 'takeaway' });
  no('order', 'ready', 'picked_up', { actor: 'cashier', order_type: 'delivery' });
  no('order', 'out_for_delivery', 'delivered', { actor: 'delivery', order_type: 'takeaway' });
});

test('accepted -> ready skip-preparing allowed; ready -> cancelled owner only', () => {
  ok('order', 'accepted', 'ready', { actor: 'chef' });
  ok('order', 'ready', 'cancelled', { actor: 'owner' });
});

test('customer cancel window and kitchen-started guards', () => {
  ok('order', 'placed', 'cancelled', { actor: 'customer', within_cancel_window: true });
  no('order', 'accepted', 'cancelled', { actor: 'customer', within_cancel_window: false });
  no('order', 'accepted', 'cancelled', { actor: 'customer', within_cancel_window: true, kitchen_started: true });
  no('order', 'accepted', 'cancelled', { actor: 'cashier', kitchen_started: true }, 'FORBIDDEN_SCOPE');
  ok('order', 'accepted', 'cancelled', { actor: 'cashier', kitchen_started: true, owner_approved: true });
});

test('delivery_failed retry / returned / re-dispatch / cancel', () => {
  ok('order', 'delivery_failed', 'out_for_delivery', { actor: 'delivery' });
  ok('order', 'delivery_failed', 'delivered', { actor: 'delivery', order_type: 'delivery' });
  ok('order', 'delivery_failed', 'returned', { actor: 'delivery' });
  ok('order', 'returned', 'out_for_delivery', { actor: 'cashier' });
  ok('order', 'returned', 'cancelled', { actor: 'manager' });
  no('order', 'returned', 'cancelled', { actor: 'cashier' }, 'FORBIDDEN_SCOPE');
});

test('delivery actor must be assignee', () => {
  no('order', 'out_for_delivery', 'delivered',
    { actor: 'delivery', actor_id: 'd2', assigned_delivery_id: 'd1', order_type: 'delivery' }, 'FORBIDDEN_SCOPE');
  ok('order', 'out_for_delivery', 'delivered',
    { actor: 'delivery', actor_id: 'd1', assigned_delivery_id: 'd1', order_type: 'delivery' });
});

test('no_show from scheduled and ready takeaway', () => {
  ok('order', 'scheduled', 'no_show', { actor: 'system' });
  ok('order', 'ready', 'no_show', { actor: 'cashier', order_type: 'takeaway' });
  assert.equal(isTerminal('order', 'no_show'), true);
});

test('payment: COD delivered-unpaid then collect (order/payment independent)', () => {
  // Order may reach delivered while payment is unpaid (COD); collecting
  // afterwards is a payment transition only.
  ok('payment', 'unpaid', 'paid', { actor: 'delivery', amount_paid_paise: 42600, amount_due_paise: 42600 });
  ok('payment', 'unpaid', 'partially_paid', { actor: 'delivery', amount_paid_paise: 20000, amount_due_paise: 42600 });
  ok('payment', 'partially_paid', 'paid', { actor: 'cashier', amount_paid_paise: 42600, amount_due_paise: 42600 });
});

test('payment amount guards: split cash+UPI, partial bounds', () => {
  no('payment', 'unpaid', 'paid', { actor: 'cashier', amount_paid_paise: 100, amount_due_paise: 42600 });
  no('payment', 'unpaid', 'partially_paid', { actor: 'cashier', amount_paid_paise: 42600, amount_due_paise: 42600 });
  no('payment', 'unpaid', 'partially_paid', { actor: 'cashier', amount_paid_paise: 0, amount_due_paise: 42600 });
});

test('payment: online pending, failure back to unpaid, callback-only paid', () => {
  ok('payment', 'unpaid', 'payment_pending', { actor: 'customer' });
  ok('payment', 'payment_pending', 'paid', { actor: 'system' });
  ok('payment', 'payment_pending', 'unpaid', { actor: 'system' }); // failed/expired attempt
  no('payment', 'payment_pending', 'paid', { actor: 'customer' }, 'FORBIDDEN_SCOPE'); // unverified claim
});

test('payment: refund flow incl. partial and failure retry', () => {
  ok('payment', 'paid', 'refund_pending', { actor: 'system' }); // auto-refund on reject
  ok('payment', 'refund_pending', 'partially_refunded', { actor: 'system' });
  ok('payment', 'partially_refunded', 'refund_pending', { actor: 'owner' }); // second partial
  ok('payment', 'refund_pending', 'refunded', { actor: 'system' });
  ok('payment', 'refund_pending', 'refund_failed', { actor: 'system' });
  ok('payment', 'refund_failed', 'refund_pending', { actor: 'manager' });
  no('payment', 'refunded', 'refund_pending', { actor: 'owner' });
  no('payment', 'paid', 'refund_pending',
    { actor: 'owner', refund_amount_paise: 50000, amount_paid_paise: 42600 }, 'REFUND_EXCEEDS_PAID');
});

test('payment void for cancelled unpaid order', () => {
  ok('payment', 'unpaid', 'void', { actor: 'system' });
  no('payment', 'paid', 'void', { actor: 'owner' }); // paid must refund, never void
});

test('scheduled: unaccepted at prep_start expires, never releases', () => {
  ok('scheduled', 'slot_reserved', 'expired_unaccepted', { actor: 'system' });
  no('scheduled', 'slot_reserved', 'released', { actor: 'system' });
  no('scheduled', 'confirmed', 'expired_unaccepted', { actor: 'system' });
  ok('scheduled', 'released', 'completed', { actor: 'system' });
});

test('reservation lifecycle incl. counter-proposal and no-show', () => {
  ok('reservation', 'requested', 'confirmed', { actor: 'cashier' });
  ok('reservation', 'requested', 'counter_proposed', { actor: 'cashier' });
  ok('reservation', 'counter_proposed', 'confirmed', { actor: 'customer' });
  ok('reservation', 'confirmed', 'seated', { actor: 'cashier' });
  ok('reservation', 'seated', 'completed', { actor: 'system' });
  ok('reservation', 'confirmed', 'no_show', { actor: 'system' });
  ok('reservation', 'requested', 'expired', { actor: 'system' });
  no('reservation', 'requested', 'seated', { actor: 'cashier' });
  no('reservation', 'confirmed', 'completed', { actor: 'cashier' }); // must seat first
});

test('transition() throws typed error; unknown names rejected', () => {
  assert.equal(transition('order', 'placed', 'accepted', { actor: 'cashier' }), 'accepted');
  assert.throws(() => transition('order', 'placed', 'ready', { actor: 'chef' }),
    (e) => e.code === 'STATE_CONFLICT' && e.details.current_state === 'placed');
  assert.throws(() => canTransition('order', 'bogus', 'accepted'), (e) => e.code === 'VALIDATION_ERROR');
  assert.throws(() => canTransition('bogus', 'placed', 'accepted'), (e) => e.code === 'VALIDATION_ERROR');
});

test('every state in every machine is reachable or initial, tables consistent', () => {
  const initials = { order: ['placed', 'scheduled_pending_acceptance'], payment: ['unpaid'], scheduled: ['slot_reserved'], reservation: ['requested'] };
  for (const [name, m] of Object.entries(MACHINES)) {
    const targets = new Set(initials[name]);
    for (const tos of Object.values(m.transitions)) for (const to of Object.keys(tos)) targets.add(to);
    for (const state of m.states) assert.ok(targets.has(state), `${name}.${state} unreachable`);
    for (const [from, tos] of Object.entries(m.transitions)) {
      assert.ok(m.states.includes(from));
      for (const to of Object.keys(tos)) assert.ok(m.states.includes(to), `${name} ${from}->${to} unknown target`);
    }
  }
});
