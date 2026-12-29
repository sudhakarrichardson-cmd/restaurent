// PlotFarms-Restaurent — Phase 0 hello stub. UNRUN: Flutter SDK is absent on
// the build VM; this file has never been compiled or analysed. It exists to
// pin the Ruchi Counter (§19.4) tokens in code shape, nothing more.
import 'package:flutter/material.dart';

/// Ruchi Counter light tokens (§19.4). Tenant may override [primary] seed
/// colour + logo only; status colours are locked and never tenant-changeable.
abstract final class RuchiTokens {
  static const bg = Color(0xFFFFF8F0);
  static const surface = Color(0xFFFFFFFF);
  static const surfaceMuted = Color(0xFFF5EFE6);
  static const ink = Color(0xFF1C1917);
  static const inkMuted = Color(0xFF44403C);
  static const primary = Color(0xFF9A3412); // default tenant seed
  static const primaryPressed = Color(0xFF7C2D12);
  static const primaryTint = Color(0xFFFFEDD5);
  static const accent = Color(0xFF0F766E);
  static const success = Color(0xFF166534); // veg / delivered / paid
  static const danger = Color(0xFF991B1B);
  static const warning = Color(0xFFB45309);
  static const info = Color(0xFF1D4ED8);
  static const border = Color(0xFFE7E0D4);
  // Locked order-status colours: new/accepted/preparing/ready/out/done/rejected.
  static const statusNew = Color(0xFF1D4ED8);
  static const statusAccepted = Color(0xFF0F766E);
  static const statusPreparing = Color(0xFFB45309);
  static const statusReady = Color(0xFF166534);
  static const statusOutForDelivery = Color(0xFF6D28D9);
  static const statusDone = Color(0xFF44403C);
  static const statusRejected = Color(0xFF991B1B);
}

void main() => runApp(const RestaurentApp());

class RestaurentApp extends StatelessWidget {
  const RestaurentApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'PlotFarms-Restaurent (Phase 0)',
      theme: ThemeData(
        useMaterial3: true,
        scaffoldBackgroundColor: RuchiTokens.bg,
        colorScheme: const ColorScheme.light(
          primary: RuchiTokens.primary,
          onPrimary: Colors.white,
          surface: RuchiTokens.surface,
          onSurface: RuchiTokens.ink,
          error: RuchiTokens.danger,
        ),
        // fontFamily: 'NotoSansTelugu' — bundled at slice build (§19.4).
      ),
      home: const Scaffold(
        body: Center(
          child: Text(
            'Ruchi Counter — Phase 0 hello\n(owner/staff app placeholder)',
            textAlign: TextAlign.center,
            style: TextStyle(color: RuchiTokens.ink, fontSize: 18),
          ),
        ),
      ),
    );
  }
}
