import 'package:flutter/material.dart';

import '../api/models.dart';
import '../printer/receipts.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';

/// Cashier queue: accept / reject new orders, print bill.
class CashierScreen extends StatefulWidget {
  const CashierScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<CashierScreen> createState() => _CashierScreenState();
}

class _CashierScreenState extends State<CashierScreen> {
  late Future<List<QueueOrder>> _future;

  @override
  void initState() {
    super.initState();
    _future = _load();
  }

  Future<List<QueueOrder>> _load() => widget.session.api.orderQueue(states: [
        'placed',
        'scheduled_pending_acceptance',
        'accepted',
        'preparing',
        'ready',
      ]);

  Future<void> _refresh() async {
    setState(() => _future = _load());
    await _future.catchError((_) => <QueueOrder>[]);
  }

  Future<void> _act(Future<void> Function() action, String done) async {
    try {
      await action();
      if (mounted) showInfo(context, done);
      await _refresh();
    } catch (e) {
      if (mounted) showError(context, e);
    }
  }

  Future<void> _reject(QueueOrder order) async {
    final controller = TextEditingController();
    final reason = await showDialog<String>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text('Reject order ${order.orderNumber}?'),
        content: TextField(
          controller: controller,
          decoration: const InputDecoration(
              labelText: 'Reason (customer sees this)'),
          autofocus: true,
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(c),
              child: const Text('Cancel')),
          FilledButton(
            onPressed: () => Navigator.pop(c, controller.text.trim()),
            child: const Text('Reject order'),
          ),
        ],
      ),
    );
    if (reason == null) return;
    if (reason.isEmpty) {
      if (mounted) showInfo(context, 'Reason is required to reject.');
      return;
    }
    await _act(() => widget.session.api.orderReject(order.orderId, reason),
        'Order ${order.orderNumber} rejected.');
  }

  Future<void> _printBill(QueueOrder order) async {
    final bill = BillDocument.fromQueueOrder(order,
        tenantName: widget.session.tenantName);
    await printOrPreview(context,
        session: widget.session,
        title: 'Bill ${order.orderNumber}',
        previewText: bill.toText(),
        bytes: bill.toBytes());
  }

  bool _isNew(QueueOrder o) =>
      o.state == 'placed' || o.state == 'scheduled_pending_acceptance';

  @override
  Widget build(BuildContext context) {
    return AsyncList<QueueOrder>(
      future: _future,
      onRefresh: _refresh,
      emptyMessage: 'No orders in queue.',
      itemBuilder: (context, order) => Card(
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
              const SizedBox(height: 6),
              Text('${prettyState(order.orderType)} • '
                  '${prettyState(order.channel)} • ${order.itemsCount} items'),
              for (final item in order.items)
                Text('${item.qty} × ${item.name}'
                    '${item.variantName != null ? ' (${item.variantName})' : ''}'
                    '${item.addonNames.isNotEmpty ? ' + ${item.addonNames.join(', ')}' : ''}'),
              if (order.scheduledFor != null)
                Text('Scheduled: ${order.scheduledFor}'),
              if (order.customerName != null)
                Text('${order.customerName}'
                    '${order.customerPhone != null ? ' • ${order.customerPhone}' : ''}'),
              Text('Total ${formatPaise(order.totalPaise)} • '
                  'Collect ${formatPaise(order.collectAmountPaise)} • '
                  '${prettyState(order.paymentState)}',
                  style: const TextStyle(fontWeight: FontWeight.w600)),
              const SizedBox(height: 12),
              Row(children: [
                if (_isNew(order)) ...[
                  Expanded(
                    child: FilledButton.icon(
                      onPressed: () => _act(
                          () => widget.session.api.orderAccept(order.orderId),
                          'Order ${order.orderNumber} accepted.'),
                      icon: const Icon(Icons.check),
                      label: const Text('Accept'),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: OutlinedButton.icon(
                      style: OutlinedButton.styleFrom(
                          foregroundColor: RuchiTokens.danger,
                          minimumSize: const Size(0, kTarget)),
                      onPressed: () => _reject(order),
                      icon: const Icon(Icons.close),
                      label: const Text('Reject'),
                    ),
                  ),
                  const SizedBox(width: 8),
                ],
                IconButton.filledTonal(
                  tooltip: 'Print bill',
                  iconSize: 28,
                  constraints: const BoxConstraints(
                      minWidth: kTarget, minHeight: kTarget),
                  onPressed: () => _printBill(order),
                  icon: const Icon(Icons.print),
                ),
              ]),
            ],
          ),
        ),
      ),
    );
  }
}
