// The Phase 1 checklist through the real app, tapped like a person would.
// Shared by integration_test/phase1_test.dart (Android emulator or phone) and
// test/phone_flow_test.dart (this computer, no Android). Needs Core with
// email codes and scripts/phone-test-helper.mjs; see .github/workflows/ci.yml.
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/api/api_client.dart';
import 'package:restaurent/api/models.dart';
import 'package:restaurent/main.dart';
import 'package:restaurent/platform/device.dart';
import 'package:restaurent/printer/printer_transport.dart';
import 'package:restaurent/state/app_session.dart';

const _slug = 'demo-dosa-house';
const _staffMail = 'staff@example.com'; // DEMO_LOGIN_EMAIL of the test Core
const owner = '+919000000011', manager = '+919000000012',
    cashier = '+919000000013', chef = '+919000000014',
    rider = '+919000000015', rider2 = '+919000000016',
    customer = '+919000000021';

/// Stands in for the 80mm printer and keeps what it was sent.
class RecordingPrinter implements PrinterTransport {
  bool broken = false;
  final List<String> jobs = [];
  @override
  Future<void> printBytes(List<int> bytes, {required String address}) async {
    if (broken) throw PrinterUnavailable('Could not reach the printer.');
    jobs.add(latin1
        .decode(bytes)
        .replaceAll(RegExp('\x1b@|\x1b[!aEdtMR].|\x1d[!VBL].|\x1c.'), '')
        .replaceAll(RegExp('[\x00-\x09\x0b-\x1f]'), ''));
  }
}

class PhoneFlow {
  PhoneFlow(this.t, {required this.core, required this.helper,
      required this.inviteCode, required this.ownerCode, this.store});
  final WidgetTester t;
  final String core, helper, inviteCode, ownerCode;
  final SecureStore? store;

  final printer = RecordingPrinter();
  late AppSession app;
  final failed = <String>[];
  final _http = HttpClient();
  late RestaurantApi web; // a customer's web shop

  // ---- small tools --------------------------------------------------------

  Future<Map<String, dynamic>> _ask(String path, [String body = '']) async {
    final req = await _http.postUrl(Uri.parse('$helper$path'));
    req.add(utf8.encode(body));
    final text = await (await req.close()).transform(utf8.decoder).join();
    return (jsonDecode(text) as Map).cast<String, dynamic>();
  }

  Future<String?> mailed(String to, {int wait = 10000}) async =>
      (await _ask('/code?to=${Uri.encodeQueryComponent(to)}&wait=$wait'))['code']
          as String?;

  Future<void> shot(String name) async {
    await pause(500);
    await _ask('/shot?name=$name');
  }

  Future<void> pause([int ms = 300]) async {
    for (var i = 0; i < ms; i += 100) {
      await t.pump(const Duration(milliseconds: 100));
    }
  }

  bool has(Finder f) {
    try {
      return f.evaluate().isNotEmpty;
    } on StateError {
      return false;
    } on TypeError {
      return false; // looked at while the page was being rebuilt
    }
  }

  Future<void> until(bool Function() ready, String what) async {
    final stop = DateTime.now().add(const Duration(seconds: 25));
    while (!ready()) {
      if (DateTime.now().isAfter(stop)) throw TestFailure('No $what');
      await pause(200);
    }
  }

  Future<void> see(String text) =>
      until(() => has(find.textContaining(text)), '"$text" on the screen');

  /// Scrolls the page until [f] exists: lists build only what is near.
  Future<void> reveal(Finder f) async {
    for (final step in [-300.0, 300.0]) {
      for (var i = 0; i < 40 && !has(f); i++) {
        final page = find.byWidgetPredicate((w) =>
            w is Scrollable && w.axisDirection == AxisDirection.down)
            .hitTestable();
        if (!has(page)) break;
        final state = t.state<ScrollableState>(page.last);
        final p = state.position;
        final next = (p.pixels - step).clamp(p.minScrollExtent, p.maxScrollExtent);
        if (next == p.pixels) break;
        p.jumpTo(next);
        await pause(100);
      }
    }
  }

