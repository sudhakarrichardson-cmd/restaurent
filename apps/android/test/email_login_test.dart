import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/platform/device.dart';
import 'package:restaurent/printer/printer_transport.dart';
import 'package:restaurent/screens/activation_screen.dart';
import 'package:restaurent/screens/otp_screen.dart';
import 'package:restaurent/state/app_session.dart';

/// The email step of both login screens, against a small local server that
/// answers as Core does when it sends login codes by email.
void main() {
  LiveTestWidgetsFlutterBinding.ensureInitialized();
  HttpOverrides.global = null; // the test talks to a real local server
  late HttpServer server;
  late List<(String, Map<String, dynamic>)> calls;
  late AppSession session;

  setUp(() async {
    calls = [];
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      final text = await utf8.decoder.bind(req).join();
      final body = text.isEmpty
          ? <String, dynamic>{}
          : jsonDecode(text) as Map<String, dynamic>;
      calls.add((req.uri.path, body));
      Object reply = {'ok': true, 'data': <String, Object>{}};
      if (req.uri.path.endsWith('/otp/request')) {
        reply = body['email'] == null
            ? {'ok': false, 'error': {'code': 'EMAIL_REQUIRED',
                'message': 'type your email address'}}
            : {'ok': true, 'data': {'sent': true, 'sentBy': 'email',
                'expiresInMinutes': 10}};
      } else if (req.uri.path.endsWith('/activation/redeem')) {
        reply = {'ok': true, 'data': {'type': 'restaurant',
            'tenantSlug': 'demo-dosa-house'}};
      }
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode(reply));
      await req.response.close();
    });
    session = AppSession(store: MemorySecureStore(), printer: FakePrinterTransport());
    session.settings.baseUrl = 'http://127.0.0.1:${server.port}';
    session.settings.tenantSlug = 'demo-dosa-house';
  });
  tearDown(() => server.close(force: true));

  Finder field(String label) => find.widgetWithText(TextField, label);
  Future<void> waitFor(WidgetTester t, Finder f) async {
    for (var i = 0; i < 60 && f.evaluate().isEmpty; i++) {
      await t.pump(const Duration(milliseconds: 50));
    }
    expect(f, findsWidgets);
  }

  testWidgets('login asks for the email only when the server needs it',
      (t) async {
    await t.pumpWidget(MaterialApp(home: OtpScreen(session: session)));
    expect(field('Email for the login code'), findsNothing);
    await t.enterText(field('Mobile number'), '+919000000013');
    await t.tap(find.text('Send OTP'));
    await waitFor(t, field('Email for the login code'));
    await t.enterText(field('Email for the login code'), 'a@example.com');
    await t.tap(find.text('Send OTP'));
    await waitFor(t, find.text('Verify & login'));
    expect(calls.last.$2['email'], 'a@example.com');
    expect(calls.last.$2['purpose'], 'login');
  });

  testWidgets('a restaurant code then asks for a normal login code', (t) async {
    await t.pumpWidget(MaterialApp(home: ActivationScreen(session: session)));
    await t.enterText(field('Mobile number'), '+919000000013');
    await t.enterText(field('Activation code'), 'ABCDEFGHJKLMNPQR');
    final send = find.widgetWithText(FilledButton, 'Send OTP');
    await t.ensureVisible(send);
    await t.tap(send);
    await waitFor(t, field('Email for the login code'));
    await t.enterText(field('Email for the login code'), 'a@example.com');
    await t.ensureVisible(send);
    await t.tap(send);
    await waitFor(t, field('OTP'));
    expect(calls.last.$2['purpose'], 'activation');
    await t.enterText(field('OTP'), '123456');
    await t.ensureVisible(find.text('Activate'));
    await t.tap(find.text('Activate'));
    await waitFor(t, find.text('Log in'));
    expect(calls.last.$1, endsWith('/otp/request'));
    expect(calls.last.$2['purpose'], 'login');
    expect(session.isLoggedIn, isFalse);
  });
}
