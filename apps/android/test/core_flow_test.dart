// The Phase 1 demo through the real screens and a real Core server:
// web order -> accept -> price-free KOT -> ready -> assign -> bill ->
// collect -> deliver, plus the owner's screens.
// Runs only with CORE_URL set, for example:
//   npm run dev:core        (repository root, another terminal)
//   CORE_URL=http://127.0.0.1:8787 flutter test test/core_flow_test.dart
// Set SHOTS=<folder> to also save a picture of each screen.
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/api/api_client.dart';
import 'package:restaurent/main.dart';
import 'package:restaurent/platform/device.dart';
import 'package:restaurent/printer/printer_transport.dart';
import 'package:restaurent/state/app_session.dart';

const _slug = 'demo-dosa-house';
final _core = Platform.environment['CORE_URL'];
final _shots = Platform.environment['SHOTS'];

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('phase 1 demo', skip: _core == null, (tester) async {
    HttpOverrides.global = null; // flutter_test blocks real HTTP otherwise
    tester.view.physicalSize = const Size(1080, 2280);
    tester.view.devicePixelRatio = 2.75;
    addTearDown(tester.view.reset);
    if (_shots != null) await tester.runAsync(_loadFonts);

    Future<void> wait([int ms = 400]) async {
      for (var i = 0; i < 4; i++) {
        await tester.runAsync(
            () => Future<void>.delayed(Duration(milliseconds: ms ~/ 4)));
        await tester.pump(const Duration(milliseconds: 300));
      }
    }

    Future<void> shot(String name) async {
      if (_shots == null) return;
      final boundary = tester.renderObject<RenderRepaintBoundary>(
          find.byKey(const Key('shot')));
      await tester.runAsync(() async {
        final image = await boundary.toImage(pixelRatio: 2);
        final png = await image.toByteData(format: ui.ImageByteFormat.png);
        await File('$_shots/$name.png').writeAsBytes(png!.buffer.asUint8List());
      });
    }

    final printer = FakePrinterTransport();
    Future<AppSession> open(String phone) async {
      await tester.pumpWidget(const SizedBox());
      final s = AppSession(store: MemorySecureStore(), printer: printer);
      s.settings.baseUrl = _core!;
      await tester.runAsync(() async {
        final otp = await s.api.requestOtp(phone: phone, tenantSlug: _slug);
        s.login(await s.api.verifyOtp(
            phone: phone, tenantSlug: _slug, code: otp.devOtp!));
        await s.loadTenantConfig();
      });
      await tester.pumpWidget(RepaintBoundary(
          key: const Key('shot'), child: RestaurentApp(session: s)));
      await wait();
      return s;
    }

    Finder card(int n) => find.ancestor(
        of: find.text('#$n'), matching: find.byType(Card));
    Future<void> until(bool Function() ready, String what) async {
      for (var i = 0; !ready(); i++) {
        if (i == 60) fail('Timed out waiting for $what');
        await wait(150);
      }
    }
    // Buttons are off while a step is being saved.
    bool off(Widget w) =>
        w is FilledButton && w.onPressed == null ||
        w is PopupMenuButton && !w.enabled;
    bool seen(Finder f) {
      try {
        return f.evaluate().isNotEmpty;
      } on StateError {
        return false; // .first of nothing
      }
    }
    Future<void> tap(Finder f) async {
      await until(
          () =>
              seen(f) &&
              find
                  .ancestor(of: f.first, matching: find.byWidgetPredicate(off))
                  .evaluate()
                  .isEmpty,
          '$f');
      await tester.ensureVisible(f);
      await tester.tap(f);
      await wait();
    }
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
    await tester.pumpWidget(const SizedBox());
  });
}

Future<int> _placeWebOrder() async {
  final api = RestaurantApi(ApiSettings(baseUrl: _core!));
  final otp = await api.requestOtp(phone: '+919000000021', tenantSlug: _slug);
  final client = HttpClient();
  final req = await client.postUrl(Uri.parse('$_core/api/auth/otp/verify'));
  req.headers.contentType = ContentType.json;
  req.write(jsonEncode(
      {'phone': '+919000000021', 'tenantSlug': _slug, 'code': otp.devOtp}));
  final body = await (await req.close()).transform(utf8.decoder).join();
  client.close();
  api.token = ((jsonDecode(body) as Map)['data'] as Map)['token'] as String;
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

Future<void> _loadFonts() async {
  final root = Platform.environment['FLUTTER_ROOT'];
  final dir = Directory('$root/bin/cache/artifacts/material_fonts');
  final roboto = FontLoader('Roboto');
  for (final f in dir.listSync().whereType<File>()) {
    final name = f.uri.pathSegments.last;
    final bytes = Future.value(ByteData.sublistView(f.readAsBytesSync()));
    if (RegExp(r'^Roboto-(Regular|Medium|Bold)\.ttf$').hasMatch(name)) {
      roboto.addFont(bytes);
    } else if (name.startsWith('MaterialIcons')) {
      await (FontLoader('MaterialIcons')..addFont(bytes)).load();
    }
  }
  await roboto.load();
}
