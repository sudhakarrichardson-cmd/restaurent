import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../platform/device.dart';
import '../printer/receipts.dart';
import '../state/app_session.dart';
import 'money.dart';

/// One order taken without internet. It leaves the phone only after the
/// server has said that it holds it.
class OfflineOrder {
  OfflineOrder(this.json);
  final Json json;

  String get key => json['key'] as String;
  String get number => json['number'] as String;
  String get capturedAt => json['capturedAt'] as String;
  String get tenantId => json['tenantId'] as String;
  Json get order => (json['order'] as Map).cast();
  Json get shown => (json['shown'] as Map).cast();
  bool get kotPrinted => json['kotPrinted'] == true;
  bool get handedOver => json['handedOver'] == true;

  /// The server's last answer when it could not take the order yet.
  String? get error => json['error'] as String?;
  int get totalPaise => shown['totalPaise'] as int;
  bool get collected => order['paymentCollected'] != null;
  bool get canHandOver => collected && order['orderType'] == 'takeaway';

  /// As the queue would show it, for the bill and the kitchen ticket.
  QueueOrder get asQueueOrder => QueueOrder.fromJson({
        'orderId': key,
        'state': 'accepted',
        'paymentState': collected ? 'paid' : 'unpaid',
        'orderType': order['orderType'],
        'channel': order['entry'],
        'totalPaise': totalPaise,
        'collectAmountPaise': collected ? 0 : totalPaise,
        'items': json['items'],
        'quote': json['quote'],
        'customerName': (order['customer'] as Map?)?['name'],
        'customerPhone': (order['customer'] as Map?)?['phone'],
        'deliveryAddress': (order['address'] as Map?)
            ?.values.whereType<String>().toSet().join(', '),
        'createdAt': capturedAt,
        'note': order['note'],
      });

  BillDocument bill(String tenantName) =>
      BillDocument.fromQueueOrder(asQueueOrder,
          tenantName: tenantName,
          number: number,
          notice: 'Taken without internet. The invoice number follows.');

  KotDocument kot(String tenantName) => KotDocument(
        orderNumber: number,
        orderType: order['orderType'] as String,
        items: ((json['items'] as List).cast<Map>())
            .map((i) => KotItem.fromJson(i.cast()))
            .toList(),
        tenantName: tenantName,
        placedAtLabel: formatWhen(capturedAt),
        note: order['note'] as String?,
      );
}

/// Has a happy hour that ends at [until] ("18:30") ended since [savedAt]?
bool happyHourOver(String until, DateTime? savedAt, DateTime now) {
  final t = RegExp(r'^(\d\d):(\d\d)$').firstMatch(until);
  if (t == null || savedAt == null) return true;
  var end = DateTime(savedAt.year, savedAt.month, savedAt.day,
      int.parse(t[1]!), int.parse(t[2]!));
  if (!end.isAfter(savedAt)) end = end.add(const Duration(days: 1));
  return !now.isBefore(end);
}

/// Keeps the menu and the prices for when the internet is gone, takes orders
/// then, and sends them when it is back. Only new orders and the money taken
/// with them wait here: everything else needs the server, because two people
/// could be changing the same order.
class OfflineDesk extends ChangeNotifier {
  OfflineDesk(this._session, this._store) {
    _session.api
      ..onAnswer = _answered
      ..onNoConnection = _lost;
  }
  final AppSession _session;
  final SecureStore _store;

  static const frontRoles = {
    StaffRole.owner, StaffRole.manager, StaffRole.cashier,
  };

  final List<OfflineOrder> _waiting = [];
  Json? _menu, _config;
  int _counter = 0;
  bool _online = true;
  bool _syncing = false;

  /// "A7F3-12 is now order 105", newest first, until the app restarts.
  final List<String> sent = [];

  bool get online => _online;
  List<OfflineOrder> get waiting => List.unmodifiable(_waiting);
  bool get _front => frontRoles.contains(_session.role);

  bool get enabled =>
      _front && (_session.tenantConfig?.moduleOn('offline_orders') ?? false);
  bool get ready => enabled && _menu != null;
  List<MenuItem> get menu {
    final saved = _menu;
    if (saved == null) return const [];
    final items = MenuItem.parseBrowse(saved);
    // The saved copy may be from a happy hour that is over.
    final at = DateTime.tryParse('${saved['savedAt']}')?.toLocal();
    final over = (saved['offers'] as List? ?? const []).whereType<Map>()
        .any((o) => happyHourOver('${o['until']}', at, DateTime.now()));
    return over ? [for (final i in items) i.atListPrice()] : items;
  }