  bool _enabled(Finder f) => find
      .ancestor(
          of: f.first,
          matching: find.byWidgetPredicate((w) =>
              w is ButtonStyleButton && w.onPressed == null ||
              w is PopupMenuButton && !w.enabled ||
              w is SwitchListTile && w.onChanged == null),
          matchRoot: true)
      .evaluate()
      .isEmpty;

  /// Scrolls just enough to reach [f], which may be redrawn meanwhile.
  Future<void> bring(Finder f) async {
    for (var i = 0; i < 5 && !has(f.hitTestable()); i++) {
      try {
        await t.ensureVisible(f);
      } catch (_) {
        // Rebuilt at that moment; look again.
      }
      await pause(300);
    }
  }

  Future<void> tap(Finder f) async {
    for (var i = 0; i < 10 && !has(f); i++) {
      await pause(200);
    }
    if (!has(f)) await reveal(f);
    await until(() => has(f) && _enabled(f), 'button ${f.describeMatch(Plurality.one)}');
    await bring(f.first);
    await until(() => has(f.first.hitTestable()), 'free button ${f.describeMatch(Plurality.one)}');
    await t.tap(f.first);
    await pause(400);
  }

  Future<void> tapText(String text) => tap(find.text(text));

  Future<void> type(String label, String text) async {
    final f = find.widgetWithText(TextField, label);
    if (!has(f)) await reveal(f);
    await until(() => has(f), 'field "$label"');
    await bring(f.last);
    await t.enterText(f.last, text);
    await pause();
    FocusManager.instance.primaryFocus?.unfocus();
    await pause();
  }

  Finder card(int n) =>
      find.ancestor(of: find.text('#$n'), matching: find.byType(Card));
  Finder inCard(int n, String text) =>
      find.descendant(of: card(n), matching: find.text(text));
  Future<void> cardShown(int n) async {
    app.tick.value++;
    await pause(600);
    await reveal(find.text('#$n'));
    await until(() {
      if (!has(find.text('#$n'))) app.tick.value++;
      return has(find.text('#$n'));
    }, 'order $n');
  }
  Future<void> gone(int n) =>
      until(() => !has(find.text('#$n')), 'order $n leaving the list');
  Future<void> more(int n, String label) async {
    await tap(find.descendant(
        of: card(n), matching: find.byTooltip('More for order $n')));
    await tap(find.text(label).last);
  }

  Future<void> ticket(String name) => _ask('/ticket?name=$name', printer.jobs.last);

  // ---- people -------------------------------------------------------------

  Future<void> login(String phone, {String email = _staffMail}) async {
    await tapText('Already activated? Log in with OTP');
    await type('Mobile number', phone);
    await tapText('Send OTP');
    await until(() => has(find.text('Email for the login code')), 'email field');
    await type('Email for the login code', email);
    await tapText('Send OTP');
    await until(() => has(find.text('Verify & login')), 'code field');
  }

  Future<void> loginDone(String phone) async {
    await login(phone);
    await type('OTP', (await mailed(_staffMail))!);
    await tapText('Verify & login');
    await until(() => app.isLoggedIn, 'login of $phone');
    _who = phone;
    await pause(1200);
  }

  /// Makes [phone] the person using the app, whoever was before.
  Future<void> be(String phone) async {
    if (app.isLoggedIn && _who == phone) return;
    if (app.isLoggedIn) await logout();
    await loginDone(phone);
  }
  String? _who;

  Future<void> logout() async {
    await tap(find.byTooltip('Settings'));
    await tapText('Log out');
    await until(() => !app.isLoggedIn, 'logout');
    await pause(500);
  }

  Future<void> activate(String phone, String code, String email) async {
    await type('Mobile number', phone);
    await type('Activation code', code);
    await tapText('Send OTP');
    await until(() => has(find.text('Email for the login code')), 'email field');
    await type('Email for the login code', email);
    await tapText('Send OTP');
    await until(() => has(find.text('Activate')), 'the Activate button');
    await type('OTP', (await mailed(email))!);
    await tapText('Activate');
    await until(() => app.isLoggedIn, 'activation of $phone');
    await pause(1200);
  }

