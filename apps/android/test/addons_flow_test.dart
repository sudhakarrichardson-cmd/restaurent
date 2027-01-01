// The add-ons through the real screens and a real Core server: the owner
// switches them on, a table orders and pays, the kitchen sees it, and every
// trace is gone once they are off again. Run it like core_flow_test.dart.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/api/api_client.dart';
import 'package:restaurent/api/models.dart';
import 'package:restaurent/screens/addons_screen.dart';
import 'package:restaurent/state/app_session.dart';
import 'package:restaurent/widgets/ops.dart';
import 'package:restaurent/widgets/qr_view.dart';

import 'helpers/app_driver.dart';

const _owner = '+919000000011', _cashier = '+919000000013',
    _chef = '+919000000014';
const _dish = 'Paneer Butter Masala';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('add-ons', skip: coreUrl == null, (t) async {
    final d = AppDriver(t);
    await d.start();
    Future<void> back() => d.tap(find.byType(BackButton).last);
    Future<Json> ask(AppSession s, String tool, [Json args = const {}]) async =>
        (await t.runAsync(() => s.api.tool(tool, args)))!;
    Future<void> scrollTo(Finder f) => t.scrollUntilVisible(f, 250,
        scrollable: find.byType(Scrollable).hitTestable().first);
    Future<void> set(AppSession s, Json changes) async {
      await t.runAsync(() async {
        final c = await s.api.getTenantConfig();
        await s.api.configUpdate(c.configVersion, changes);
        await s.loadTenantConfig();
      });
    }

    final all = [
      for (final g in addOnGroups.values)
        for (final (module, _, _) in g) module,
    ];

    // Everything is off until the owner switches it on.
    var s = await d.open(_owner);
    for (final m in all) {
      expect(s.tenantConfig!.moduleOn(m), isFalse, reason: m);
    }
    expect(find.text('Tables'), findsNothing);
    await d.tapText('Manage');
    expect(find.text('Cash drawer'), findsNothing);
    await scrollTo(find.text('Add-ons'));
    await d.tapText('Add-ons');
    await d.see('Orders at the table');
    await d.shot('addons-1-off');
    await d.tapText('Orders at the table');
    await d.tapText('Web shop address: not set');
    await d.type('Address (optional)', 'https://order.example.com');
    await d.tapText('Save');
    await d.see('Web shop address: https://order.example.com');
    await scrollTo(find.text('UPI QR with the amount'));
    await d.tapText('UPI QR with the amount');
    await d.tapText('UPI id: not set, so no code is shown');
    await d.type('UPI id (optional)', 'demo@okbank');
    await d.tapText('Save');
    await d.see('UPI id: demo@okbank');
    await d.shot('addons-2-on');
    await set(s, {'modules': {for (final m in all) m: true}});
    await back();

    // Happy hour and coupon, made by the owner.

    await d.tapText('Happy hours');
    await d.tapText('New happy hour');
    await d.type('Name', 'Quiet hours');
    await d.type('Percent off', '20');
    await d.shot('addons-3-happy-hour');
    await d.tapText('Switched on'); // off: prices below stay as they are
    await d.tapText('Save');
    await d.see('Quiet hours: 20% off');
    await back();
    await d.tapText('Coupons');
    await d.tapText('New coupon');
    await d.type('Code', 'welcome10');
    await d.type('Percent off', '10');
    await d.tapText('Save');
    await d.see('WELCOME10: 10% off');
    await d.shot('addons-4-coupon');
    await back();

    // "Choose 1 bread" for one dish.
    await d.tapText('Menu');
    await scrollTo(find.byTooltip('Choices of $_dish'));
    await d.tap(find.byTooltip('Choices of $_dish'));
    await d.tapText('Add a choice');
    await d.type('What do guests choose?', 'Bread');
    await d.tapText('Next');
    for (final bread in ['Roti', 'Naan']) {
      await d.tapText('Add an option');
      await d.type('Name', bread);
      if (bread == 'Naan') {
        await d.type('Extra price (0 for none)', '20');
      }
      await d.tapText('Next');
    }
    await d.shot('addons-5-choices');
    await d.tapText('Save choices');
    await d.see('Choices of $_dish saved');

    // The code on the table.
    final table = (await ask(s, 'table_board')).list('tables').first;
    final name = table.text('name');
    await d.tapText('Tables');
    await d.tapText('Table $name');
    await d.tapText('QR code of this table');
    await d.see('Guests scan this');
    expect(find.byType(QrView), findsOneWidget);
    await d.shot('addons-6-table-code');
    await d.tapText('Close');

    // The cashier takes an order at the table.
    s = await d.open(_cashier);
    s.setPrinter('00:11:22:33:44:55');
    await d.tapText('Tables');
    await d.shot('addons-7-board');
    await d.tapText('Table $name');
    await d.tapText('Take an order');
    await d.type('Find a dish', _dish);
    await d.tap(find.byTooltip('One more $_dish'));
    await d.see('Bread: choose 1');
    await d.see('$_dish: choose 1 (Bread)');
    await d.tapText('Roti');
    await d.tapText('Another one, different');
    await d.tap(find.text('Naan · Rs.20.00').last);
    await d.shot('addons-8-dishes');
    await d.tapText('Send 2 dishes to the kitchen');
    await d.see('Round 1');
    await d.shot('addons-9-table');
    await d.close();

    // The kitchen sees the table and how long it waits, but no price.
    final chef = await d.open(_chef);
    await d.until(() => d.seen(find.byType(Card)), 'the tickets');
    await scrollTo(find.text('Table $name')); // other tickets may be older
    await d.see(' min');
    expect(find.textContaining('Rs.'), findsNothing);
    final ticket = (await t.runAsync(chef.api.kitchenBoard))!
        .orders
        .firstWhere((o) => o.tableName == name);
    final card = find.ancestor(
        of: find.textContaining('#${ticket.orderNumber} '),
        matching: find.byType(Card));
    await d.shot('addons-10-kitchen');
    await d.tap(find.descendant(of: card, matching: find.text('Start preparing')));
    await d.tap(find.descendant(of: card, matching: find.text('Mark ready')));

    // One dish was wrong; the rest is served and billed.
    final boss = await d.open(_owner);
    s = await d.open(_cashier);
    s.setPrinter('00:11:22:33:44:55');
    await d.tapText('Tables');
    await d.see('Food is ready to bring');
    await d.tapText('Table $name');
    await d.tapText('Served');
    await d.tapText('Make the bill');
    await d.type('Customer phone (optional, for points and coupons)',
        '9000000077');
    await d.tapText('Use a coupon');
    await d.type('Coupon code', 'WELCOME10');
    await d.tapText('Use');
    await d.see('Coupon WELCOME10');
    await d.tapText('Give a discount');
    await d.type('Percent off', '20');
    await d.type('Reason', 'Food was late');
    await d.tapText('Use');
    await d.see('needs a code');
    final code = (await ask(boss, 'discount_approve', {'maxPercentBp': 2000}))
        .text('code');
    await d.tapText('Enter code');
    await d.type('6 digits from the manager or owner', code);
    await d.tapText('Use');
    await d.see('Approval code filled in');
    await d.shot('addons-11-bill');
    await d.tap(find.widgetWithText(FilledButton, 'Make the bill'));
    await d.see('Take a part');
    final bill = utf8.decode(d.printer.printedJobs.last, allowMalformed: true);
    expect(bill, contains('Table: $name'));
    expect(bill, contains('Discount (Food was late)'));
    expect(bill, contains('Coupon WELCOME10'));
    expect(bill, contains('upi://pay?pa=demo@okbank'));
    await d.tapText('Take a part');
    await d.type('People who share it equally', '2');
    await d.tapText('Next');
    await d.see('scans this with any UPI app');
    await d.shot('addons-12-upi');
    await d.tapText('UPI');
    await d.see('Left to pay');
    await d.tap(find.textContaining(RegExp(r'^Take Rs')));
    await d.tapText('Cash');
    await d.see('Nobody has ordered here yet');
    await back();

    // Take Order: a coupon without a table, and the drawer.
    await d.tapText('More');
    await d.tapText('Cash drawer');
    await d.tap(find.widgetWithText(FilledButton, 'Open the cash drawer'));
    await d.type('Cash in the drawer', '500');
    await d.tapText('Open');
    await d.see('Open since');
    await back();
    await d.tapText('Take Order');
    await d.tapText('Walk-in');
    await d.tapText('Takeaway');
    final row = find.byTooltip('One more $_dish');
    await scrollTo(row);
    await d.tap(row);
    await d.tapText('Roti');
    await scrollTo(find.text('Use a coupon'));
    await d.tapText('Use a coupon');
    await d.type('Coupon code', 'WELCOME10');
    await d.tapText('Use');
    await scrollTo(find.text('Place manual order'));
    await d.see('Coupon WELCOME10');
    await d.tapText('Payment already collected');
    await d.shot('addons-13-take-order');
    await scrollTo(find.text('Place manual order'));
    await d.tapText('Place manual order');
    await d.see('Manual order');
    await d.tapText('More');
    await d.tapText('Cash drawer');
    await d.tapText('Close the day');
    await d.type('Counted cash', '600');
    await d.tap(find.widgetWithText(FilledButton, 'Close the day').last);
    await d.see('The cash drawer is closed');

    // Too busy: a pause, and its end.
    await back();
    await d.tapText('Pause online orders');
    await d.tapText('30 minutes');
    await d.see('Online orders are paused until');
    await d.shot('addons-14-paused');
    await d.tapText('Take orders again');
    await d.see('Pause online orders');

    s = await d.open(_owner);
    await d.shot('addons-15-owner-tabs');
    await d.tapText('Manage');
    await d.tapText('Cash drawer');
    await d.see('Closed days');
    await d.tap(find.textContaining('is missing').first);
    await d.see('Should be in the drawer');
    await d.shot('addons-16-day');
    await back();
    await back();
    await d.tapText('Points');
    await d.type('Customer phone', '9000000077');
    await d.tapText('Show points');
    await d.see('Worth');
    await d.shot('addons-17-points');

    // Off again: as if it had never been there.
    final item = (await t.runAsync(s.api.menuItems))!
        .firstWhere((i) => i.name == _dish);
    await ask(s, 'menu_choices_set', {'itemId': item.id, 'groups': <Json>[]});
    await set(s, {'modules': {for (final m in all) m: false}});
    s = await d.open(_cashier);
    expect(find.text('Tables'), findsNothing);
    await d.tapText('More');
    expect(find.text('Cash drawer'), findsNothing);
    await expectLater(
        t.runAsync(() async {
          try {
            await s.api.tool('table_board');
            return 'worked';
          } on ApiException catch (e) {
            return e.code;
          }
        }),
        completion('MODULE_DISABLED'));
    await d.close();
  });

  testWidgets('guests ask at the table; split, move, take off',
      skip: coreUrl == null, (t) async {
    final d = AppDriver(t);
    await d.start();
    Future<void> back() => d.tap(find.byType(BackButton).last);

    Finder bills() => find.textContaining(RegExp(r'^Bill \d+'));

    final boss = await d.open(_owner);
    final (name, other, code) = (await t.runAsync(() async {
      final api = boss.api;
      Future<void> set(Json changes) async => api.configUpdate(
          (await api.getTenantConfig()).configVersion, changes);
      await set({
        'modules': {'dine_in': true},
        'dineIn': {'guestOrders': true, 'shopUrl': 'https://order.example.com'},
      });
      final tables = (await api.tool('table_board')).list('tables');
      final url = (await api.tool('table_code', {'tableId': tables[1]['id']}))
          .text('url');
      return (tables[1].text('name'), tables[2].text('name'),
          url.split('table=').last);
    }))!;

    // A guest scans the code and asks; nobody is signed in.
    await t.runAsync(() async {
      final guest = RestaurantApi(ApiSettings(baseUrl: coreUrl!));
      final dish = (await boss.api.menuItems())
          .firstWhere((i) => i.name == 'Filter Coffee');
      await guest.tool('table_guest_order', {
        'tenantSlug': demoSlug, 'table': code, 'name': 'Ravi',
        'lines': [{'itemId': dish.id, 'qty': 3}],
        'idempotencyKey': newUuid(),
      });
    });

    final s = await d.open(_cashier);
    s.setPrinter('00:11:22:33:44:55');
    await t.runAsync(() => s.kotPrinter.setEnabled(true));
    await d.tapText('Tables');
    await d.see('Guests want to order');
    await d.tapText('Table $name');
    await d.see('Guests want to order (Ravi)');
    await d.shot('tables-1-request');
    await d.tapText('Accept');
    await d.see('Round 1');
    await d.until(() => d.printer.printedJobs.isNotEmpty, 'the KOT');
    expect(latin1.decode(d.printer.printedJobs.last), contains('Table $name'));

    // One of the three goes on a bill of its own.
    await d.tap(find.byIcon(Icons.more_vert).first);
    await d.tapText('Split off some dishes');
    await d.tap(find.byTooltip('One more Filter Coffee'));
    await d.shot('tables-2-split');
    await d.tapText('Split');
    await d.see('There are two bills now');
    await d.until(() => bills().evaluate().length == 2, 'two bills');

    // One is taken off: the kitchen gets a slip.
    await d.tap(find.byTooltip('Take off Filter Coffee').first);
    await d.type('How many of 2', '1');
    await d.type('Reason', 'Not wanted');
    await d.tapText('Take off');
    await d.see('Taken off: 1');
    await d.shot('tables-3-two-bills');
    await t.runAsync(s.kotPrinter.poll);
    expect(latin1.decode(d.printer.printedJobs.last), contains('CANCELLED'));

    // The second bill moves away and is settled there.
    await d.tap(find.byIcon(Icons.more_vert).last);
    await d.tapText('Move to another table');
    await d.tapText('Table $other');
    await d.see('Moved');
    await d.until(() => bills().evaluate().length == 1, 'one bill');
    for (final table in [name, other]) {
      await back();
      await d.tapText('Table $table');
      await d.tapText('Make the bill');
      await d.see('GST in this total');
      await d.tap(find.widgetWithText(FilledButton, 'Make the bill'));
      await d.tap(find.textContaining(RegExp(r'^Take Rs')));
      await d.tapText('Cash');
      await d.see('Nobody has ordered here yet');
    }
    await t.runAsync(() async => boss.api.configUpdate(
        (await boss.api.getTenantConfig()).configVersion,
        {'modules': {'dine_in': false}, 'dineIn': {'guestOrders': false}}));
    await d.close();
  });
}