  /// Orders of another restaurant stay here until this phone is back there.
  List<OfflineOrder> get _mine => _waiting
      .where((o) => o.tenantId == _session.tenantConfig?.tenantId)
      .toList();

  Future<void> restore() async {
    try {
      final text = await _store.read();
      if (text == null) return;
      final saved = (jsonDecode(text) as Map).cast<String, dynamic>();
      _waiting
        ..clear()
        ..addAll((saved['waiting'] as List)
            .cast<Map>()
            .map((e) => OfflineOrder(e.cast())));
      _counter = saved['counter'] as int? ?? 0;
      _menu = (saved['menu'] as Map?)?.cast();
      _config = (saved['config'] as Map?)?.cast();
    } catch (_) {
      // Nothing readable was saved.
    }
  }

  /// The last known settings, so that a restart without internet still
  /// knows the restaurant's name, switches and prices.
  TenantConfig? configFor(String slug) {
    final c = _config == null ? null : TenantConfig.fromJson(_config!);
    return c?.tenantSlug == slug ? c : null;
  }

  Future<void> _save() => _store.write(jsonEncode({
        'waiting': [for (final o in _waiting) o.json],
        'counter': _counter,
        'menu': _menu,
        'config': _config,
      }));

  void _answered(String tool, Json data) {
    if (_front && (tool == 'menu_browse' || tool == 'get_tenant_config')) {
      tool == 'menu_browse'
          ? _menu = {...data, 'savedAt': DateTime.now().toIso8601String()}
          : _config = data;
      _save().catchError((_) {}); // only a copy; the next one may work
    }
    if (_online) return;
    _online = true;
    notifyListeners();
    unawaited(sync());
  }

  void _lost() {
    if (!_online) return;
    _online = false;
    notifyListeners();
  }

  /// The server's rules, as far as this phone can check them.
  Json quote(List<Json> lines, String orderType) {
    final p = _session.tenantConfig!.publicConfig;
    final d = (p['delivery'] as Map?) ?? const {};
    final bands = d['bands'];
    final firstBand = bands is List && bands.isNotEmpty ? bands.first : null;
    int? whole(Object? v) => v is num ? v.toInt() : null;
    final items = {for (final i in menu) i.id: i};
    return quoteCart(
      lines: [
        for (final l in lines) _price(items[l['itemId']]!, l),
      ],
      orderType: orderType,
      gst: (p['gst'] as Map?)?.cast() ?? const {},
      deliveryChargePaise: whole(d['flat_charge_paise']) ??
          whole(firstBand is Map ? firstBand['charge_paise'] : null) ?? 0,
      freeAbovePaise: whole(d['free_above_paise']),
      minimumOrderPaise: whole(p['minimum_order_paise']) ?? 0,
    );
  }

  Json _price(MenuItem item, Json line) {
    final (size, addons) = _chosen(item, line);
    return {
      'item_id': item.id,
      'name': item.name,
      'qty': line['qty'],
      'gst_rate_bp': item.gstRateBp,
      'unit_price_paise': (size?.pricePaise ?? item.pricePaise) +
          addons.fold(0, (a, x) => a + x.pricePaise),
    };
  }

  (MenuOption?, List<MenuOption>) _chosen(MenuItem item, Json line) => (
        item.variants.where((v) => v.id == line['variantId']).firstOrNull,
        item.addons
            .where((a) => (line['addonIds'] as List? ?? const []).contains(a.id))
            .toList(),
      );

  void _checkZone(Json? address) {
    final d = _session.tenantConfig!.publicConfig['delivery'];
    List<String> list(String key) => d is Map && d[key] is List
        ? [for (final v in d[key] as List) '$v'.trim().toLowerCase()]
        : const [];
    final pincodes = list('service_pincodes'), areas = list('service_areas');
    if (address == null || pincodes.isEmpty && areas.isEmpty) return;
    final area = '${address['area'] ?? address['city'] ?? ''}'.trim().toLowerCase();
    if (pincodes.contains('${address['pincode'] ?? ''}'.trim()) ||
        areas.contains(area)) {
      return;
    }
    throw const MoneyException('OUTSIDE_DELIVERY_AREA',
        'This address is outside the delivery area.');
  }