  Future<RestaurantApi> apiAs(String phone) async {
    final api = RestaurantApi(ApiSettings(baseUrl: core));
    await api.requestOtp(phone: phone, tenantSlug: _slug, email: _staffMail);
    final code = await mailed(_staffMail);
    final req = await _http.postUrl(Uri.parse('$core/api/auth/otp/verify'));
    req.headers.contentType = ContentType.json;
    req.write(jsonEncode({'phone': phone, 'tenantSlug': _slug, 'code': code}));
    final body = await (await req.close()).transform(utf8.decoder).join();
    api.token = ((jsonDecode(body) as Map)['data'] as Map)['token'] as String;
    return api;
  }

  Future<({int number, String id})> webOrder(
      {bool delivery = true, String? note, String pincode = '524201',
      String city = 'Kavali',
      int qty = 1, String item = 'Masala Dosa', String? slotId}) async {
    final m = (await web.menuItems()).firstWhere((i) => i.name == item);
    final r = await web.tool('order_place', {
      'orderType': delivery ? 'delivery' : 'takeaway',
      'paymentMethod': delivery ? 'cash_on_delivery' : 'pay_at_counter',
      'lines': [
        {'itemId': m.id, 'qty': qty,
          if (m.variants.isNotEmpty) 'variantId': m.variants.first.id}
      ],
      if (delivery) 'address': {'line1': '12 Demo Street', 'area': city,
          'city': city, 'pincode': pincode},
      'customer': {'name': 'Ravi (demo)'},
      if (note != null) 'note': note,
      if (slotId != null) 'slotId': slotId,
      'idempotencyKey': newUuid(),
    });
    return (number: r['orderNumber'] as int, id: r['orderId'] as String);
  }

  Future<String> refused(Future<Object?> Function() work) async {
    try {
      await work();
    } on ApiException catch (e) {
      return e.code;
    }
    throw TestFailure('Was allowed, but must be refused');
  }

  /// One line of the report. A failure is noted and the next part goes on.
  Future<void> part(String name, Future<void> Function() work) async {
    Object? error;
    try {
      await work();
    } catch (e, stack) {
      error = e;
      debugPrint('$name: $e\n${stack.toString().split('\n').take(6).join('\n')}');
      failed.add('$name: $e');
      await shot('FAILED-$name');
    }
    await _ask('/result', jsonEncode({'name': name, 'ok': error == null,
        if (error != null) 'error': '$error'.split('\n').take(6).join(' ')}));
    // Back to a known place, whatever happened.
    if (error != null) {
      printer.broken = false;
      app.logout();
      await t.pumpWidget(const SizedBox());
      await pause();
      await t.pumpWidget(RestaurentApp(session: app));
      await pause(800);
    }
  }

  // ---- the checklist ------------------------------------------------------

