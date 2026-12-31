import 'package:flutter/foundation.dart';

import '../api/models.dart';
import 'app_session.dart';

/// Counts of what waits for a person, shown as numbers on the menu.
class Attention extends ChangeNotifier {
  Attention(this._session);
  final AppSession _session;
  Map<String, int> _counts = const {};

  int operator [](String what) => _counts[what] ?? 0;
  int get total => _counts.values.fold(0, (a, n) => a + n);

  static const _sources = {
    // what: (module, tool, arguments, field)
    'bookings': ('table_reservations', 'reservation_list', <String, Object>{}, 'waiting'),
    'refunds': ('', 'refund_list', {'openOnly': true}, 'open'),
    'offline': ('', 'offline_conflict_list', {'openOnly': true}, 'open'),
    'stock': ('inventory', 'stock_list', {'lowOnly': true}, 'lowCount'),
  };

  Future<void> refresh() async {
    final config = _session.tenantConfig;
    final manager =
        _session.role == StaffRole.owner || _session.role == StaffRole.manager;
    if (!manager && _session.role != StaffRole.cashier || config == null) {
      return clear();
    }
    final next = <String, int>{};
    for (final MapEntry(key: what, value: (module, tool, args, field))
        in _sources.entries) {
      // A cashier can act on bookings only.
      if (!manager && what != 'bookings') continue;
      if (!_session.isLoggedIn) return;
      if (module.isNotEmpty && !config.moduleOn(module)) continue;
      try {
        final n = (await _session.api.tool(tool, args))[field];
        if (n is int && n > 0) next[what] = n;
      } catch (_) {
        if (this[what] > 0) next[what] = this[what];
      }
    }
    if (!_session.isLoggedIn || mapEquals(next, _counts)) return;
    _counts = next;
    notifyListeners();
  }

  void clear() {
    if (_counts.isEmpty) return;
    _counts = const {};
    notifyListeners();
  }
}
