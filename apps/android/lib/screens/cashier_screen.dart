import 'package:flutter/material.dart';

import '../api/models.dart';
import '../platform/device.dart';
import '../printer/printer_transport.dart';
import '../printer/receipts.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import 'order_actions.dart';

/// Every live order, new ones first, with the next step as the main button.
class CashierScreen extends StatefulWidget {
  const CashierScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<CashierScreen> createState() => _CashierScreenState();
}

class _CashierScreenState extends State<CashierScreen> {
  final _view = GlobalKey<LiveViewState<List<QueueOrder>>>();
  final Set<String> _busy = {};
  Set<String>? _knownNew;

  static const _states = [
    'placed', 'scheduled_pending_acceptance', 'accepted', 'preparing', 'ready',
    'delivery_failed', 'returned', 'out_for_delivery', 'scheduled',
  ];

  Future<List<QueueOrder>> _load() async {
    final orders = await widget.session.api.orderQueue(states: _states);
    int rank(QueueOrder o) => _isNew(o)
        ? 0
        : const {'out_for_delivery': 2, 'scheduled': 3}[o.state] ?? 1;
    // The server sends oldest first; keep that order inside each group.
    return [
      for (var r = 0; r < 4; r++) ...orders.where((o) => rank(o) == r),
    ];
  }

  bool _isNew(QueueOrder o) =>
      o.state == 'placed' || o.state == 'scheduled_pending_acceptance';

  void _onData(List<QueueOrder> orders) {
    final fresh = {for (final o in orders.where(_isNew)) o.orderId};
    if (_knownNew != null && fresh.difference(_knownNew!).isNotEmpty) {
      Device.chime();
    }
    _knownNew = fresh;
  }

  Future<void> _run(QueueOrder o, OrderAction action) async {
    if (!_busy.add(o.orderId)) return;
    setState(() {});
    try {
      final done = await _perform(o, action);
      if (done != null && mounted) showInfo(context, done);
      if (action != OrderAction.printBill && action != OrderAction.printKot) {
        // Refresh also when backed out half way (paid but not handed over).
        await _view.currentState?.refresh();
        await widget.session.kotPrinter.poll();
      }
    } catch (e) {
      if (mounted) showError(context, e);
      await _view.currentState?.refresh();
    } finally {
      _busy.remove(o.orderId);
      if (mounted) setState(() {});
    }
  }

  /// Returns the message to show, or null when the person backed out.
  Future<String?> _perform(QueueOrder o, OrderAction action) async {
    final api = widget.session.api;
    final id = o.orderId, n = 'Order ${o.orderNumber}';
    switch (action) {
      case OrderAction.accept:
        await api.orderAccept(id);
        return '$n accepted.';
      case OrderAction.sendToKitchen:
        await api.orderAccept(id);
        return '$n sent to the kitchen.';
      case OrderAction.reject:
        final reason = await askText(context,
            title: 'Reject $n?',
            label: 'Reason (customer sees this)',
            confirm: 'Reject order');
        if (reason == null) return null;
        await api.orderReject(id, reason);
        return '$n rejected.';
      case OrderAction.cancel:
        final reason = await askText(context,
            title: 'Cancel $n?', label: 'Reason', confirm: 'Cancel order');
        if (reason == null) return null;
        await api.orderCancel(id, reason);
        return '$n cancelled.';
      case OrderAction.startPreparing:
        await api.orderKitchenUpdate(id, 'preparing');
        return '$n is being prepared.';
      case OrderAction.markReady:
        await api.orderKitchenUpdate(id, 'ready');
        return '$n is ready.';
      case OrderAction.assignDelivery:
        return _assign(o);
      case OrderAction.outForDelivery:
        await api.orderDeliveryUpdate(id, 'out_for_delivery');
        return '$n is out for delivery.';
      case OrderAction.deliveryFailed:
        final reason = await askText(context,
            title: '$n not delivered',
            label: 'Reason',
            hint: 'Customer not reachable',
            confirm: 'Save');
        if (reason == null) return null;
        await api.orderDeliveryUpdate(id, 'delivery_failed', reason: reason);
        return '$n marked as not delivered.';
      case OrderAction.returned:
        await api.orderDeliveryUpdate(id, 'returned');
        return '$n is back at the restaurant.';
      case OrderAction.recordPayment:
        return await _collect(o) ? 'Payment recorded for $n.' : null;
      case OrderAction.delivered || OrderAction.pickedUp:
        if (o.collectAmountPaise > 0 && !await _collect(o)) return null;
        final state =
            action == OrderAction.delivered ? 'delivered' : 'picked_up';
        await api.orderDeliveryUpdate(id, state);
        return '$n ${action.label.toLowerCase()}.';
      case OrderAction.printKot:
        final kots = await api.kotList();
        final kot = kots.where((k) => k.orderId == id).firstOrNull;
        if (kot == null) throw PrinterUnavailable('$n is not in the kitchen.');
        if (mounted) await printKot(context, widget.session, kot);
        return null;
      case OrderAction.printBill:
        await printBill(context, widget.session, o);
        return null;
    }
  }

  Future<bool> _collect(QueueOrder o) async {
    final method = await askPaymentMethod(context, widget.session,
        o.collectAmountPaise, 'Order ${o.orderNumber}');
    if (method == null) return false;
    await widget.session.api
        .paymentRecord(o.orderId, o.collectAmountPaise, method);
    return true;
  }