  /// Puts [order] (the arguments of order_manual_create) on the waiting
  /// list. Throws when the phone could not save it.
  Future<OfflineOrder> capture(String key, Json order) async {
    if (!ready) throw const MoneyException('OFFLINE', 'No saved menu on this phone.');
    final again = _waiting.where((o) => o.key == key).firstOrNull;
    if (again != null) return again;
    final lines = (order['lines'] as List).cast<Json>();
    if (order['orderType'] == 'delivery') {
      _checkZone((order['address'] as Map?)?.cast());
    }
    final q = quote(lines, order['orderType'] as String);
    final items = {for (final i in menu) i.id: i};
    final quoted = (q['lines'] as List).cast<Json>();
    final total = q['grand_total_paise'] as int;
    final entry = OfflineOrder({
      'key': key,
      'number': '${_tag()}-${_counter + 1}',
      'capturedAt': DateTime.now().toUtc().toIso8601String(),
      'tenantId': _session.tenantConfig!.tenantId,
      'order': {
        ...order,
        if (order['paymentCollected'] != null)
          'paymentCollected': {
            ...(order['paymentCollected'] as Map),
            'amountPaise': total,
          },
      },
      'shown': {
        'totalPaise': total,
        'deliveryPaise': (q['delivery'] as Map?)?['charge_paise'] ?? 0,
        'lines': [
          for (final l in quoted)
            {'name': l['name'], 'unitPricePaise': l['unit_price_paise']},
        ],
      },
      'quote': q,
      'items': [
        for (final (i, l) in lines.indexed)
          {
            'name': quoted[i]['name'],
            'variantName': _chosen(items[l['itemId']]!, l).$1?.name,
            'addons': [
              for (final a in _chosen(items[l['itemId']]!, l).$2)
                {'name': a.name},
            ],
            'qty': l['qty'],
            'note': l['note'],
            'unitPricePaise': quoted[i]['unit_price_paise'],
            'lineTotalPaise': quoted[i]['line_total_paise'],
            'gstRateBp': quoted[i]['gst_rate_bp'],
          },
      ],
    });
    _waiting.add(entry);
    _counter++;
    try {
      await _save();
    } catch (_) {
      _waiting.remove(entry);
      throw const MoneyException('NOT_SAVED',
          'This phone could not save the order. Write it on paper.');
    }
    notifyListeners();
    return entry;
  }

  /// Four characters that tell this phone from the others.
  String _tag() {
    final id = _session.api.deviceInstallationId.replaceAll('android-', '');
    return id.length < 4 ? 'APP' : id.substring(0, 4).toUpperCase();
  }

  Future<void> mark(OfflineOrder o, {bool? kotPrinted, bool? handedOver}) async {
    if (kotPrinted != null) o.json['kotPrinted'] = kotPrinted;
    if (handedOver != null) o.json['handedOver'] = handedOver;
    await _save();
    notifyListeners();
  }

  /// Sends everything that waits, oldest first. Safe to call at any time:
  /// the server knows each order by its key.
  Future<void> sync() async {
    if (_syncing || !_session.isLoggedIn || !_front) return;
    final todo = _mine;
    if (todo.isEmpty) return;
    _syncing = true;
    try {
      for (final o in todo) {
        final Json res;
        try {
          res = await _session.api.tool('offline_order_sync', {
            'offlineKey': o.key,
            'offlineNumber': o.number,
            'capturedAt': o.capturedAt,
            'order': o.order,
            'shown': o.shown,
            'kotPrinted': o.kotPrinted,
            'handedOver': o.handedOver,
          });
        } on ApiException catch (e) {
          if (e.isConnection || !_session.isLoggedIn ||
              e.code == 'RATE_LIMITED') {
            return; // The rest would fail too.
          }
          o.json['error'] = e.message;
          continue;
        }
        final order = res['order'];
        if (order is Map) {
          if (o.kotPrinted) {
            _session.kotPrinter.remember([order['orderId'] as String]);
          }
          sent.insert(0, '${o.number} is now order ${order['orderNumber']}');
        } else {
          sent.insert(0, res['status'] == 'discarded'
              ? '${o.number} was dropped by the owner or manager'
              : '${o.number} needs a decision by the owner or manager');
          unawaited(_session.attention.refresh());
        }
        _waiting.remove(o);
        await _save();
        notifyListeners();
      }
    } catch (_) {
      // Could not write to the phone: sending again later does no harm.
    } finally {
      _syncing = false;
      notifyListeners();
    }
    _session.tick.value++;
  }
}
