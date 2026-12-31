// The Phase 1 demo through the real screens and a real Core server:
// web order -> accept -> price-free KOT -> ready -> assign -> bill ->
// collect -> deliver, plus the owner's screens.
// Runs only with CORE_URL set, for example:
//   npm run dev:core        (repository root, another terminal)
//   CORE_URL=http://127.0.0.1:8787 flutter test test/core_flow_test.dart
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/api/api_client.dart';

import 'helpers/app_driver.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('phase 1 demo', skip: coreUrl == null, (tester) async {
    final d = AppDriver(tester);
    await d.start();
    final wait = d.wait, shot = d.shot, open = d.open, until = d.until;
    final seen = d.seen, tap = d.tap, printer = d.printer;

    Finder card(int n) => find.ancestor(
        of: find.text('#$n'), matching: find.byType(Card));
    Future<void> gone(int n) => until(
        () => !seen(find.text('#$n')), 'order $n to leave the list');
    Future<void> menu(int n, String label) async {
      await tap(find.descendant(
          of: card(n), matching: find.byTooltip('More for order $n')));
      await tap(find.text(label).last);
    }

    // A customer orders on the web.
    final number = (await tester.runAsync(_placeWebOrder))!;

    // Cashier accepts; the KOT prints by itself, without a price.
    final cashier = await open('+919000000013');
    cashier.setPrinter('00:11:22:33:44:55');
    await tester.runAsync(() => cashier.kotPrinter.setEnabled(true));
    await wait();
    await shot('1-cashier-new');
    await tap(find.descendant(of: card(number), matching: find.text('Accept')));
    await until(() => printer.printedJobs.length == 1, 'the KOT');
    final kot = latin1.decode(printer.printedJobs.single);
    expect(kot, contains('Order: $number'));
    expect(kot, isNot(contains('Rs.')));

    // Chef cooks.
    await open('+919000000014');
    await shot('2-chef');
    await tap(find.descendant(
        of: card(number), matching: find.text('Start preparing')));
    await tap(
        find.descendant(of: card(number), matching: find.text('Mark ready')));
    await gone(number);

    // Cashier gives it to the delivery person and prints the GST bill.
    final till = await open('+919000000013');
    till.setPrinter('00:11:22:33:44:55');
    await tap(find.descendant(
        of: card(number), matching: find.text('Assign delivery person')));
    await shot('3-assign');
    await tap(find.byType(SimpleDialogOption).first);
    await menu(number, 'Print bill');
    await until(() => printer.printedJobs.length == 2, 'the bill');
    final bill = latin1.decode(printer.printedJobs.last);
    expect(bill, contains('TAX INVOICE'));
    expect(bill, matches(RegExp(r'Invoice: \w+/\d\d-\d\d/\d{6}')));
    expect(bill, contains('CGST'));

    // Delivery person collects the money, then delivers.
    await open('+919000000015');
    await tap(find.text('Picked up from restaurant'));
    await shot('4-delivery');
    await tap(find.text('Collect and deliver'));
    await tap(find.text('Cash'));
    await gone(number);

    // Owner sees the money and every other screen opens.
    await open('+919000000011');
    await shot('5-dashboard');
    await tap(find.text('Manage'));
    for (final (title, seen) in const [
      ('Staff', 'Invite staff'),
      ('Restaurant settings', 'Web ordering'),
      ('GST details', 'Main Branch'),
      ('Activity', 'Order delivered'),
    ]) {
      await tap(find.text(title));
      await until(() => find.text(seen).evaluate().isNotEmpty, title);
      await shot('6-${title.toLowerCase().replaceAll(' ', '-')}');
      if (title == 'Restaurant settings') {
        final tile = find.widgetWithText(SwitchListTile, 'Scheduled orders');
        for (final on in [false, true]) {
          await tap(tile);
          await until(() {
            final t = tester.widget<SwitchListTile>(tile);
            return t.value == on && t.onChanged != null;
          }, 'scheduled orders to be $on');
        }
      }
      await tap(find.byType(BackButton));
    }
    await d.close();
  });
}

Future<int> _placeWebOrder() async {
  final api = RestaurantApi(ApiSettings(baseUrl: coreUrl!));
  final otp = await api.requestOtp(phone: '+919000000021', tenantSlug: demoSlug);
  api.token = await customerToken(otp.devOtp!);
  final item = (await api.menuItems()).first;
  final placed = await api.tool('order_place', {
    'orderType': 'delivery',
    'paymentMethod': 'cash_on_delivery',
    'lines': [
      {
        'itemId': item.id, 'qty': 3, 'note': 'less spicy',
        if (item.variants.isNotEmpty) 'variantId': item.variants.first.id,
      }
    ],
    'address': {'line1': '12 Demo Street', 'area': 'Kavali',
      'city': 'Kavali', 'pincode': '524201'},
    'customer': {'name': 'Demo Customer'},
    'idempotencyKey': newUuid(),
  });
  return placed['orderNumber'] as int;
}
