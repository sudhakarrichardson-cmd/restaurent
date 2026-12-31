import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../platform/device.dart';
import '../offline/offline_desk.dart';
import '../printer/printer_transport.dart';
import 'attention.dart';
import 'kot_auto_printer.dart';

/// The signed-in person and this phone's settings. Saved encrypted, so a
/// restart keeps the login until the server's 12-hour limit.
/// Tenant/role always come from the backend token response, never from
/// anything typed on the device. The token is never logged.
class AppSession extends ChangeNotifier {
  AppSession({
    SecureStore? store,
    SecureStore? offlineStore,
    PrinterTransport? printer,
  })
      : settings = ApiSettings(),
        _store = store ?? KeystoreSecureStore(),
        printer = printer ?? MethodChannelPrinterTransport() {
    api = RestaurantApi(settings)..onSignedOut = _signedOut;
    kotPrinter = KotAutoPrinter(this);
    offline = OfflineDesk(
        this,
        offlineStore ??
            (store == null
                ? KeystoreSecureStore('offline')
                : MemorySecureStore()));
    attention = Attention(this);
  }
  final ApiSettings settings;
  final SecureStore _store;
  final PrinterTransport printer;
  late final RestaurantApi api;
  late final KotAutoPrinter kotPrinter;
  late final OfflineDesk offline;
  late final Attention attention;

  /// Goes up every few seconds while the app is open; lists reload on it.
  final ValueNotifier<int> tick = ValueNotifier(0);

  StaffRole? role;
  String? branchId;
  String? actorId;
  String? expiresAt;

  /// Device credential minted on activation redeem.
  String? deviceCredential;

  /// From get_tenant_config after login; null until loaded / on failure.
  TenantConfig? tenantConfig;

  /// True when a reusable demo code configured this device.
  bool demoMode = false;

  /// Shown once on the login screen after the server ended the login.
  String? signedOutMessage;

  bool get isLoggedIn => role != null && (api.token?.isNotEmpty ?? false);
  bool get isOwner => role == StaffRole.owner;

  String get tenantSlug => settings.tenantSlug;

  String get tenantName =>
      tenantConfig?.displayName ??
      (settings.tenantSlug.isNotEmpty
          ? settings.tenantSlug
          : 'PlotFarms-Restaurent');

  String? get primaryColorHex => tenantConfig?.primaryColorHex;

  /// Reads the saved login and settings. Never throws.
  Future<void> restore() async {
    await offline.restore();
    Json saved;
    try {
      final text = await _store.read();
      if (text == null) return;
      saved = (jsonDecode(text) as Map).cast<String, dynamic>();
    } catch (_) {
      return;
    }
    String? str(String key) =>
        saved[key] is String && saved[key] != '' ? saved[key] as String : null;
    settings.baseUrl = str('baseUrl') ?? settings.baseUrl;
    settings.tenantSlug = str('tenantSlug') ?? '';
    settings.printerAddress = str('printerAddress') ?? '';
    api.deviceInstallationId =
        str('deviceInstallationId') ?? api.deviceInstallationId;
    deviceCredential = str('deviceCredential');
    kotPrinter.restore(saved['kot']);
    final savedRole = roleFromString(str('role'));
    final until = DateTime.tryParse(str('expiresAt') ?? '');
    if (str('token') != null &&
        savedRole != StaffRole.unknown &&
        (until == null || until.isAfter(DateTime.now()))) {
      api.token = str('token');
      role = savedRole;
      branchId = str('branchId');
      actorId = str('actorId');
      expiresAt = str('expiresAt');
      demoMode = saved['demoMode'] == true;
      tenantConfig = offline.configFor(settings.tenantSlug);
      unawaited(loadTenantConfig());
    }
    notifyListeners();
  }

  Future<void> save() => _store.write(jsonEncode({
        'baseUrl': settings.baseUrl,
        'tenantSlug': settings.tenantSlug,
        'printerAddress': settings.printerAddress,
        'deviceInstallationId': api.deviceInstallationId,
        'deviceCredential': deviceCredential,
        'kot': kotPrinter.toJson(),
        if (isLoggedIn) ...{
          'token': api.token,
          'role': role!.name,
          'branchId': branchId,
          'actorId': actorId,
          'expiresAt': expiresAt,
          'demoMode': demoMode,
        },
      }));

  void login(AuthSession auth, {String? tenantSlug, bool demo = false}) {
    role = auth.role;
    branchId = auth.branchId;
    actorId = auth.actorId;
    expiresAt = auth.expiresAt;
    demoMode = demo;
    signedOutMessage = null;
    final slug = tenantSlug ?? auth.tenantSlug;
    if (slug != null && slug.isNotEmpty) settings.tenantSlug = slug;
    unawaited(save());
    notifyListeners();
  }

  void setTenantConfig(TenantConfig config) {
    tenantConfig = config;
    if (config.tenantSlug.isNotEmpty) settings.tenantSlug = config.tenantSlug;
    notifyListeners();
  }

  /// Best-effort branding/name load after login; failure keeps the slug
  /// as the display name and never blocks entering the app.
  Future<void> loadTenantConfig() async {
    try {
      setTenantConfig(await api.getTenantConfig());
    } catch (_) {
      // Non-fatal: screens work from the token alone.
    }
  }

  /// A new server address ends the login: the token must never be sent to
  /// a server that did not issue it.
  void updateSettings({
    required String baseUrl,
    required String tenantSlug,
  }) {
    final before = settings.normalizedBase;
    settings.baseUrl = baseUrl.trim();
    if (settings.normalizedBase != before) {
      kotPrinter.reset();
      if (isLoggedIn) logout();
    }
    final slug = tenantSlug.trim().toLowerCase();
    if (!isLoggedIn && slug != settings.tenantSlug) {
      settings.tenantSlug = slug;
      kotPrinter.reset();
    }
    unawaited(save());
    notifyListeners();
  }

  void setPrinter(String address) {
    settings.printerAddress = address.trim();
    unawaited(save());
    notifyListeners();
  }

  /// Everything that repeats while the app is open; [round] counts 15 s.
  void pulse(int round) {
    tick.value++;
    kotPrinter.poll();
    if (round % 40 == 0) {
      unawaited(_freshen());
    } else if (round % 4 == 0) {
      unawaited(attention.refresh());
    }
    unawaited(offline.sync());
  }

  /// Switches and prices from other phones, also ready for no internet.
  Future<void> _freshen() async {
    await loadTenantConfig();
    unawaited(attention.refresh());
    if (!offline.enabled) return;
    try {
      await api.menuItems();
    } catch (_) {
      // The older copy stays.
    }
  }

  void _signedOut(String message) {
    signedOutMessage = 'Please log in again: $message.';
    logout();
  }

  /// Keeps this phone's printer and KOT printing choice: it is the
  /// restaurant's device, and logins end every 12 hours.
  void logout() {
    api.token = null;
    role = null;
    branchId = null;
    actorId = null;
    expiresAt = null;
    deviceCredential = null;
    tenantConfig = null;
    demoMode = false;
    attention.clear();
    unawaited(save());
    notifyListeners();
  }

  void resetActivation() {
    settings.tenantSlug = '';
    kotPrinter.reset();
    logout();
  }
}