  Future<String?> _assign(QueueOrder o) async {
    final staff = (await widget.session.api.deliveryStaff())
        .where((m) => m.branchId == null || m.branchId == o.branchId)
        .toList();
    if (!mounted) return null;
    if (staff.isEmpty) {
      return 'No delivery staff yet. The owner can invite them.';
    }
    final chosen = await showDialog<StaffMember>(
      context: context,
      builder: (c) => SimpleDialog(
        title: Text('Who takes order ${o.orderNumber}?'),
        children: [
          for (final m in staff)
            SimpleDialogOption(
              onPressed: () => Navigator.pop(c, m),
              child: ListTile(
                contentPadding: EdgeInsets.zero,
                title: Text(m.label),
                subtitle: m.displayName != null && m.phone != null
                    ? Text(m.phone!)
                    : null,
                trailing: m.membershipId == o.assignedDeliveryId
                    ? const Icon(Icons.check)
                    : null,
              ),
            ),
        ],
      ),
    );
    if (chosen == null) return null;
    await widget.session.api.orderAssignDelivery(o.orderId, chosen.membershipId);
    return 'Order ${o.orderNumber} goes with ${chosen.label}.';
  }

  @override
  Widget build(BuildContext context) => LiveView<List<QueueOrder>>(
        key: _view,
        tick: widget.session.tick,
        load: _load,
        onData: _onData,
        builder: (context, orders) =>
            liveList(orders, _card, empty: 'No orders right now.'),
      );

  Widget _card(BuildContext context, QueueOrder order) {
    final actions = orderActions(order, widget.session.role);
    final busy = _busy.contains(order.orderId);
    final unpaid = _isNew(order) && order.waitsForOnlinePayment;
    // Reject sits beside Accept; everything else secondary is in the menu.
    final beside = actions.contains(OrderAction.reject);
    final menu = actions.skip(beside ? 2 : 1).toList();
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(children: [
              Expanded(
                child: Text('#${order.orderNumber}',
                    style: const TextStyle(
                        fontSize: 20, fontWeight: FontWeight.w700)),
              ),
              StatusChip(order.state),
            ]),
            if (order.offlineNumber != null)
              Text('Taken without internet as ${order.offlineNumber}'),
            const SizedBox(height: 6),
            Text('${prettyState(order.orderType)} • '
                '${prettyState(order.channel)} • ${formatWhen(order.createdAt)}'),
            if (order.scheduledFor != null)
              Text('For ${formatWhen(order.scheduledFor)}',
                  style: const TextStyle(fontWeight: FontWeight.w700)),
            for (final item in order.items)
              Text('${item.qty} × ${item.name}'
                  '${item.variantName != null ? ' (${item.variantName})' : ''}'
                  '${item.addonNames.isNotEmpty ? ' + ${item.addonNames.join(', ')}' : ''}'
                  '${item.note != null ? '\n    Note: ${item.note}' : ''}'),
            if (order.note != null) Text('Note: ${order.note}'),
            if (order.customerName != null)
              Text('${order.customerName}'
                  '${order.customerPhone != null ? ' • ${order.customerPhone}' : ''}'),
            if (order.orderType == 'delivery' && order.deliveryAddress != null)
              Text(order.deliveryAddress!),
            if (order.state == 'delivery_failed' && order.stateReason != null)
              Text('Reason: ${order.stateReason}',
                  style: const TextStyle(color: RuchiTokens.danger)),
            Text(
                'Total ${formatPaise(order.totalPaise)} • '
                '${order.collectAmountPaise > 0 ? 'Collect ${formatPaise(order.collectAmountPaise)}' : prettyState(order.paymentState)}',
                style: const TextStyle(fontWeight: FontWeight.w600)),
            if (order.invoice != null)
              Text('Invoice ${order.invoice!.number}',
                  style: const TextStyle(color: RuchiTokens.inkMuted)),
            const SizedBox(height: 12),
            Row(children: [
              Expanded(
                child: FilledButton(
                  onPressed: busy || unpaid
                      ? null
                      : () => _run(order, actions.first),
                  child: Text(
                      unpaid
                          ? 'Waiting for online payment'
                          : actions.first.label,
                      textAlign: TextAlign.center),
                ),
              ),
              if (beside) ...[
                const SizedBox(width: 8),
                Expanded(
                  child: OutlinedButton(
                    style: OutlinedButton.styleFrom(
                        foregroundColor: RuchiTokens.danger,
                        minimumSize: const Size(0, kTarget)),
                    onPressed:
                        busy ? null : () => _run(order, OrderAction.reject),
                    child: const Text('Reject'),
                  ),
                ),
              ],
              if (menu.isNotEmpty)
                PopupMenuButton<OrderAction>(
                  tooltip: 'More for order ${order.orderNumber}',
                  enabled: !busy,
                  iconSize: 28,
                  onSelected: (a) => _run(order, a),
                  itemBuilder: (_) => [
                    for (final a in menu)
                      PopupMenuItem(value: a, child: Text(a.label)),
                  ],
                ),
            ]),
          ],
        ),
      ),
    );
  }
}

/// Used by the cashier and table screens.
Future<void> printBill(
    BuildContext context, AppSession session, QueueOrder o) async {
  final bill = BillDocument.fromQueueOrder(o,
      tenantName: session.tenantName, config: session.tenantConfig);
  await printOrPreview(context,
      session: session,
      title: 'Bill ${o.orderNumber}',
      previewText: bill.toText(),
      print: () => session.printer.printBytes(bill.toBytes(),
          address: session.settings.printerAddress));
}

/// Used by the cashier and kitchen screens.
Future<void> printKot(
    BuildContext context, AppSession session, KotOrder order) async {
  final kot = KotDocument.fromKotOrder(order, tenantName: session.tenantName);
  await printOrPreview(context,
      session: session,
      title: 'KOT ${order.orderNumber}',
      previewText: kot.toText(),
      print: () => session.kotPrinter.printNow(order));
}
