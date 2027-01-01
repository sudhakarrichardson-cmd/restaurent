import 'package:flutter/material.dart';

import '../api/models.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import '../widgets/ops.dart';
import 'offers_screen.dart';

/// Owner dashboard: today's sales (daily_sales, owner-only tool).
class OwnerDashboardScreen extends StatefulWidget {
  const OwnerDashboardScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<OwnerDashboardScreen> createState() => _OwnerDashboardScreenState();
}

class _OwnerDashboardScreenState extends State<OwnerDashboardScreen> {
  Widget _tile(String label, String value, {bool big = false}) => Card(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(label, style: const TextStyle(color: RuchiTokens.inkMuted)),
            const SizedBox(height: 4),
            Text(value,
                style: TextStyle(
                    fontSize: big ? 28 : 20, fontWeight: FontWeight.w700)),
          ]),
        ),
      );

  @override
  Widget build(BuildContext context) {
    return LiveView<DailySales>(
      tick: widget.session.tick,
      load: () => widget.session.api.dailySales(),
      builder: (context, s) => ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.all(12),
          children: [
            Text('Today • ${s.date}',
                style: Theme.of(context).textTheme.titleLarge),
            const SizedBox(height: 12),
            // daily_sales returns gross + collected + byState/byMethod
            // only (no net/GST/online/outstanding split) — show exactly
            // that, never invented figures.
            _tile('Gross sales', formatPaise(s.grossPaise), big: true),
            const SizedBox(height: 8),
            Row(children: [
              Expanded(child: _tile('Orders', '${s.orderCount}')),
              const SizedBox(width: 8),
              Expanded(
                  child: _tile(
                      'Delivered', '${s.ordersInState('delivered')}')),
              const SizedBox(width: 8),
              Expanded(
                  child: _tile(
                      'Cancelled', '${s.ordersInState('cancelled')}')),
            ]),
            const SizedBox(height: 8),
            _tile('Collected', formatPaise(s.collectedPaise)),
            const SizedBox(height: 8),
            Row(children: [
              Expanded(
                  child: _tile(
                      'Cash', formatPaise(s.collectedByMethod('cash')))),
              const SizedBox(width: 8),
              Expanded(
                  child:
                      _tile('UPI', formatPaise(s.collectedByMethod('upi')))),
            ]),
            if (s.byState.isNotEmpty) ...[
              const SizedBox(height: 16),
              Text('Orders by state',
                  style: Theme.of(context).textTheme.titleMedium),
              const SizedBox(height: 8),
              for (final row in s.byState)
                ListTile(
                  dense: true,
                  title: Text(prettyState(row.state)),
                  subtitle: Text('${row.orders} ${row.orders == 1 ? 'order' : 'orders'}'),
                  trailing: Text(formatPaise(row.grossPaise)),
                ),
            ],
          ]),
    );
  }
}

/// Owner menu: price edit + availability toggle (menu_browse list,
/// menu_item_update / menu_item_availability_set writes).
class OwnerMenuScreen extends StatefulWidget {
  const OwnerMenuScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<OwnerMenuScreen> createState() => _OwnerMenuScreenState();
}

class _OwnerMenuScreenState extends State<OwnerMenuScreen> {
  final _view = GlobalKey<LiveViewState<List<MenuItem>>>();
  Future<void> _refresh() async => _view.currentState?.refresh();

  Future<void> _editPrice(MenuItem item) async {
    MenuOption? size;
    if (item.variants.isNotEmpty) {
      size = await showDialog<MenuOption>(
        context: context,
        builder: (c) => SimpleDialog(
          title: Text('Which ${item.name}?'),
          children: [
            for (final v in item.variants)
              SimpleDialogOption(
                onPressed: () => Navigator.pop(c, v),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Text('${v.name} • ${formatPaise(v.listPricePaise)}',
                      style: const TextStyle(fontSize: 17)),
                ),
              ),
          ],
        ),
      );
      if (size == null || !mounted) return;
    }
    final now = size?.listPricePaise ?? item.listPricePaise;
    final name = size == null ? item.name : '${item.name} (${size.name})';
    final value = await askText(context,
        title: 'Price of $name',
        label: 'Selling price (Rs.)',
        confirm: 'Save price',
        keyboard: const TextInputType.numberWithOptions(decimal: true),
        initial: (now / 100).toStringAsFixed(now % 100 == 0 ? 0 : 2));
    if (value == null) return;
    final paise = parseRupees(value);
    if (paise == null) {
      if (mounted) showInfo(context, 'Enter a valid price in rupees.');
      return;
    }
    try {
      await widget.session.api
          .menuItemUpdatePrice(item.id, paise, variantId: size?.id);
      if (mounted) showInfo(context, '$name price updated.');
      await _refresh();
    } catch (e) {
      if (mounted) showError(context, e);
    }
  }

  Future<void> _toggle(MenuItem item, bool isAvailable) async {
    try {
      await widget.session.api
          .menuItemAvailabilitySet(item.id, isAvailable);
      if (mounted) {
        showInfo(context,
            '${item.name} ${isAvailable ? 'available' : 'marked unavailable'}.');
      }
      await _refresh();
    } catch (e) {
      if (mounted) showError(context, e);
    }
  }

  @override
  Widget build(BuildContext context) {
    return LiveView<List<MenuItem>>(
      key: _view,
      load: widget.session.api.menuItems,
      builder: (context, items) =>
          liveList(items, _row, empty: 'No menu items yet.'),
    );
  }

  Widget _row(BuildContext context, MenuItem item) => Card(
        margin: const EdgeInsets.only(bottom: 10),
        child: ListTile(
          contentPadding:
              const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
          leading: Icon(Icons.circle,
              size: 16,
              color: item.isVeg == false
                  ? RuchiTokens.danger
                  : RuchiTokens.success),
          title: Text(item.name,
              style: const TextStyle(
                  fontSize: 17, fontWeight: FontWeight.w600)),
          subtitle: Text(
              '${item.category} • ${item.variants.isEmpty ? formatPaise(item.listPricePaise) : item.variants.map((v) => '${v.name} ${formatPaise(v.listPricePaise)}').join(', ')}'
              '${item.gstRateBp > 0 ? ' • GST ${item.gstRateBp / 100}%' : ''}'),
          trailing: Row(mainAxisSize: MainAxisSize.min, children: [
            if (widget.session.tenantConfig?.moduleOn('menu_choices') ?? false)
              IconButton(
                tooltip: 'Choices of ${item.name}',
                constraints: const BoxConstraints(
                    minWidth: kTargetMin, minHeight: kTargetMin),
                onPressed: () async {
                  await openPage<void>(context, 'Choices: ${item.name}',
                      ChoicesScreen(session: widget.session, item: item));
                  await _refresh();
                },
                icon: const Icon(Icons.checklist),
              ),
            IconButton(
              tooltip: 'Edit price',
              constraints:
                  const BoxConstraints(minWidth: kTargetMin, minHeight: kTargetMin),
              onPressed: () => _editPrice(item),
              icon: const Icon(Icons.edit),
            ),
            Switch(
              value: item.isAvailable,
              onChanged: (v) => _toggle(item, v),
            ),
          ]),
        ),
      );
}
