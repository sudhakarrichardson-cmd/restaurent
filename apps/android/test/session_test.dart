// The session, KOT printing and order buttons, against a small local server
// that speaks the Core envelope.
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/api/models.dart';
import 'package:restaurent/platform/device.dart';
import 'package:restaurent/printer/printer_transport.dart';
import 'package:restaurent/screens/order_actions.dart';
import 'package:restaurent/state/app_session.dart';

class _BrokenPrinter implements PrinterTransport {
  bool broken = false;
  final List<String> jobs = [];
  @override
  Future<void> printBytes(List<int> bytes, {required String address}) async {
    if (broken) throw PrinterUnavailable('Out of paper');
    jobs.add(utf8.decode(bytes, allowMalformed: true));
  }
}

void main() {
  late HttpServer server;
  late List<Json> kots;
  late bool tokenOk;

  Json kot(int n, [String state = 'accepted']) => {
        'orderId': 'o$n', 'orderNumber': n, 'state': state,
        'orderType': 'takeaway',
        'items': [{'name': 'Dosa', 'qty': 1, 'addons': <Object>[]}],
      };

  setUp(() async {
    kots = [];
    tokenOk = true;
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      await req.drain<void>();
      req.response.headers.contentType = ContentType.json;
      req.response.statusCode = tokenOk ? 200 : 401;
      req.response.write(jsonEncode(tokenOk
          ? {'ok': true, 'data': {'orders': kots}}
          : {'ok': false, 'error': {'code': 'UNAUTHENTICATED',
              'message': 'bearer token expired'}}));
      await req.response.close();
    });
  });
  tearDown(() => server.close(force: true));

  Future<AppSession> signedIn(SecureStore store, PrinterTransport printer) async {
    final s = AppSession(store: store, printer: printer);
    s.settings.baseUrl = 'http://127.0.0.1:${server.port}';
    s.api.token = 'tok';
    s.login(AuthSession(token: 'tok', role: StaffRole.cashier,
        branchId: 'b1', tenantSlug: 'demo',
        expiresAt: DateTime.now().add(const Duration(hours: 1)).toIso8601String()));
    s.setPrinter('00:11:22:33:44:55');
    return s;
  }

  test('login, printer and installation id survive a restart', () async {
    final store = MemorySecureStore();
    final before = await signedIn(store, FakePrinterTransport());
    final after = AppSession(store: store, printer: FakePrinterTransport());
    await after.restore();
    expect(after.isLoggedIn, isTrue);
    expect(after.role, StaffRole.cashier);
    expect(after.branchId, 'b1');
    expect(after.settings.printerAddress, '00:11:22:33:44:55');
    expect(after.api.deviceInstallationId, before.api.deviceInstallationId);
  });

  test('an expired or damaged save means logging in again', () async {
    final store = MemorySecureStore();
    await signedIn(store, FakePrinterTransport());
    final saved = jsonDecode(store.value!) as Map<String, dynamic>;
    saved['expiresAt'] = '2020-01-01T00:00:00Z';
    for (final value in [jsonEncode(saved), '{broken']) {
      final s = AppSession(
          store: MemorySecureStore(value), printer: FakePrinterTransport());
      await s.restore();
      expect(s.isLoggedIn, isFalse);
    }
  });

  test('a refused token logs out, says why, and keeps the printer', () async {
    final s = await signedIn(MemorySecureStore(), FakePrinterTransport());
    await s.kotPrinter.setEnabled(true);
    tokenOk = false;
    await expectLater(s.api.kotList(), throwsA(anything));
    expect(s.isLoggedIn, isFalse);
    expect(s.signedOutMessage, contains('log in again'));
    expect(s.settings.printerAddress, isNotEmpty);
    expect(s.kotPrinter.enabled, isTrue);
  });

  test('a new server address ends the login', () async {
    final s = await signedIn(MemorySecureStore(), FakePrinterTransport());
    s.updateSettings(baseUrl: 'https://other.example', tenantSlug: 'demo');
    expect(s.isLoggedIn, isFalse);
    expect(s.api.token, isNull);
  });

  test('each kitchen order prints once, also after a restart', () async {
    final store = MemorySecureStore();
    final printer = _BrokenPrinter();
    var s = await signedIn(store, printer);
    kots = [kot(1)];
    await s.kotPrinter.setEnabled(true); // order 1 was already in the kitchen
    kots = [kot(1), kot(2), kot(3, 'ready')];
    await s.kotPrinter.poll();
    await s.kotPrinter.poll();
    expect(printer.jobs.length, 1);
    expect(printer.jobs.single, contains('Order: 2'));

    s = AppSession(store: store, printer: printer);
    await s.restore();
    await s.kotPrinter.poll();
    expect(printer.jobs.length, 1);
  });

  test('a failed print waits for Retry and loses nothing', () async {
    final printer = _BrokenPrinter();
    final s = await signedIn(MemorySecureStore(), printer);
    await s.kotPrinter.setEnabled(true);
    printer.broken = true;
    kots = [kot(1), kot(2)];
    await s.kotPrinter.poll();
    expect(s.kotPrinter.problem, 'Out of paper');
    printer.broken = false;
    await s.kotPrinter.poll(); // still waiting for a person
    expect(printer.jobs, isEmpty);
    await s.kotPrinter.retry();
    expect(printer.jobs.length, 2);
    expect(s.kotPrinter.problem, isNull);
  });

  group('order buttons', () {
    List<OrderAction> actions(String state, StaffRole role,
            {String type = 'delivery', int due = 100, String? rider}) =>
        orderActions(QueueOrder.fromJson({
          'state': state, 'orderType': type,
          'collectAmountPaise': due, 'assignedDeliveryId': rider,
        }), role);

    test('only the owner cancels once cooking has started', () {
      expect(actions('preparing', StaffRole.cashier),
          isNot(contains(OrderAction.cancel)));
      expect(actions('preparing', StaffRole.owner),
          contains(OrderAction.cancel));
    });
    test('ready: takeaway is picked up; delivery needs a person first', () {
      expect(actions('ready', StaffRole.cashier, type: 'takeaway').first,
          OrderAction.pickedUp);
      expect(actions('ready', StaffRole.cashier).first,
          OrderAction.assignDelivery);
      expect(actions('ready', StaffRole.cashier, rider: 'm1').first,
          OrderAction.outForDelivery);
    });
    test('a paid order offers no payment button', () {
      expect(actions('ready', StaffRole.owner, due: 0),
          isNot(contains(OrderAction.recordPayment)));
    });
  });

  test('rupees typed by a person become exact paise', () {
    expect(parseRupees('239'), 23900);
    expect(parseRupees('239.5'), 23950);
    expect(parseRupees('0.29'), 29);
    for (final bad in ['', '-1', '1.234', 'abc', '1e9']) {
      expect(parseRupees(bad), isNull, reason: bad);
    }
  });
}
