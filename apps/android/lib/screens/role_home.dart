import 'dart:async';

import 'package:flutter/material.dart';

import '../api/models.dart';
import '../offline/offline_desk.dart';
import '../platform/device.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import '../widgets/ops.dart';
import 'cashier_screen.dart';
import 'chef_screen.dart';
import 'counter_screen.dart';
import 'delivery_screen.dart';
import 'manage_screen.dart';
import 'manual_order_screen.dart';
import 'offline_screen.dart';
import 'owner_screen.dart';
import 'settings_screen.dart';
import 'tables_screen.dart';
import 'work_screen.dart';

/// Role home routing: owner (dashboard/menu/queue), manager+cashier
/// (queue), chef (KOT dark), delivery (assigned). Server enforces scope;
/// this only decides which screens exist on the device.
class RoleHome extends StatefulWidget {
  const RoleHome({super.key, required this.session});
  final AppSession session;
  @override
  State<RoleHome> createState() => _RoleHomeState();
}

class _Tab {
  const _Tab(this.label, this.icon, this.body);
  final String label;
  final IconData icon;
  final Widget body;
}

class _RoleHomeState extends State<RoleHome> with WidgetsBindingObserver {
  static const _every = Duration(seconds: 15);
  /// By name: a tab can come or go when the owner switches a module.
  String? _open;
  int _round = 0;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.session.kotPrinter.addListener(_onPrinter);
    widget.session.offline.addListener(_redraw);
    widget.session.attention.addListener(_redraw);
    _onPrinter();
    _start();
    _pulse();
  }

  void _redraw() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    widget.session.offline.removeListener(_redraw);
    widget.session.attention.removeListener(_redraw);
    WidgetsBinding.instance.removeObserver(this);
    widget.session.kotPrinter.removeListener(_onPrinter);
    Device.keepScreenOn(false);
    _timer?.cancel();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _pulse();
      _start();
    } else if (state == AppLifecycleState.paused) {
      _timer?.cancel();
    }
  }

  void _start() {
    _timer?.cancel();
    _timer = Timer.periodic(_every, (_) => _pulse());
  }

  void _pulse() => widget.session.pulse(_round++);

  /// Automatic printing stops when the phone sleeps, so keep it awake.
  void _onPrinter() {
    Device.keepScreenOn(widget.session.kotPrinter.enabled);
    if (mounted) setState(() {});
  }

  List<_Tab> _tabs() {
    final s = widget.session;
    final tables = [
      if (s.tenantConfig?.moduleOn('dine_in') ?? false)
        _Tab('Tables', Icons.table_bar, TableBoardScreen(session: s)),
    ];
    return switch (s.role) {
      StaffRole.owner => [
          _Tab('Dashboard', Icons.dashboard, OwnerDashboardScreen(session: s)),
          _Tab('Menu', Icons.restaurant_menu, OwnerMenuScreen(session: s)),
          _Tab('Orders', Icons.receipt_long, CashierScreen(session: s)),
          ...tables,
          _Tab('Take Order', Icons.add_shopping_cart,
              ManualOrderScreen(session: s)),
          _Tab('Manage', Icons.settings_applications, ManageScreen(session: s)),
        ],
      StaffRole.chef => [
          _Tab('Kitchen', Icons.soup_kitchen, ChefScreen(session: s)),
          _Tab('More', Icons.more_horiz, ManageScreen(session: s)),
        ],
      StaffRole.delivery => [
          _Tab('Deliveries', Icons.delivery_dining, DeliveryScreen(session: s)),
          if (s.tenantConfig?.moduleOn('employee') ?? false)
            _Tab('My work', Icons.badge, WorkScreen(session: s)),
        ],
      StaffRole.manager || StaffRole.cashier => [
          _Tab('Orders', Icons.receipt_long, CashierScreen(session: s)),
          ...tables,
          _Tab('Take Order', Icons.add_shopping_cart,
              ManualOrderScreen(session: s)),
          s.role == StaffRole.manager
              ? _Tab('Manage', Icons.settings_applications,
                  ManageScreen(session: s))
              : _Tab('More', Icons.more_horiz, ManageScreen(session: s)),
        ],
      _ => [
          // unknown fallback: queue only, no order entry
          _Tab('Orders', Icons.receipt_long, CashierScreen(session: s)),
        ],
    };
  }

  @override
  Widget build(BuildContext context) {
    final tabs = _tabs();
    final at = tabs.indexWhere((t) => t.label == _open);
    final index = at < 0 ? 0 : at;
    final offline = widget.session.offline;
    final waiting = offline.waiting.length;
    final isChef = widget.session.role == StaffRole.chef;
    return Scaffold(
      backgroundColor:
          isChef ? RuchiTokens.kitchenBg : RuchiTokens.bg,
      appBar: AppBar(
        backgroundColor: isChef ? RuchiTokens.kitchenBg : RuchiTokens.bg,
        foregroundColor:
            isChef ? RuchiTokens.kitchenInk : RuchiTokens.ink,
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(widget.session.tenantName,
                style: const TextStyle(fontWeight: FontWeight.w700)),
            Text(
              '${prettyState(widget.session.role?.name ?? '')}'
              '${widget.session.tenantSlug.isNotEmpty ? ' • ${widget.session.tenantSlug}' : ''}',
              style: const TextStyle(fontSize: 13),
            ),
          ],
        ),
        actions: [
          SyncPill(session: widget.session),
          IconButton(
            icon: const Icon(Icons.settings),
            tooltip: 'Settings',
            onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(
                builder: (_) => SettingsScreen(session: widget.session))),
          ),
        ],
      ),
      body: Column(children: [
        if (OfflineDesk.frontRoles.contains(widget.session.role) &&
            (widget.session.tenantConfig?.moduleOn('pause_orders') ?? false) &&
            widget.session.tenantConfig!.isPaused)
          ProblemBar(
              'Online orders are paused until '
              '${formatWhen(widget.session.tenantConfig!.pausedUntil)}.',
              color: RuchiTokens.warning,
              action: 'Take orders again',
              onRetry: () => setPause(context, widget.session, 0)),
        if (widget.session.kotPrinter.problem != null)
          ProblemBar('KOT printing stopped. ${widget.session.kotPrinter.problem}',
              onRetry: widget.session.kotPrinter.retry),
        if (OfflineDesk.frontRoles.contains(widget.session.role) &&
            (!offline.online || waiting > 0))
          ProblemBar(
              '${offline.online ? 'Sending orders' : offline.ready ? 'No internet. New orders are kept on this phone' : 'No internet'}'
              '${waiting > 0 ? ' ($waiting waiting)' : ''}.',
              color: RuchiTokens.warning,
              action: 'Open',
              onRetry: () => openPage<void>(context, 'Offline orders',
                  OfflineScreen(session: widget.session))),
        Expanded(
          child: IndexedStack(
            index: index,
            children: [
              // The key keeps a half filled-in screen when a tab is added.
              for (final t in tabs)
                KeyedSubtree(key: ValueKey(t.label), child: t.body),
            ],
          ),
        ),
      ]),
      bottomNavigationBar: tabs.length > 1
          ? NavigationBar(
              selectedIndex: index,
              onDestinationSelected: (i) => setState(() => _open = tabs[i].label),
              destinations: [
                for (final t in tabs)
                  NavigationDestination(
                      icon: Badge(
                          isLabelVisible: t.body is ManageScreen &&
                              widget.session.attention.total > 0,
                          label: Text('${widget.session.attention.total}'),
                          child: Icon(t.icon)),
                      label: t.label),
              ],
            )
          : null,
    );
  }
}
