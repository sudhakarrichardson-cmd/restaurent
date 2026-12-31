import 'package:flutter/foundation.dart';

import '../api/models.dart';
import '../printer/printer_transport.dart';
import '../printer/receipts.dart';
import 'app_session.dart';

/// Prints a KOT once for every order that reaches the kitchen: web orders
/// when accepted, phone and walk-in orders, and scheduled orders when they
/// are released. Runs only on phones where someone switched it on, so two
/// phones do not both print. Uses kot_list, which carries no prices.
class KotAutoPrinter extends ChangeNotifier {
  KotAutoPrinter(this._session);
  final AppSession _session;

  static const _remembered = 300;
  final Set<String> _printed = {};
  bool _enabled = false;
  bool _busy = false;

  bool get enabled => _enabled;

  /// Set when a print failed. Printing waits for [retry], because a
  /// printer that is out of paper would otherwise eat every new ticket.
  String? problem;

  static const _roles = {
    StaffRole.owner, StaffRole.manager, StaffRole.cashier, StaffRole.chef,
  };

  /// Orders already in the kitchen are treated as printed.
  Future<void> setEnabled(bool on) async {
    if (on) {
      if (_session.settings.printerAddress.isEmpty) {
        throw PrinterUnavailable('Choose a printer first.');
      }
      remember((await _session.api.kotList()).map((o) => o.orderId));
    }
    _enabled = on;
    problem = null;
    await _session.save();
    notifyListeners();
  }

  Future<void> poll() async {
    if (!_enabled || _busy || problem != null || !_session.isLoggedIn ||
        !_roles.contains(_session.role)) {
      return;
    }
    _busy = true;
    try {
      final List<KotOrder> orders;
      try {
        orders = await _session.api.kotList();
      } catch (_) {
        return; // Offline: the screens show that; try again next time.
      }
      for (final order in orders) {
        if (order.state == 'ready' || order.alreadyPrinted ||
            _printed.contains(order.orderId)) {
          continue;
        }
        if (!_enabled) return;
        await printNow(order);
      }
    } on PrinterUnavailable catch (e) {
      problem = e.message;
      notifyListeners();
    } finally {
      _busy = false;
    }
  }

  /// Also used by the Print KOT buttons, so a manual print is not repeated.
  Future<void> printNow(KotOrder order) async {
    final kot = KotDocument.fromKotOrder(order, tenantName: _session.tenantName);
    await _session.printer
        .printBytes(kot.toBytes(), address: _session.settings.printerAddress);
    remember([order.orderId]);
    await _session.save();
  }

  Future<void> retry() async {
    problem = null;
    notifyListeners();
    await poll();
  }

  void remember(Iterable<String> ids) {
    _printed.addAll(ids);
    while (_printed.length > _remembered) {
      _printed.remove(_printed.first);
    }
  }

  void reset() {
    _enabled = false;
    _printed.clear();
    problem = null;
    notifyListeners();
  }

  Json toJson() => {'enabled': _enabled, 'printed': _printed.toList()};

  void restore(Object? saved) {
    if (saved is! Map) return;
    _enabled = saved['enabled'] == true;
    final ids = saved['printed'];
    if (ids is List) remember(ids.whereType<String>());
  }
}
