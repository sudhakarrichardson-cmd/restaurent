// Phase 3 through the real screens and a real Core server: an order taken
// without internet, low stock to purchase order, attendance, table bookings,
// a refund and the reports. Run it like core_flow_test.dart.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/api/api_client.dart';
import 'package:restaurent/api/models.dart';
import 'package:restaurent/platform/device.dart';
import 'package:restaurent/state/app_session.dart';
import 'package:restaurent/widgets/ops.dart';

import 'helpers/app_driver.dart';

const _owner = '+919000000011', _cashier = '+919000000013',
    _chef = '+919000000014';
const _dish = 'Paneer Butter Masala';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('orders without internet', skip: coreUrl == null, (t) async {
    final d = AppDriver(t);
    await d.start();
    final store = MemorySecureStore(), kept = MemorySecureStore();
    var s = await d.open(_cashier, store: store, offlineStore: kept);
    s.setPrinter('00:11:22:33:44:55');

    Future<void> take({bool paid = true}) async {
      await d.tapText('Take Order');
      await d.tapText('Walk-in');
      await d.tapText('Takeaway');
      final row = find.ancestor(
          of: find.textContaining(_dish), matching: find.byType(Card));
      await t.scrollUntilVisible(row, 300,
          scrollable: find.byType(Scrollable).hitTestable().first);
      await d.tap(find.descendant(
          of: row, matching: find.byIcon(Icons.add_circle_outline)));
      final place = find.text('Place manual order');
      await t.scrollUntilVisible(place, 300,
          scrollable: find.byType(Scrollable).hitTestable().first);
      await d.see('Bill (no internet)');
      if (paid) await d.tapText('Payment already collected');
      await d.shot('offline-1-bill');
      await d.tap(place);
      await d.see('Saved on this phone');
    }

    void internet(bool on) =>
        s.settings.baseUrl = on ? coreUrl! : 'http://127.0.0.1:9';
    Future<Json> ask(String tool, [Json args = const {}]) async =>
        (await t.runAsync(() => s.api.tool(tool, args)))!;

    await t.runAsync(s.api.menuItems);
    internet(false);
    await take();
    await d.shot('offline-2-saved');
    await d.tapText('Print KOT');
    final kot = latin1.decode(d.printer.printedJobs.last);
    final number = s.offline.waiting.single.number;
    expect(kot, contains(number));
    expect(kot, isNot(contains('Rs.')));
    await d.tapText('Print bill');
    final bill = latin1.decode(d.printer.printedJobs.last);
    expect(bill, contains('CGST'));
    expect(bill, isNot(contains('INVOICE')));
    await d.tapText('Already given to the customer');
    await d.tapText('Done');
    await d.see('(1 waiting)');
    await d.shot('offline-3-waiting');

    // The phone restarts, still without internet: nothing is lost.
    await t.runAsync(s.save);
    s = AppSession(store: store, offlineStore: kept, printer: d.printer);
    await t.runAsync(s.restore);
    expect(s.isLoggedIn, isTrue);
    expect(s.tenantName, contains('Demo Dosa House'));
    expect(s.offline.waiting.single.number, number);
    internet(false);
    await d.show(s);
    await d.see('(1 waiting)');

    internet(true);
    await t.runAsync(s.offline.sync);
    await d.wait();
    expect(s.offline.waiting, isEmpty);
    final n = int.parse(s.offline.sent.first.split(' ').last);
    final order = (await ask('order_queue', {'orderNumber': n}))
        .list('orders').single;
    expect(order['state'], 'picked_up');
    expect(order.object('offline')['number'], number);

    // The owner changes the price meanwhile: the owner also decides.
    internet(false);
    await take(paid: false);
    await d.tapText('Done');
    final told = s.offline.waiting.single.totalPaise;
    final cashier = s;
    final boss = await d.open(_owner);
    final dish = (await t.runAsync(boss.api.menuItems))!
        .firstWhere((i) => i.name == _dish);
    await t.runAsync(() => boss.api.menuItemUpdatePrice(dish.id, dish.pricePaise + 1000));
    internet(true);
    await t.runAsync(cashier.offline.sync);
    expect(cashier.offline.waiting, isEmpty);
    await t.runAsync(boss.attention.refresh);
    await d.tapText('Manage');
    await d.shot('manage-owner');
    await d.tapText('Offline orders');
    await d.see('Told to the customer');
    await d.shot('offline-4-decide');
    await d.tapText('Keep what the customer was told');
    await d.see('No order needs a decision.');
    await t.runAsync(() => boss.api.menuItemUpdatePrice(dish.id, dish.pricePaise));
    final kots = await t.runAsync(boss.api.kotList);
    final last = kots!.last;
    expect(last.offlineNumber, isNotNull);
    final q = (await t.runAsync(boss.api.orderQueue))!
        .firstWhere((o) => o.orderId == last.orderId);
    expect(q.totalPaise, told);
    await d.close();
  });

  testWidgets('stock, staff, bookings, refunds, reports',
      skip: coreUrl == null, (t) async {
    final d = AppDriver(t);
    await d.start();
    Future<void> back() => d.tap(find.byType(BackButton));

    // Everybody clocks in; the kitchen sees stock without a price.
    await d.open(_chef);
    await d.tapText('More');
    await d.shot('chef-more');
    await d.tapText('Stock');
    await d.see('Paneer');
    await d.shot('chef-stock');
    expect(find.textContaining('Rs'), findsNothing);
    await d.tap(find.text('Paneer'));
    await d.tapText('Thrown away');
    await d.type('kg', '0.5');
    await d.type('Why', 'Fell down');
    await d.tapText('Save');
    await d.until(() => !d.seen(find.text('Why')), 'saved');
    expect(find.text('Count'), findsNothing);
    await back();
    await back();
    await d.tapText('My work');
    await d.tapText('Clock in');
    await d.see('At work since');
    await d.shot('chef-work');
    await back();
    await d.tapText('Kitchen plan');
    await d.see('Tomorrow');
    await back();

    // Low stock, one tap to a draft, the owner confirms, goods come in.
    final s = await d.open(_owner);
    await d.tapText('Manage');
    await d.tapText('Stock');
    await d.see('Stock at bought price');
    await d.shot('stock-owner');
    await d.tapText('Purchase orders');
    await d.tapText('Order everything that is low');
    await d.see('PO ');
    await d.shot('stock-draft');
    while (d.seen(find.text('Confirm'))) {
      await d.tap(find.text('Confirm').first);
      await d.tapText('Confirm order');
      await d.until(() => !d.seen(find.text('Confirm order')), 'confirmed');
      await d.wait(800);
    }
    await d.tap(find.text('Goods came in').first);
    await d.shot('stock-goods');
    await d.tapText('Add to stock');
    await d.until(() => !d.seen(find.text('Add to stock')), 'received');
    await back();
    await back();

    await d.tapText('Team');
    await d.see('At work now');
    await d.shot('team-attendance');
    await d.tapText('Tasks');
    await d.tapText('New task');
    await d.type('What must be done', 'Clean the coffee machine');
    await d.tapText('Save');
    await d.see('Clean the coffee machine');
    await d.tapText('Shifts');
    await d.wait(800);
    await d.shot('team-shifts');
    await back();

    // A guest asks for a table; the owner says yes.
    await t.runAsync(() => _customer((api) async {
          final day = dayKey(DateTime.now().add(const Duration(days: 1)));
          final free = (await api.tool('reservation_availability',
                  {'date': day, 'partySize': 4}))
              .list('times')
              .firstWhere((x) => x.flag('available'));
          await api.tool('reservation_create', {
            'startsAt': free['startsAt'], 'partySize': 4,
            'name': 'Sita (demo)', 'idempotencyKey': newUuid(),
          });
        }));
    await d.tapText('Table bookings');
    await d.see('Sita (demo), 4 people');
    await d.shot('bookings-new');
    await d.tap(find.text('Confirm').first);
    await d.see('Change table');
    await back();
    await d.tapText('Tables');
    await d.see('seats');
    await back();

    // Paid, cooked, and one goes back.
    final number = (await t.runAsync(() async {
      final dish = (await s.api.menuItems()).firstWhere((i) => i.name == _dish);
      return (await s.api.manualOrderCreate(
        entry: 'walk_in', orderType: 'takeaway',
        paymentMethod: 'pay_at_counter', idempotencyKey: newUuid(),
        branchId: s.tenantConfig!.branchId, paymentCollectedMethod: 'cash',
        lines: [{'itemId': dish.id, 'qty': 2}],
      )).orderNumber;
    }))!;
    await d.tapText('Refunds');
    await d.tapText('Refund an order');
    await d.type('Order number', '$number');
    await d.tapText('Find');
    await d.type('$_dish (ordered 2)', '1');
    await d.shot('refund-choose');
    await d.tapText('Next');
    await d.see('Give back Rs.');
    await d.type('Reason', 'Too salty');
    await d.tapText('Refund');
    await d.see('still to give back');
    await d.shot('refund-list');
    await d.tap(find.textContaining('Credit note').first);
    await d.see('CREDIT NOTE');
    await d.shot('refund-credit-note');
    await d.tapText('Close');
    await d.tap(find.text('I gave it back').first);
    await d.see('given back');
    await back();

    await d.tapText('Reports');
    await d.see('Average order');
    await d.shot('report-sales');
    await d.tap(find.text('Stock').first); // the other one is its file
    await d.see('start ');
    await d.shot('report-stock');
    await back();

    await d.tapText('Restaurant settings');
    await d.see('Web ordering');
    await t.scrollUntilVisible(find.text('Largest group online'), 300,
        scrollable: find.byType(Scrollable).last);
    await d.shot('settings-bookings');
    await d.close();
  });
}

Future<void> _customer(Future<void> Function(RestaurantApi) work) async {
  final api = RestaurantApi(ApiSettings(baseUrl: coreUrl!));
  final otp = await api.requestOtp(phone: '+919000000021', tenantSlug: demoSlug);
  api.token = await customerToken(otp.devOtp!);
  await work(api);
}
