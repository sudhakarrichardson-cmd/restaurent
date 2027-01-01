import 'package:flutter/material.dart';

import '../api/models.dart';
import '../platform/device.dart';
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
  final _view = GlobalKey<LiveViewState<List<DeliveryOrder>>>();
  final Set<String> _busy = {};

  Future<void> _run(DeliveryOrder order, Future<bool> Function() work,
      String done) async {
    if (!_busy.add(order.orderId)) return;
    setState(() {});
    try {
      if (await work() && mounted) {
        showInfo(context, 'Order ${order.orderNumber} $done.');
      }
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      await _view.currentState?.refresh();
      _busy.remove(order.orderId);
      if (mounted) setState(() {});
    }
  }

  Future<void> _move(DeliveryOrder order, String state, String done) =>
      _run(order, () async {
        await widget.session.api.orderDeliveryUpdate(order.orderId, state);
        return true;
      }, done);

  Future<bool> _collect(DeliveryOrder order) async {
    final method = await askPaymentMethod(context,
        widget.session, order.collectAmountPaise, 'Order ${order.orderNumber}');
    if (method == null) return false;
    await widget.session.api
        .paymentRecord(order.orderId, order.collectAmountPaise, method);
    return true;
  }

  /// Payment first: once an order is delivered the server refuses money
  /// from the delivery person.
  Future<void> _delivered(DeliveryOrder order) => _run(order, () async {
        if (order.collectAmountPaise > 0 && !await _collect(order)) return false;
        await widget.session.api.orderDeliveryUpdate(order.orderId, 'delivered');
        return true;
      }, 'delivered');

  Future<void> _failed(DeliveryOrder order) => _run(order, () async {
        final reason = await askText(context,
            title: 'Why was it not delivered?',
            label: 'Reason',
            hint: 'Customer not reachable',
            confirm: 'Save');
        if (reason == null) return false;
        await widget.session.api.orderDeliveryUpdate(
            order.orderId, 'delivery_failed', reason: reason);
        return true;
      }, 'marked as not delivered');

  @override
  Widget build(BuildContext context) {
    return LiveView<List<DeliveryOrder>>(
      key: _view,
      tick: widget.session.tick,
      load: widget.session.api.deliveryAssignedList,
      builder: (context, orders) =>
          liveList(orders, _card, empty: 'No deliveries assigned to you.'),
    );
  }

  Widget _card(BuildContext context, DeliveryOrder order) {
    final busy = _busy.contains(order.orderId);
    return Card(
        margin: const EdgeInsets.only(bottom: 12),
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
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
                IconButton(
                  tooltip: 'Open map',
                  icon: const Icon(Icons.map),
                  onPressed: () => Device.map(order.deliveryAddress),
                ),
              ]),
              if (order.phoneToCall != null)
                TextButton.icon(
                  onPressed: () => Device.dial(order.phoneToCall!),
                  icon: const Icon(Icons.phone),
                  label: Text('Call ${order.phoneToCall}',
                      style: const TextStyle(fontSize: 17)),
                ),
              const SizedBox(height: 8),
              Text('${order.itemsCount} ${order.itemsCount == 1 ? 'item' : 'items'} • '
                  '${prettyState(order.paymentState)}'
                  '${order.scheduledFor != null ? ' • For ${formatWhen(order.scheduledFor)}' : ''}'),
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
                  onPressed: busy
                      ? null
                      : () => _move(order, 'out_for_delivery', 'is with you'),
                  icon: const Icon(Icons.delivery_dining),
                  label: const Text('Picked up from restaurant'),
                )
              else ...[
                FilledButton.icon(
                  onPressed: busy ? null : () => _delivered(order),
                  icon: const Icon(Icons.check_circle),
                  label: Text(order.collectAmountPaise > 0
                      ? 'Collect and deliver'
                      : 'Delivered'),
                ),
                const SizedBox(height: 8),
                if (order.state == 'out_for_delivery')
                  OutlinedButton(
                    onPressed: busy ? null : () => _failed(order),
                    child: const Text('Could not deliver'),
                  )
                else
                  Row(children: [
                    Expanded(
                      child: OutlinedButton(
                        onPressed: busy
                            ? null
                            : () => _move(
                                order, 'out_for_delivery', 'is out again'),
                        child: const Text('Try again'),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: OutlinedButton(
                        onPressed: busy
                            ? null
                            : () => _move(
                                order, 'returned', 'is back at the restaurant'),
                        child: const Text('Brought back'),
                      ),
                    ),
                  ]),
              ],
            ],
          ),
        ),
      );
  }
}
