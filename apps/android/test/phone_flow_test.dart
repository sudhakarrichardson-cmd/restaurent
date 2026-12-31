// The phone checklist without a phone; see phone_flow.dart.
// Runs only with CORE_URL, HELPER_URL, INVITE_CODE and OWNER_CODE set.
import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/platform/device.dart';

import 'phone_flow.dart';

void main() {
  LiveTestWidgetsFlutterBinding.ensureInitialized();
  final env = Platform.environment;
  testWidgets('phase 1 checklist', skip: env['HELPER_URL'] == null, (t) async {
    HttpOverrides.global = null;
    t.view.physicalSize = const Size(1080, 2280);
    t.view.devicePixelRatio = 2.75;
    addTearDown(t.view.reset);
    await PhoneFlow(t, core: env['CORE_URL']!, helper: env['HELPER_URL']!,
        inviteCode: env['INVITE_CODE']!, ownerCode: env['OWNER_CODE']!,
        store: MemorySecureStore()).run();
  }, timeout: const Timeout(Duration(minutes: 15)));
}
