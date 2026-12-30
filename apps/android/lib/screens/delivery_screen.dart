import 'package:flutter/material.dart';

import '../api/models.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';

/// Delivery assigned list — address + collect amount only (by schema).
class DeliveryScreen extends StatefulWidget {
  const DeliveryScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<DeliveryScreen> createState() => _DeliveryScreenState();
}

class _DeliveryScreenState extends State<DeliveryScreen> {
  late Future<List<DeliveryOrder>> _future;

  @override
  void initState() {
    super.initState();
    _future = widget.session.api.deliveryAssignedList();
  }

  Future<void> _refresh() async {
    setState(() => _future = widget.session.api.deliveryAssignedList());
    await _future.catchError((_) => <DeliveryOrder>[]);
  }

  Future<void> _update(DeliveryOrder order, String state,
      {String? reason}) async {
    try {
      await widget.session.api
          .orderDeliveryUpdate(order.orderId, state, reason: reason);
      if (mounted) {
        showInfo(context,
            'Order ${order.orderNumber} → ${prettyState(state)}');
      }
      await _refresh();
    } catch (e) {
      if (mounted) showError(context, e);
    }
  }

  Future<void> _failed(DeliveryOrder order) async {
    final controller = TextEditingController();
    final reason = await showDialog<String>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Delivery failed — reason'),
        content: TextField(
          controller: controller,
          decoration: const InputDecoration(
              labelText: 'Reason (required)', hintText: 'Customer not reachable'),
          autofocus: true,
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(c), child: const Text('Cancel')),
          FilledButton(
            onPressed: () => Navigator.pop(c, controller.text.trim()),
            child: const Text('Save'),
          ),
        ],
      ),
    );
    if (reason == null) return;
    if (reason.isEmpty) {
      if (mounted) showInfo(context, 'Reason is required.');
      return;
    }
    await _update(order, 'delivery_failed', reason: reason);
  }

  @override
  Widget build(BuildContext context) {
    return AsyncList<DeliveryOrder>(
      future: _future,
      onRefresh: _refresh,
      emptyMessage: 'No deliveries assigned to you.',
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
              const SizedBox(height: 8),
              Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                const Icon(Icons.location_on, color: RuchiTokens.primary),
                const SizedBox(width: 8),
                Expanded(
                    child: Text(order.deliveryAddress,
                        style: const TextStyle(fontSize: 17))),
              ]),
              if (order.phoneToCall != null)
                Padding(
                  padding: const EdgeInsets.only(top: 6),
                  child: Row(children: [
                    const Icon(Icons.phone, size: 20),
                    const SizedBox(width: 8),
                    Text(order.phoneToCall!,
                        style: const TextStyle(fontSize: 17)),
                  ]),
                ),
              const SizedBox(height: 8),
              Text('${order.itemsCount} items • '
                  '${prettyState(order.paymentState)}'),
              Text(
                order.collectAmountPaise > 0
                    ? 'Collect ${formatPaise(order.collectAmountPaise)}'
                    : 'Nothing to collect (paid)',
                style: const TextStyle(
                    fontSize: 19, fontWeight: FontWeight.w700),
              ),
              const SizedBox(height: 12),
              if (order.state == 'ready')
                FilledButton.icon(
                  onPressed: () => _update(order, 'out_for_delivery'),
                  icon: const Icon(Icons.delivery_dining),
                  label: const Text('Picked up — out for delivery'),
                )
              else
                Row(children: [
                  Expanded(
                    child: FilledButton.icon(
                      onPressed: () => _update(order, 'delivered'),
                      icon: const Icon(Icons.check_circle),
                      label: const Text('Delivered'),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: OutlinedButton(
                      style: OutlinedButton.styleFrom(
                          minimumSize: const Size(0, kTarget)),
                      onPressed: () => _failed(order),
                      child: const Text('Failed'),
                    ),
                  ),
                ]),
            ],
          ),
        ),
      ),
    );
  }
}
