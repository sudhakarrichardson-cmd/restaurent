import 'package:flutter/material.dart';

import '../api/models.dart';
import '../printer/receipts.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';

/// Chef KOT queue — Kitchen dark mode, price-free by schema + by UI.
/// Big type, 64dp action targets for wet/steam kitchen use.
class ChefScreen extends StatefulWidget {
  const ChefScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<ChefScreen> createState() => _ChefScreenState();
}

class _ChefScreenState extends State<ChefScreen> {
  late Future<List<KotOrder>> _future;

  @override
  void initState() {
    super.initState();
    _future = widget.session.api.kotList();
  }

  Future<void> _refresh() async {
    setState(() => _future = widget.session.api.kotList());
    await _future.catchError((_) => <KotOrder>[]);
  }

  Future<void> _update(KotOrder order, String state) async {
    try {
      await widget.session.api.orderKitchenUpdate(order.orderId, state);
      if (mounted) {
        showInfo(context,
            'Order ${order.orderNumber} → ${prettyState(state)}');
      }
      await _refresh();
    } catch (e) {
      if (mounted) showError(context, e);
    }
  }

  Future<void> _printKot(KotOrder order) async {
    final kot = KotDocument.fromKotOrder(order,
        tenantName: widget.session.tenantName);
    await printOrPreview(context,
        session: widget.session,
        title: 'KOT ${order.orderNumber}',
        previewText: kot.toText(),
        bytes: kot.toBytes());
  }

  @override
  Widget build(BuildContext context) {
    return Theme(
      data: ruchiKitchenTheme(),
      child: AsyncList<KotOrder>(
        future: _future,
        onRefresh: _refresh,
        emptyMessage: 'No kitchen orders. Kitchen is clear.',
        itemBuilder: (context, order) => Card(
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
                    '${order.scheduledFor != null ? ' • Scheduled ${order.scheduledFor}' : ''}',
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
                const SizedBox(height: 8),
                Row(children: [
                  Expanded(
                    child: FilledButton(
                      style: FilledButton.styleFrom(
                          minimumSize: const Size.fromHeight(64)),
                      onPressed: () => _update(order,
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
                    onPressed: () => _printKot(order),
                    icon: const Icon(Icons.print),
                  ),
                ]),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