  Future<void> run() async {
    // The phone's own keyboard would overwrite typed text now and then;
    // scripts/emulator-by-hand.mjs types with a real one.
    t.testTextInput.register();
    app = AppSession(store: store, printer: printer);
    await t.pumpWidget(RestaurentApp(session: app));
    await pause(1500);

    await part('app-setup', () async {
      await see('Activate this device');
      await shot('01-first-start');
      await tap(find.byTooltip('Server settings'));
      await type('Core server base URL', core);
      await type('Restaurant slug', _slug);
      await shot('02-server-settings');
      await tapText('Save');
      await tap(find.byType(BackButton));
      await see('Server: $core');
    });

    await part('activate-new-cashier', () async {
      await activate('+919000000098', inviteCode, 'new.cashier@example.com');
      expect(app.role, StaffRole.cashier);
      await see('Demo Dosa House');
      await shot('03-new-cashier-activated');
      await logout();
    });

    await part('activate-new-owner', () async {
      await activate('+919000000099', ownerCode, 'new.owner@example.com');
      expect(app.role, StaffRole.owner);
      await logout();
    });

    await part('email-login-rules', () async {
      await login(cashier, email: 'thief@example.com');
      await shot('04-email-login');
      expect(await mailed('thief@example.com', wait: 3000), isNull,
          reason: 'a code went to an address that is not on the account');
      await tap(find.byType(BackButton));
      await login(cashier);
      final code = (await mailed(_staffMail))!;
      await type('OTP', code == '000000' ? '111111' : '000000');
      await tapText('Verify & login');
      await pause(1500);
      expect(app.isLoggedIn, isFalse);
      await shot('05-wrong-code');
      await type('OTP', code);
      await tapText('Verify & login');
      await until(() => app.isLoggedIn, 'login with the right code');
      _who = cashier;
      await pause(1000);
    });

    web = await apiAs(customer);

    final first = await webOrder(note: 'Ring the bell', qty: 2);
    await part('accept-and-print-kot', () async {
      await be(cashier);
      app.setPrinter('00:11:22:33:44:55');
      await app.kotPrinter.setEnabled(true);
      await cardShown(first.number);
      await see('Note: Ring the bell');
      await shot('06-cashier-new-order');
      await tap(inCard(first.number, 'Accept'));
      await until(() => printer.jobs.isNotEmpty, 'printed KOT');
      final kot = printer.jobs.single;
      expect(kot, contains('Order: ${first.number}'));
      expect(kot, contains('Masala Dosa'));
      expect(kot, contains('Ring the bell'));
      expect(kot, isNot(matches(RegExp(r'Rs|₹|\d+\.\d\d'))));
      await ticket('kot');
      await cardShown(first.number);
      await shot('07-accepted-with-invoice');
    });

    await part('reject-order', () async {
      await be(cashier);
      final o = await webOrder(delivery: false);
      await cardShown(o.number);
      await tap(inCard(o.number, 'Reject'));
      await type('Reason (customer sees this)', 'Kitchen is closing');
      await tapText('Reject order');
      await gone(o.number);
      final s = await web.tool('order_status', {'orderId': o.id});
      expect(s['state'], 'rejected');
    });

    await part('phone-order', () async {
      await be(cashier);
      final before = printer.jobs.length;
      await tapText('Take Order');
      await type('Customer name', 'Lakshmi (demo)');
      await type('Customer phone', '9000000055');
      await type('House / street', '4 Market Road');
      await type('Area / locality', 'Kavali');
      await type('Pincode', '524201');
      final row = find.ancestor(
          of: find.textContaining('Filter Coffee'), matching: find.byType(Card));
      if (!has(row)) await reveal(row);
      for (var i = 0; i < 3; i++) {
        await tap(find.descendant(
            of: row, matching: find.byIcon(Icons.add_circle_outline)));
      }
      await type('Note for kitchen (optional)', 'Less sugar');
      await reveal(find.textContaining('Bill (server quote)'));
      await see('Bill (server quote)');
      await shot('08-take-phone-order');
      await tapText('Place manual order');
      await until(() => printer.jobs.length > before, 'KOT of the phone order');
      expect(printer.jobs.last, contains('Filter Coffee'));
      expect(printer.jobs.last, contains('Less sugar'));
    });

    await part('walk-in-order-paid', () async {
      await be(cashier);
      final before = printer.jobs.length;
      if (has(find.text('Take Order'))) await tapText('Take Order');
      await reveal(find.text('Walk-in'));
      await tapText('Walk-in');
      await tapText('Takeaway');
      final row = find.ancestor(
          of: find.textContaining('Masala Dosa'), matching: find.byType(Card));
      if (!has(row)) await reveal(row);
      await tap(find.descendant(
          of: row, matching: find.byIcon(Icons.add_circle_outline)));
      await tapText('Payment already collected');
      await tapText('Place manual order');
      await until(() => printer.jobs.length > before, 'KOT of the walk-in');
      await tapText('Orders');
      await pause(800);
    });

    await part('printer-off-and-retry', () async {
      await be(cashier);
      final before = printer.jobs.length;
      printer.broken = true;
      final o = await webOrder(delivery: false);
      await cardShown(o.number);
      await tap(inCard(o.number, 'Accept'));
      await see('KOT printing stopped');
      await shot('09-printer-problem');
      printer.broken = false;
      await tap(find.text('Retry'));
      await until(() => printer.jobs.length == before + 1, 'KOT after Retry');
      expect(printer.jobs.last, contains('Order: ${o.number}'));
      app.tick.value++;
      await pause(2000);
      expect(printer.jobs.length, before + 1, reason: 'printed twice');
      await logout();
    });

    await part('chef-without-prices', () async {
      await be(chef);
      await cardShown(first.number);
      expect(find.textContaining('₹'), findsNothing);
      expect(find.textContaining('Rs'), findsNothing);
      await shot('10-chef');
      await tap(inCard(first.number, 'Start preparing'));
      await until(() => has(inCard(first.number, 'Mark ready')), 'Mark ready');
      await tap(inCard(first.number, 'Mark ready'));
      await gone(first.number);
      await logout();
    });

    await part('assign-and-gst-bill', () async {
      await be(cashier);
      app.setPrinter('00:11:22:33:44:55');
      await cardShown(first.number);
      await tap(inCard(first.number, 'Assign delivery person'));
      await until(() => has(find.byType(SimpleDialogOption)), 'delivery staff');
      await shot('11-assign-delivery');
      await tap(find.ancestor(
          of: find.textContaining(rider.substring(9)), matching: find.byType(SimpleDialogOption)));
      await cardShown(first.number);
      final before = printer.jobs.length;
      await more(first.number, 'Print bill');
      await until(() => printer.jobs.length > before, 'bill');
      final bill = printer.jobs.last;
      expect(bill, contains('TAX INVOICE'));
      expect(bill, contains('37ABCDE1234F1Z5'));
      expect(bill, matches(RegExp(r'Invoice: DEM/\d\d-\d\d/\d{6}')));
      expect(bill, contains('CGST'));
      expect(bill, contains('SGST'));
      await ticket('bill');
      app.setPrinter('');
      await more(first.number, 'Print bill');
      await see('preview, no printer chosen');
      await shot('12-bill-preview');
      await tapText('Close');
      await logout();
    });

    await part('delivery-sees-only-own', () async {
      await be(rider2);
      await see('No deliveries assigned to you.');
      await logout();
    });

    await part('deliver-and-collect', () async {
      await be(rider);
      await cardShown(first.number);
      await shot('13-delivery');
      await tapText('Picked up from restaurant');
      await tapText('Could not deliver');
      await type('Reason', 'Customer not reachable');
      await tapText('Save');
      await tapText('Try again');
      await tapText('Collect and deliver');
      await shot('14-collect-money');
      await tapText('Cash');
      await gone(first.number);
      final s = await web.tool('order_status', {'orderId': first.id});
      expect(s['state'], 'delivered');
      await logout();
    });

    await part('manager-screens', () async {
      await be(manager);
      await tapText('Manage');
      await see('Staff');
      expect(find.text('Restaurant settings'), findsNothing);
      expect(find.text('Activity'), findsNothing);
      await logout();
    });

    await part('owner-sales', () async {
      await be(owner);
      await see('Gross sales');
      final sales = await app.api.dailySales(_day());
      expect(sales.grossPaise, greaterThan(0));
      expect(sales.ordersInState('delivered'), 1);
      expect(sales.collectedByMethod('cash'), greaterThan(0));
      await shot('15-owner-dashboard');
    });

    await part('owner-menu', () async {
      await be(owner);
      await tapText('Menu');
      await reveal(find.text('Filter Coffee'));
      Finder at(Finder f) => find.descendant(
          of: find.ancestor(
              of: find.text('Filter Coffee'), matching: find.byType(Card)),
          matching: f);
      await tap(at(find.byTooltip('Edit price')));
      await type('Selling price (Rs.)', '55');
      await tapText('Save price');
      await until(() => has(at(find.textContaining('55'))), 'the new price');
      await shot('16-owner-menu');
      await tap(at(find.byType(Switch)));
      await until(() => !t.widget<Switch>(at(find.byType(Switch))).value, 'off');
      var item = (await web.menuItems()).where((i) => i.name == 'Filter Coffee');
      expect(item.isEmpty || !item.first.isAvailable, isTrue);
      await tap(at(find.byType(Switch)));
      await until(() => t.widget<Switch>(at(find.byType(Switch))).value, 'on');
      item = (await web.menuItems()).where((i) => i.name == 'Filter Coffee');
      expect(item.first.pricePaise, 5500);
      // A dish with sizes: the owner picks the size, customers pay it.
      final dosa = find.ancestor(
          of: find.text('Masala Dosa'), matching: find.byType(Card));
      if (!has(dosa)) await reveal(dosa);
      await tap(find.descendant(of: dosa, matching: find.byTooltip('Edit price')));
      await tap(find.textContaining('Ghee Roast •'));
      await type('Selling price (Rs.)', '165');
      await tapText('Save price');
      await until(() => has(find.textContaining('Ghee Roast Rs.165')), 'new size price');
      final sizes = (await web.menuItems()).firstWhere((i) => i.name == 'Masala Dosa').variants;
      expect(sizes.firstWhere((v) => v.name == 'Ghee Roast').pricePaise, 16500);
    });

    await part('owner-staff', () async {
      await be(owner);
      final victim = await apiAs(cashier);
      await victim.orderQueue();
      await tapText('Manage');
      await tapText('Staff');
      Finder at(Finder f) => find.descendant(
          of: find.ancestor(
              of: find.textContaining(cashier), matching: find.byType(Card)),
          matching: f);
      await reveal(find.textContaining(cashier));
      await shot('17-staff');
      await tap(at(find.byType(Switch)));
      await until(() => !t.widget<Switch>(at(find.byType(Switch))).value, 'off');
      await refused(victim.orderQueue);
      await tap(at(find.byType(Switch)));
      await until(() => t.widget<Switch>(at(find.byType(Switch))).value, 'on');
      await tap(at(find.byType(ListTile)));
      await tapText('Change login email');
      await type('Login codes go here', 'cashier.new@example.com');
      await tapText('Save');
      await see('cashier.new@example.com');
      await tapText('Invite staff');
      await type('Mobile number', '+919000000077');
      await tapText('Create code');
      await see('Give them this code');
      await shot('18-invite-code');
      await tapText('Done');
      await tap(find.byType(BackButton));
    });

    await part('module-switches', () async {
      await be(owner);
      await tapText('Manage');
      await tapText('Restaurant settings');
      await see('Web ordering');
      await shot('19-settings');
      Future<void> set(String title, {required bool on}) async {
        final tile = find.widgetWithText(SwitchListTile, title);
        if (!has(tile)) await reveal(tile);
        await tap(tile);
        await until(() {
          if (!has(tile)) return false;
          final w = t.widget<SwitchListTile>(tile);
          return w.value == on && w.onChanged != null;
        }, '"$title" to be ${on ? 'on' : 'off'}');
      }
      Future<void> whileOff(String title, Future<void> Function() check) async {
        await set(title, on: false);
        try {
          await check();
        } finally {
          await set(title, on: true);
        }
      }
      await whileOff('Web ordering', () => refused(webOrder));
      await whileOff('Phone and walk-in orders', () => refused(() async =>
          app.api.manualOrderCreate(entry: 'walk_in',
              branchId: app.tenantConfig?.branchId, customerName: '',
              customerPhone: '', orderType: 'takeaway',
              paymentMethod: 'pay_at_counter', idempotencyKey: newUuid(),
              lines: [{'itemId': (await web.menuItems())
                  .firstWhere((i) => i.name == 'Butter Naan (2 pc)').id, 'qty': 2}])));
      final slot = (await web.availableSlots()).first.id;
      await whileOff('Scheduled orders',
          () => refused(() => webOrder(slotId: slot)));
      await whileOff('Delivery', () => refused(webOrder));
      await whileOff('Takeaway', () => refused(() => webOrder(delivery: false)));
      await webOrder(delivery: false); // everything is on again
    });

    await part('delivery-rules', () async {
      await be(owner);
      if (!has(find.byType(BackButton))) {
        await tapText('Manage');
        await tapText('Restaurant settings');
      }
      await refused(() => webOrder(pincode: '500001', city: 'Hyderabad'));
      await tapText('Minimum order');
      await type('Rupees', '500');
      await tapText('Save');
      await see('Rs.500.00');
      await refused(webOrder);
      await tapText('Minimum order');
      await type('Rupees', '99');
      await tapText('Save');
      await see('Rs.99.00');
      await webOrder(delivery: false);
    });

    await part('gst-off-gives-plain-bill', () async {
      await be(owner);
      if (!has(find.byType(BackButton))) {
        await tapText('Manage');
        await tapText('Restaurant settings');
      }
      final tile = find.widgetWithText(SwitchListTile, 'Charge GST');
      if (!has(tile)) await reveal(tile);
      await tap(tile);
      await until(() => has(tile) && !t.widget<SwitchListTile>(tile).value, 'off');
      final o = await webOrder(delivery: false);
      await app.api.orderAccept(o.id);
      final q = (await app.api.orderQueue()).firstWhere((x) => x.orderId == o.id);
      expect(q.invoice?.type ?? '', isNot('tax_invoice'));
      await pause(600);
      await tap(tile);
      await until(() => has(tile) && t.widget<SwitchListTile>(tile).value, 'on');
      await tap(find.byType(BackButton));
    });

    await part('gst-details', () async {
      await be(owner);
      if (!has(find.text('GST details'))) await tapText('Manage');
      await tapText('GST details');
      await see('37ABCDE1234F1Z5');
      await tapText('Main Branch');
      await type('GSTIN', '37WRONG');
      await tapText('Save');
      await pause(1200);
      await see('GST details, Main Branch'); // still open: refused
      await shot('20-gst-refused');
      await type('GSTIN', '37ABCDE1234F1Z5');
      await tapText('Save');
      await until(() => !has(find.text('GST details, Main Branch')), 'saved');
      await tap(find.byType(BackButton));
    });

    await part('activity-list', () async {
      await be(owner);
      if (!has(find.text('Activity'))) await tapText('Manage');
      await tapText('Activity');
      await until(() => has(find.byType(ExpansionTile)), 'activity');
      await shot('21-activity');
      final names = <String>{};
      String? cursor;
      do {
        final page = await app.api.auditList(cursor: cursor);
        names.addAll(page.entries.map((e) => e.action));
        cursor = page.nextCursor;
      } while (cursor != null);
      for (final word in ['order', 'config', 'staff', 'menu', 'payment']) {
        expect(names.any((n) => n.contains(word)), isTrue,
            reason: 'no "$word" in $names');
      }
      await tap(find.byType(BackButton));
    });

    await part('owner-cancels-while-cooking', () async {
      await be(owner);
      final o = await webOrder(delivery: false);
      await app.api.orderAccept(o.id);
      await app.api.orderKitchenUpdate(o.id, 'preparing');
      await tapText('Orders');
      await cardShown(o.number);
      await more(o.number, 'Cancel order');
      await type('Reason', 'Out of batter');
      await tapText('Cancel order');
      await gone(o.number);
    });

    await part('saved-login', () async {
      await be(owner);
      await app.save();
      final again = AppSession(store: store, printer: printer);
      await again.restore();
      expect(again.isLoggedIn, isTrue);
      expect(again.role, StaffRole.owner);
      await logout();
    });

    await t.pumpWidget(const SizedBox());
    await pause();
    _http.close();
    if (failed.isNotEmpty) fail('${failed.length} failed:\n${failed.join('\n')}');
  }

  String _day() {
    String two(int n) => n.toString().padLeft(2, '0');
    final d = DateTime.now();
    return '${d.year}-${two(d.month)}-${two(d.day)}';
  }
}
