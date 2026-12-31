import 'package:flutter/material.dart';

import '../api/models.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import 'cashier_screen.dart' show printKot;

/// Chef KOT queue — Kitchen dark mode, price-free by schema + by UI.
/// Big type, 64dp action targets for wet/steam kitchen use.
class ChefScreen extends StatefulWidget {
  const ChefScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<ChefScreen> createState() => _ChefScreenState();
}

class _ChefScreenState extends State<ChefScreen> {
  final _view = GlobalKey<LiveViewState<List<KotOrder>>>();
  final Set<String> _busy = {};

  Future<void> _update(KotOrder order, String state) async {
    if (!_busy.add(order.orderId)) return;
    setState(() {});
    try {
      await widget.session.api.orderKitchenUpdate(order.orderId, state);
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      await _view.currentState?.refresh();
      _busy.remove(order.orderId);
      if (mounted) setState(() {});
    }
  }

  @override
  Widget build(BuildContext context) {
    return Theme(
      data: ruchiKitchenTheme(),
      child: LiveView<List<KotOrder>>(
        key: _view,
        tick: widget.session.tick,
        // Ready orders are the counter's job; the kitchen is done with them.
        load: () async => (await widget.session.api.kotList())
            .where((o) => o.state != 'ready')
            .toList(),
        builder: (context, orders) => liveList(
          orders,
          empty: 'No kitchen orders. Kitchen is clear.',
          (context, order) => Card(
          color: RuchiTokens.kitchenSurface,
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
                            fontSize: 26, fontWeight: FontWeight.w800)),
                  ),
                  StatusChip(order.state),
                ]),
                Text(
                    '${prettyState(order.orderType)}'
                    '${order.offlineNumber != null ? ' • Ticket ${order.offlineNumber}' : ''}'
                    '${order.scheduledFor != null ? ' • For ${formatWhen(order.scheduledFor)}' : ''}',
                    style: const TextStyle(
                        color: RuchiTokens.kitchenMuted, fontSize: 16)),
                const Divider(height: 24),
                for (final item in order.items) ...[
                  Text(
                    '${item.qty} × ${item.name}'
                    '${item.variantName != null ? ' (${item.variantName})' : ''}',
                    style: const TextStyle(
                        fontSize: 22, fontWeight: FontWeight.w700),
                  ),
                  for (final addon in item.addons)
                    Text('    + $addon', style: const TextStyle(fontSize: 18)),
                  if (item.note != null && item.note!.isNotEmpty)
                    Text('    Note: ${item.note}',
                        style: const TextStyle(
                            fontSize: 18,
                            color: RuchiTokens.kitchenAccent)),
                  const SizedBox(height: 6),
                ],
                if (order.note != null)
                  Text('NOTE: ${order.note}',
                      style: const TextStyle(
                          fontSize: 20,
                          fontWeight: FontWeight.w700,
                          color: RuchiTokens.kitchenAccent)),
                const SizedBox(height: 8),
                Row(children: [
                  Expanded(
                    child: FilledButton(
                      style: FilledButton.styleFrom(
                          minimumSize: const Size.fromHeight(64)),
                      onPressed: _busy.contains(order.orderId)
                          ? null
                          : () => _update(order,
                              order.state == 'accepted' ? 'preparing' : 'ready'),
                      child: Text(
                          order.state == 'accepted'
                              ? 'Start preparing'
                              : 'Mark ready',
                          style: const TextStyle(fontSize: 19)),
                    ),
                  ),
                  const SizedBox(width: 8),
                  IconButton.filledTonal(
                    tooltip: 'Print KOT',
                    iconSize: 30,
                    constraints: const BoxConstraints(
                        minWidth: 64, minHeight: 64),
                    onPressed: () => printKot(context, widget.session, order),
                    icon: const Icon(Icons.print),
                  ),
                ]),
              ],
            ),
          ),
        )),
      ),
    );
  }
}
