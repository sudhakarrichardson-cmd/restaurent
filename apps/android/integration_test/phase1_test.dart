// The Phase 1 checklist on an Android emulator or a phone; the emulator job
// in .github/workflows/ci.yml shows how to start it.
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:restaurent/platform/device.dart';

import '../test/phone_flow.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('phase 1 checklist', (t) async {
    // 10.0.2.2 is the computer, seen from an emulator.
    await PhoneFlow(t,
            core: const String.fromEnvironment('CORE_URL',
                defaultValue: 'http://10.0.2.2:8787'),
            helper: const String.fromEnvironment('HELPER_URL',
                defaultValue: 'http://10.0.2.2:8790'),
            inviteCode: const String.fromEnvironment('INVITE_CODE'),
            ownerCode: const String.fromEnvironment('OWNER_CODE'),
            store: KeystoreSecureStore())
        .run();
  }, timeout: const Timeout(Duration(minutes: 20)));
}
