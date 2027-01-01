// Opens the real app against a real Core (CORE_URL) and taps it like a person.
// Set SHOTS=<folder> to also save a picture of each screen.
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/main.dart';
import 'package:restaurent/platform/device.dart';
import 'package:restaurent/printer/printer_transport.dart';
import 'package:restaurent/state/app_session.dart';

const demoSlug = 'demo-dosa-house';
final coreUrl = Platform.environment['CORE_URL'];
final _shots = Platform.environment['SHOTS'];

/// The app itself refuses customers, so this login goes past it.
Future<String> customerToken(String code) async {
  final client = HttpClient();
  final req = await client.postUrl(Uri.parse('$coreUrl/api/auth/otp/verify'));
  req.headers.contentType = ContentType.json;
  req.write(jsonEncode(
      {'phone': '+919000000021', 'tenantSlug': demoSlug, 'code': code}));
  final body = await (await req.close()).transform(utf8.decoder).join();
  client.close();
  return ((jsonDecode(body) as Map)['data'] as Map)['token'] as String;
}

class AppDriver {
  AppDriver(this.tester);
  final WidgetTester tester;
  final printer = FakePrinterTransport();

  Future<void> start() async {
    HttpOverrides.global = null; // flutter_test blocks real HTTP otherwise
    tester.view.physicalSize = const Size(1080, 2280);
    tester.view.devicePixelRatio = 2.75;
    addTearDown(tester.view.reset);
    if (_shots != null) await tester.runAsync(_loadFonts);
  }

  Future<void> wait([int ms = 400]) async {
    for (var i = 0; i < 4; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(Duration(milliseconds: ms ~/ 4)));
      await tester.pump(const Duration(milliseconds: 300));
    }
  }

  Future<void> shot(String name) async {
    if (_shots == null) return;
    final boundary = tester
        .renderObject<RenderRepaintBoundary>(find.byKey(const Key('shot')));
    await tester.runAsync(() async {
      final image = await boundary.toImage(pixelRatio: 2);
      final png = await image.toByteData(format: ui.ImageByteFormat.png);
      await File('$_shots/$name.png').writeAsBytes(png!.buffer.asUint8List());
    });
  }

  /// Lets the last request finish, so that no timer is left behind.
  Future<void> close() async {
    await tester.pumpWidget(const SizedBox());
    for (var i = 0; i < 5; i++) {
      await wait();
    }
  }

  Future<void> show(AppSession s) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pumpWidget(RepaintBoundary(
        key: const Key('shot'), child: RestaurentApp(session: s)));
    await wait();
  }

  Future<AppSession> open(String phone,
      {SecureStore? store, SecureStore? offlineStore}) async {
    await tester.pumpWidget(const SizedBox());
    final s = AppSession(
        store: store ?? MemorySecureStore(),
        offlineStore: offlineStore,
        printer: printer);
    s.settings.baseUrl = coreUrl!;
    await tester.runAsync(() async {
      final otp = await s.api.requestOtp(phone: phone, tenantSlug: demoSlug);
      s.login(await s.api.verifyOtp(
          phone: phone, tenantSlug: demoSlug, code: otp.devOtp!));
      await s.loadTenantConfig();
    });
    await show(s);
    return s;
  }

  bool seen(Finder f) {
    try {
      return f.evaluate().isNotEmpty;
    } on StateError {
      return false; // .first of nothing
    }
  }

  Future<void> until(bool Function() ready, String what) async {
    for (var i = 0; !ready(); i++) {
      if (i == 60) fail('Timed out waiting for $what');
      await wait(150);
    }
  }

  Future<void> see(String text) =>
      until(() => seen(find.textContaining(text)), '"$text"');

  // Buttons are off while a step is being saved.
  bool _off(Widget w) =>
      w is ButtonStyleButton && w.onPressed == null ||
      w is PopupMenuButton && !w.enabled;

  Future<void> tap(Finder f) async {
    await until(
        () =>
            seen(f) &&
            find
                .ancestor(of: f.first, matching: find.byWidgetPredicate(_off))
                .evaluate()
                .isEmpty,
        f.describeMatch(Plurality.many));
    // In the middle, clear of the bars at the top and bottom.
    await Scrollable.ensureVisible(f.evaluate().single, alignment: 0.5);
    await tester.pump();
    await tester.tap(f);
    await wait();
  }

  Future<void> tapText(String text) => tap(find.text(text).last);

  Future<void> type(String label, String text) async {
    final f = find.widgetWithText(TextField, label);
    await until(() => seen(f), 'field "$label"');
    await tester.ensureVisible(f);
    await tester.enterText(f, text);
    await tester.pump();
  }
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
  final mono =
      File('/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf');
  if (mono.existsSync()) {
    await (FontLoader('monospace')
          ..addFont(Future.value(ByteData.sublistView(mono.readAsBytesSync()))))
        .load();
  }
}
