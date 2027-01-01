import 'package:flutter/material.dart';

import '../api/models.dart';
import '../platform/device.dart';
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
  final _view = GlobalKey<LiveViewState<KitchenBoard>>();
  final Set<String> _busy = {};
  Set<String>? _known;

  bool get _timers =>
      widget.session.tenantConfig?.moduleOn('kitchen_display') ?? false;
  Json get _settings =>
      widget.session.tenantConfig?.section('kitchen') ?? const {};

  void _onData(KitchenBoard b) {
    final now = {for (final o in b.orders) o.orderId};
    if (_timers && _settings['sound'] != false && _known != null &&
        now.difference(_known!).isNotEmpty) {
      Device.chime();
    }
    _known = now;
  }

  /// How long the kitchen has had it; amber, then red, when it takes long.
  Widget _timer(int minutes) {
    final late = minutes >= (_settings['late_minutes'] as num? ?? 20);
    final warn = minutes >= (_settings['warn_minutes'] as num? ?? 10);
    return Container(
      margin: const EdgeInsets.only(right: 8),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration: BoxDecoration(
          color: late
              ? const Color(0xFFF87171)
              : warn
                  ? const Color(0xFFFBBF24)
                  : const Color(0xFF86EFAC),
          borderRadius: BorderRadius.circular(8)),
      child: Text('$minutes min${late ? ', late' : ''}',
          style: const TextStyle(
              color: Colors.black, fontSize: 18, fontWeight: FontWeight.w800)),
    );
  }

  Widget _cancelled(CancelledDish d) => Card(
        color: RuchiTokens.danger,
        margin: const EdgeInsets.only(bottom: 12),
        child: ListTile(
          leading: const Icon(Icons.cancel, color: Colors.white),
          title: Text('Do not cook: ${d.qty} × ${d.dish}',
              style: const TextStyle(
                  color: Colors.white,
                  fontSize: 20,
                  fontWeight: FontWeight.w800)),
          subtitle:
              Text(d.where, style: const TextStyle(color: Colors.white)),
        ),
      );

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
      child: LiveView<KitchenBoard>(
        key: _view,
        tick: widget.session.tick,
        // Ready orders are the counter's job; the kitchen is done with them.
        load: widget.session.api.kitchenBoard,
        onData: _onData,
        builder: (context, board) => liveList<Object>(
          [
            ...board.cancelled,
            ...board.orders.where((o) => o.state != 'ready'),
          ],
          empty: 'No kitchen orders. Kitchen is clear.',
          (context, row) => row is CancelledDish
              ? _cancelled(row)
              : _ticket(row as KotOrder, board)),
      ),
    );
  }

  Widget _ticket(KotOrder order, KitchenBoard board) => Card(
          color: RuchiTokens.kitchenSurface,
          margin: const EdgeInsets.only(bottom: 12),
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(children: [
                  Expanded(
                    child: Text(
                        order.tableName != null
                            ? 'Table ${order.tableName}'
                            : '#${order.orderNumber}',
                        style: const TextStyle(
                            fontSize: 26, fontWeight: FontWeight.w800)),
                  ),
                  if (_timers) _timer(board.minutesOf(order)),
                  StatusChip(order.state),
                ]),
                Text(
                    '${order.tableName != null ? '#${order.orderNumber} • Round ${order.round}' : prettyState(order.orderType)}'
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
        );
}
