// The waiting list on the phone, against a small server that speaks the Core
// envelope and can be "unreachable", slow to forget, or refuse.
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/api/models.dart';
import 'package:restaurent/offline/money.dart';
import 'package:restaurent/offline/offline_desk.dart';
import 'package:restaurent/platform/device.dart';
import 'package:restaurent/printer/printer_transport.dart';
import 'package:restaurent/state/app_session.dart';

class _FullPhone extends MemorySecureStore {
  bool full = false;
  @override
  Future<void> write(String v) async {
    if (full) throw const FileSystemException('no space');
    return super.write(v);
  }
}

void main() {
  late HttpServer server;
  late List<Json> received;
  late String mode; // ok | down | refuse | conflict
  late String tenant;
  late _FullPhone kept;

  setUp(() async {
    received = [];
    mode = 'ok';
    tenant = 't1';
    kept = _FullPhone();
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      final tool = req.uri.pathSegments.last;
      final args = jsonDecode(await utf8.decoder.bind(req).join()) as Map;
      req.response.headers.contentType = ContentType.json;
      void answer(Object data) =>
          req.response.write(jsonEncode({'ok': true, 'data': data}));
      if (mode == 'down') {
        req.response.statusCode = 503;
        req.response.write('<html>gateway</html>');
      } else if (tool == 'get_tenant_config') {
        answer({
          'tenantId': tenant, 'tenantSlug': 'demo', 'branches': <Object>[],
          'configVersion': 1, 'role': 'cashier',
          'public': {
            'display_name': 'Demo',
            'modules': {'offline_orders': true},
            'delivery': {
              'flat_charge_paise': 3000, 'free_above_paise': 50000,
              'service_pincodes': ['524201'],
            },
          },
        });
      } else if (tool == 'menu_browse') {
        answer({
          'items': [
            {
              'id': 'dosa', 'name': 'Dosa', 'pricePaise': 9000, 'gstRateBp': 500,
              'variants': [{'id': 'big', 'name': 'Big', 'pricePaise': 12000}],
              'addons': [{'id': 'ghee', 'name': 'Ghee', 'pricePaise': 1500}],
            },
          ],
        });
      } else if (tool == 'offline_order_sync') {
        received.add(args.cast());
        if (mode == 'refuse') {
          req.response.statusCode = 403;
          req.response.write(jsonEncode({'ok': false,
            'error': {'code': 'FORBIDDEN_SCOPE', 'message': 'wrong branch'}}));
        } else {
          answer(mode == 'conflict'
              ? {'status': 'conflict', 'conflict': <String, Object>{}}
              : {'status': 'synced',
                  'order': {'orderId': 'x', 'orderNumber': 105}});
        }
      } else {
        answer(<String, Object>{});
      }
      await req.response.close();
    });
  });
  tearDown(() => server.close(force: true));

  Future<AppSession> phone() async {
    final s = AppSession(
        store: MemorySecureStore(), offlineStore: kept,
        printer: FakePrinterTransport());
    await s.restore();
    s.settings.baseUrl = 'http://127.0.0.1:${server.port}';
    s.api.token = 'token';
    s.login(const AuthSession(token: 'token', role: StaffRole.cashier,
        branchId: 'b1', tenantSlug: 'demo'));
    if (mode != 'down') {
      await s.loadTenantConfig();
      await s.api.menuItems();
    } else {
      s.tenantConfig = s.offline.configFor('demo');
    }
    return s;
  }

  Json order({Json more = const {}}) => {
        'entry': 'walk_in', 'orderType': 'takeaway',
        'paymentMethod': 'pay_at_counter',
        'lines': <Json>[
          {'itemId': 'dosa', 'variantId': 'big', 'addonIds': ['ghee'], 'qty': 2},
        ],
        ...more,
      };

  test('kept over a restart, sent once, with what the customer was told',
      () async {
    var s = await phone();
    mode = 'down';
    await expectLater(s.api.menuItems(), throwsA(anything));
    expect(s.offline.online, isFalse);
    final o = await s.offline.capture('k1', order(more: {
      'paymentCollected': {'method': 'cash'},
    }));
    expect(o.totalPaise, 27000);
    // A second tap is the same order.
    expect((await s.offline.capture('k1', order())).number, o.number);
    expect(o.bill('Demo').toText(), contains('Taken without internet'));
    expect(o.kot('Demo').toText(), isNot(contains('Rs')));

    s = await phone(); // restarted, still no internet
    expect(s.offline.waiting.single.number, o.number);
    await s.offline.sync();
    expect(s.offline.waiting, hasLength(1));

    mode = 'ok';
    await s.offline.sync();
    expect(s.offline.waiting, isEmpty);
    expect(s.offline.sent.single, '${o.number} is now order 105');
    final sent = received.single;
    expect(sent['offlineKey'], 'k1');
    expect(sent['shown'], {
      'totalPaise': 27000, 'deliveryPaise': 0,
      'lines': [{'name': 'Dosa', 'unitPricePaise': 13500}],
    });
    expect((sent['order'] as Map)['paymentCollected'],
        {'method': 'cash', 'amountPaise': 27000});
    expect((await phone()).offline.waiting, isEmpty);
  });

  test('a refusal keeps the order, a conflict hands it to the owner', () async {
    final s = await phone();
    await s.offline.capture('k1', order());
    mode = 'refuse';
    await s.offline.sync();
    expect(s.offline.waiting.single.error, 'wrong branch');
    mode = 'conflict';
    await s.offline.sync();
    expect(s.offline.waiting, isEmpty);
    expect(s.offline.sent.single, contains('needs a decision'));
  });

  test('orders never go to another restaurant', () async {
    await (await phone()).offline.capture('k1', order());
    tenant = 't2';
    final other = await phone();
    await other.offline.sync();
    expect(received, isEmpty);
    expect(other.offline.waiting, hasLength(1));
  });

  test('a phone that cannot save says so', () async {
    final s = await phone();
    kept.full = true;
    await expectLater(s.offline.capture('k1', order()),
        throwsA(isA<MoneyException>().having((e) => e.code, 'code', 'NOT_SAVED')));
    expect(s.offline.waiting, isEmpty);
  });

  test('delivery charge and area as on the server', () async {
    final s = await phone();
    final o = await s.offline.capture('k1', order(more: {
      'orderType': 'delivery', 'address': {'line1': 'x', 'pincode': '524201'},
    }));
    expect(o.totalPaise, 30000);
    await expectLater(
        s.offline.capture('k2', order(more: {
          'orderType': 'delivery', 'address': {'line1': 'x', 'pincode': '500001'},
        })),
        throwsA(isA<MoneyException>()));
    expect(OfflineDesk.frontRoles, isNot(contains(StaffRole.chef)));
  });
}
