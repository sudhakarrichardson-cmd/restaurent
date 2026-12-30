// PlotFarms-Restaurent owner/staff Android app (working name).
// UNCOMPILED on the build VM (no Flutter/Dart SDK there) — first compile
// happens on the owner machine: flutter pub get / analyze / test / run
// (see README). Structure: theme/ api/ state/ screens/ widgets/ printer/.
import 'package:flutter/material.dart';

import 'screens/activation_screen.dart';
import 'screens/role_home.dart';
import 'state/app_session.dart';
import 'theme/ruchi_theme.dart';

void main() => runApp(RestaurentApp(session: AppSession()));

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
