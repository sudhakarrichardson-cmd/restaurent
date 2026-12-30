import 'package:flutter/material.dart';

import '../api/models.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';

String _today() {
  final now = DateTime.now();
  String two(int n) => n.toString().padLeft(2, '0');
  return '${now.year}-${two(now.month)}-${two(now.day)}';
}

/// Owner dashboard: today's sales (daily_sales, owner-only tool).
class OwnerDashboardScreen extends StatefulWidget {
  const OwnerDashboardScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<OwnerDashboardScreen> createState() => _OwnerDashboardScreenState();
}

class _OwnerDashboardScreenState extends State<OwnerDashboardScreen> {
  late Future<DailySales> _future;
  @override
  void initState() {
    super.initState();
    _future = widget.session.api.dailySales(_today());
  }

  Future<void> _refresh() async {
    setState(() => _future = widget.session.api.dailySales(_today()));
    try { await _future; } catch (_) { /* error shown by FutureBuilder */ }
  }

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
    return FutureBuilder<DailySales>(
      future: _future,
      builder: (context, snap) {
        if (snap.connectionState == ConnectionState.waiting) {
          return const Center(child: CircularProgressIndicator());
        }
        if (snap.hasError) {
          return Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Column(mainAxisSize: MainAxisSize.min, children: [
                Text(snap.error.toString(), textAlign: TextAlign.center),
                const SizedBox(height: 16),
                FilledButton.icon(
                    onPressed: _refresh,
                    icon: const Icon(Icons.refresh),
                    label: const Text('Retry')),
              ]),
            ),
          );
        }
        final s = snap.data!;
        return RefreshIndicator(
          onRefresh: _refresh,
          child: ListView(padding: const EdgeInsets.all(12), children: [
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
                  subtitle: Text('${row.orders} orders'),
                  trailing: Text(formatPaise(row.grossPaise)),
                ),
            ],
          ]),
        );
      },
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
  late Future<List<MenuItem>> _future;
  @override
  void initState() {
    super.initState();
    _future = widget.session.api.menuItems();
  }

  Future<void> _refresh() async {
    setState(() => _future = widget.session.api.menuItems());
    await _future.catchError((_) => <MenuItem>[]);
  }

  Future<void> _editPrice(MenuItem item) async {
    final controller = TextEditingController(
        text: (item.pricePaise / 100).toStringAsFixed(
            item.pricePaise % 100 == 0 ? 0 : 2));
    final value = await showDialog<String>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text('Price — ${item.name}'),
        content: TextField(
          controller: controller,
          keyboardType: const TextInputType.numberWithOptions(decimal: true),
          autofocus: true,
          decoration: const InputDecoration(
              labelText: 'Selling price (Rs.)', prefixText: 'Rs. '),
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(c), child: const Text('Cancel')),
          FilledButton(
            onPressed: () => Navigator.pop(c, controller.text.trim()),
            child: const Text('Save price'),
          ),
        ],
      ),
    );
    if (value == null) return;
    final rupees = double.tryParse(value);
    if (rupees == null || rupees < 0) {
      if (mounted) showInfo(context, 'Enter a valid price in rupees.');
      return;
    }
    try {
      await widget.session.api
          .menuItemUpdatePrice(item.id, (rupees * 100).round());
      if (mounted) showInfo(context, '${item.name} price updated.');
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
    return AsyncList<MenuItem>(
      future: _future,
      onRefresh: _refresh,
      emptyMessage: 'No menu items yet.',
      itemBuilder: (context, item) => Card(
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
              '${item.category} • ${formatPaise(item.pricePaise)}'
              '${item.gstRateBp > 0 ? ' • GST ${item.gstRateBp / 100}%' : ''}'),
          trailing: Row(mainAxisSize: MainAxisSize.min, children: [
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
      ),
    );
  }
}
