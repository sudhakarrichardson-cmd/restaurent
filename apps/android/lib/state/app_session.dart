import 'package:flutter/foundation.dart';

import '../api/api_client.dart';
import '../api/models.dart';

/// Single in-memory session (no persistence plugin; restart = re-login).
/// Token lives only here + ApiClient; never logged, never in chat.
/// Tenant/role always come from the backend token response, never from
/// anything typed on the device.
class AppSession extends ChangeNotifier {
  AppSession() : settings = ApiSettings() {
    api = RestaurantApi(settings);
  }
  final ApiSettings settings;
  late final RestaurantApi api;

  StaffRole? role;
  String? branchId;
  String? actorId;

  /// Device credential minted on activation redeem (in-memory only).
  String? deviceCredential;

  /// From get_tenant_config after login; null until loaded / on failure.
  TenantConfig? tenantConfig;

  /// True when a reusable demo code configured this device.
  bool demoMode = false;

  bool get isLoggedIn => role != null && (api.token?.isNotEmpty ?? false);

  String get tenantSlug => settings.tenantSlug;

  String get tenantName =>
      tenantConfig?.displayName ??
      (settings.tenantSlug.isNotEmpty
          ? settings.tenantSlug
          : 'PlotFarms-Restaurent');

  String? get primaryColorHex => tenantConfig?.primaryColorHex;

  void login(AuthSession auth, {String? tenantSlug, bool demo = false}) {
    role = auth.role;
    branchId = auth.branchId;
    actorId = auth.actorId;
    demoMode = demo;
    final slug = tenantSlug ?? auth.tenantSlug;
    if (slug != null && slug.isNotEmpty) settings.tenantSlug = slug;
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

  void logout() {
    api.token = null;
    role = null;
    branchId = null;
    actorId = null;
    deviceCredential = null;
    tenantConfig = null;
    demoMode = false;
    notifyListeners();
  }

  void resetActivation() {
    logout();
    settings.tenantSlug = '';
    notifyListeners();
  }
}
