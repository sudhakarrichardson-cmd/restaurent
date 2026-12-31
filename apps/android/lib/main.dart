// PlotFarms-Restaurent owner/staff Android app (working name).
// Structure: theme/ api/ state/ platform/ screens/ widgets/ printer/.
import 'package:flutter/material.dart';

import 'screens/activation_screen.dart';
import 'screens/role_home.dart';
import 'state/app_session.dart';
import 'theme/ruchi_theme.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final session = AppSession();
  await session.restore();
  runApp(RestaurentApp(session: session));
}

class RestaurentApp extends StatelessWidget {
  const RestaurentApp({super.key, required this.session});
  final AppSession session;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: session,
      builder: (context, _) {
        final seed = parseHexColor(session.primaryColorHex) ??
            RuchiTokens.primary;
        return MaterialApp(
          // Logging in or out closes every open page of the other side.
          key: ValueKey(session.isLoggedIn),
          title: 'PlotFarms-Restaurent',
          debugShowCheckedModeBanner: false,
          theme: ruchiLightTheme(seed: seed),
          home: session.isLoggedIn
              ? RoleHome(session: session)
              : ActivationScreen(session: session),
        );
      },
    );
  }
}
