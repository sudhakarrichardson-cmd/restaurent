// Ruchi Counter theme (§19): paper #FFF8F0, ink #1C1917, terracotta #9A3412.
// Noto Sans Telugu is the intended family; font files are NOT bundled yet
// (add under assets/fonts/ + pubspec fonts: entry, see README). Until then
// the platform default renders Telugu via system fallback — do not add a
// runtime font download (§19.4).
import 'package:flutter/material.dart';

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
  static const accentTint = Color(0xFFCFE8E5);
  static const success = Color(0xFF166534);
  static const danger = Color(0xFF991B1B);
  static const warning = Color(0xFFB45309);
  static const info = Color(0xFF1D4ED8);
  static const border = Color(0xFFE7E0D4);
  // Kitchen dark mode (chef): high contrast at arm's length, steam/glare.
  static const kitchenBg = Color(0xFF121110);
  static const kitchenSurface = Color(0xFF1F1D1B);
  static const kitchenInk = Color(0xFFFFF8F0);
  static const kitchenMuted = Color(0xFFD6CFC4);
  static const kitchenAccent = Color(0xFFFDBA74);
  // Locked order-status colours — never tenant-changeable.
  static const statusColors = <String, Color>{
    'placed': info,
    'scheduled_pending_acceptance': info,
    'scheduled': info,
    'accepted': accent,
    'preparing': warning,
    'ready': success,
    'out_for_delivery': Color(0xFF6D28D9),
    'delivered': inkMuted,
    'picked_up': inkMuted,
    'rejected': danger,
    'cancelled': danger,
    'delivery_failed': danger,
    'returned': warning,
  };
  static Color statusColor(String state) =>
      statusColors[state] ?? inkMuted;
}

/// 48–64dp touch targets (§19): primary actions 56dp, list actions >=48dp.
const double kTarget = 56;
const double kTargetMin = 48;

ThemeData ruchiLightTheme({Color seed = RuchiTokens.primary}) {
  final scheme = ColorScheme.light(
    primary: seed,
    onPrimary: Colors.white,
    secondary: RuchiTokens.accent,
    onSecondary: Colors.white,
    secondaryContainer: RuchiTokens.accentTint,
    onSecondaryContainer: RuchiTokens.ink,
    surface: RuchiTokens.surface,
    onSurface: RuchiTokens.ink,
    error: RuchiTokens.danger,
  );
  return ThemeData(
    useMaterial3: true,
    colorScheme: scheme,
    scaffoldBackgroundColor: RuchiTokens.bg,
    // fontFamily: 'NotoSansTelugu', // enable once fonts are bundled (README)
    appBarTheme: const AppBarTheme(
      backgroundColor: RuchiTokens.bg,
      foregroundColor: RuchiTokens.ink,
      elevation: 0,
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        minimumSize: const Size(kTargetMin, kTarget),
        // Named, as in the rest of the theme: without it the tests draw boxes.
        textStyle: const TextStyle(fontFamily: 'Roboto', fontSize: 17, fontWeight: FontWeight.w600),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        minimumSize: const Size(0, kTargetMin),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
      ),
    ),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: RuchiTokens.surface,
      border: OutlineInputBorder(borderRadius: BorderRadius.circular(14)),
      contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 18),
    ),
  );
}

ThemeData ruchiKitchenTheme() {
  final base = ruchiLightTheme();
  return base.copyWith(
    scaffoldBackgroundColor: RuchiTokens.kitchenBg,
    colorScheme: const ColorScheme.dark(
      primary: RuchiTokens.kitchenAccent,
      onPrimary: RuchiTokens.ink,
      surface: RuchiTokens.kitchenSurface,
      onSurface: RuchiTokens.kitchenInk,
      error: Color(0xFFFCA5A5),
    ),
    appBarTheme: const AppBarTheme(
      backgroundColor: RuchiTokens.kitchenBg,
      foregroundColor: RuchiTokens.kitchenInk,
      elevation: 0,
    ),
    textTheme: base.textTheme.apply(
      bodyColor: RuchiTokens.kitchenInk,
      displayColor: RuchiTokens.kitchenInk,
    ),
  );
}

/// Parse tenant seed "#RRGGBB" from get_tenant_config public config; null if invalid.
Color? parseHexColor(String? hex) {
  if (hex == null) return null;
  final m = RegExp(r'^#([0-9a-fA-F]{6})$').firstMatch(hex.trim());
  if (m == null) return null;
  return Color(0xFF000000 | int.parse(m.group(1)!, radix: 16));
}
