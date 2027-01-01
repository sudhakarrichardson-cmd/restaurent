// Core API client. No pub dependencies: dart:io HttpClient only.
// Aligned to the actual backend (services/core-mcp/src/server.mjs +
// tools.mjs): envelope {ok, data} | {ok, error:{code,message,details?}},
// Bearer token auth, camelCase tool/auth fields throughout.
//   POST /api/auth/otp/request       {phone, tenantSlug}
//                                    -> {sent, phone, tenantSlug,
//                                        expiresInMinutes, devOtp?}
//   POST /api/auth/otp/verify        {phone, tenantSlug, code} -> session
//   POST /api/auth/activation/redeem {code, phone, otp,
//                                     deviceInstallationId}
//   POST /api/tools/:tool            tool args JSON (camelCase)
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'models.dart';

class ApiException implements Exception {
  ApiException(this.code, this.message, {this.statusCode});
  final String code;
  final String message;
  final int? statusCode;

  /// The request did not reach Core, or Core's answer did not reach us. Then
  /// nobody knows whether it was done, so it is sent again with its own key.
  bool get isConnection =>
      const {'NETWORK', 'TIMEOUT', 'BAD_RESPONSE'}.contains(code) ||
      (statusCode ?? 0) >= 500;
  @override
  String toString() => message.isEmpty ? code : '$code: $message';
}

/// Mutable connection settings; AppSession saves them encrypted.
class ApiSettings {
  ApiSettings({
    this.baseUrl = defaultBaseUrl,
    this.tenantSlug = '',
    this.printerAddress = '',
  });

  /// Android emulator -> host machine. Physical device: use the PC's LAN IP
  /// (e.g. http://192.168.1.10:8787) via Settings.
  static const defaultBaseUrl = 'http://10.0.2.2:8787';
  String baseUrl;

  /// Restaurant slug (e.g. demo-dosa-house). Required by the backend OTP
  /// endpoints; entered on the activation/login screen, kept for the
  /// session so returning staff do not retype it.
  String tenantSlug;
  String printerAddress; // Bluetooth MAC, e.g. 00:11:22:33:44:55
  String get normalizedBase => baseUrl.trim().replaceAll(RegExp(r'/+$'), '');
}

String newUuid() {
  final r = Random.secure();
  final bytes = List<int>.generate(16, (_) => r.nextInt(256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  String h(int i) => bytes[i].toRadixString(16).padLeft(2, '0');
  return '${h(0)}${h(1)}${h(2)}${h(3)}-${h(4)}${h(5)}-${h(6)}${h(7)}-'
      '${h(8)}${h(9)}-${h(10)}${h(11)}${h(12)}${h(13)}${h(14)}${h(15)}';
}

/// Installation id sent on activation redeem; the backend binds the code
/// reservation + device credential to it. AppSession saves it, so it stays
/// the same until the app is reinstalled.
String newDeviceInstallationId() => 'android-${newUuid()}';

class RestaurantApi {
  RestaurantApi(this.settings)
      : deviceInstallationId = newDeviceInstallationId();
  final ApiSettings settings;
  String deviceInstallationId;
  String? token;

  /// Called when the server refuses the current token (expired after 12
  /// hours, or the owner suspended this person).
  void Function(String message)? onSignedOut;

  /// Every answer from the server, and every time there was none.
  void Function(String tool, Json data)? onAnswer;
  void Function()? onNoConnection;

  Future<Json> _post(String path, Json body, {bool auth = true}) async {
    final uri = Uri.parse('${settings.normalizedBase}$path');
    final sentToken = auth ? token : null;
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 10);
    try {
      final req = await client.postUrl(uri).timeout(const Duration(seconds: 15));
      req.headers.contentType = ContentType.json;
      if (sentToken != null && sentToken.isNotEmpty) {
        req.headers.set(HttpHeaders.authorizationHeader, 'Bearer $sentToken');
      }
      req.write(jsonEncode(body));
      final res = await req.close().timeout(const Duration(seconds: 20));
      final text = await res.transform(utf8.decoder).join();
      Json envelope;
      try {
        final decoded = jsonDecode(text);
        envelope = decoded is Map ? decoded.cast<String, dynamic>() : const {};
      } on FormatException {
        throw ApiException('BAD_RESPONSE',
            'Server returned non-JSON (HTTP ${res.statusCode}). Check base URL.',
            statusCode: res.statusCode);
      }
      if (envelope['ok'] == true) {
        final data = envelope['data'];
        return data is Map ? data.cast<String, dynamic>() : <String, dynamic>{};
      }
      final err = (envelope['error'] as Map?)?.cast<String, dynamic>() ?? const {};
      final failure = ApiException(
        err['code']?.toString() ?? 'HTTP_${res.statusCode}',
        err['message']?.toString() ?? 'Request failed (HTTP ${res.statusCode})',
        statusCode: res.statusCode,
      );
      // Ignore a late answer to an old token after a new login.
      if (failure.code == 'UNAUTHENTICATED' &&
          sentToken != null && sentToken == token) {
        onSignedOut?.call(failure.message);
      }
      throw failure;
    } on IOException catch (e) {
      if (settings.normalizedBase.startsWith('https:')) {
        throw ApiException('NETWORK',
            'No connection to the server. Check the internet on this phone.');
      }
      throw ApiException('NETWORK',
          'Cannot reach ${settings.normalizedBase} (${e is SocketException ? e.message : 'connection lost'}). '
          'Emulator default is 10.0.2.2; on a phone use the PC LAN IP in Settings.');
    } on TimeoutException {
      throw ApiException('TIMEOUT', 'Server did not respond in time. Retry.');
    } finally {
      client.close(force: true);
    }
  }

  Future<Json> tool(String name, [Json args = const {}]) async {
    try {
      final data = await _post('/api/tools/$name', args);
      onAnswer?.call(name, data);
      return data;
    } on ApiException catch (e) {
      if (e.isConnection) onNoConnection?.call();
      rethrow;
    }
  }

  // ---- Activation + auth -------------------------------------------------
  // Backend order of operations: request OTP first (needs phone +
  // tenantSlug), then redeem the code with phone + OTP +
  // deviceInstallationId. Redeeming an owner/staff-invite code consumes
  // the OTP and returns a session token; redeeming a reusable
  // restaurant/demo code returns {codeType, tenantId, branchId} and
  // leaves the OTP unconsumed, so the caller logs in via verifyOtp with
  // the same OTP (see ActivationScreen).

  Future<OtpRequestResult> requestOtp({
    required String phone,
    required String tenantSlug,
    String email = '',
    String purpose = 'login',
  }) async =>
      OtpRequestResult.fromJson(await _post(
        '/api/auth/otp/request',
        {
          'phone': phone,
          'tenantSlug': tenantSlug,
          'purpose': purpose,
          if (email.isNotEmpty) 'email': email,
        },
        auth: false,
      ));

  Future<ActivationResult> redeemActivationCode({
    required String code,
    required String phone,
    required String otp,
  }) async {
    final result = ActivationResult.fromJson(await _post(
      '/api/auth/activation/redeem',
      {
        'code': code,
        'phone': phone,
        'otp': otp,
        'deviceInstallationId': deviceInstallationId,
      },
      auth: false,
    ));
    if (result.hasToken) {
      _requireStaffRole(result.role);
      token = result.token;
    }
    return result;
  }

  Future<AuthSession> verifyOtp({
    required String phone,
    required String tenantSlug,
    required String code,
  }) async {
    final session = AuthSession.fromJson(await _post(
      '/api/auth/otp/verify',
      {'phone': phone, 'tenantSlug': tenantSlug, 'code': code},
      auth: false,
    ));
    if (session.token.isEmpty) {
      throw ApiException('BAD_RESPONSE', 'Login succeeded but no token returned.');
    }
    _requireStaffRole(session.role);
    token = session.token;
    return session;
  }

  /// This app is owner/staff only. otp/verify also logs customers in
  /// (role customer) — never route them into staff screens.
  void _requireStaffRole(StaffRole role) {
    if (role == StaffRole.unknown) {
      token = null;
      throw ApiException('FORBIDDEN_SCOPE',
          'This phone number is not owner/staff for this restaurant. '
          'Customers order from the web/WhatsApp, not this app.');
    }
  }

  // ---- Tools --------------------------------------------------------------
  /// Guest callers must pass tenantSlug; authenticated callers may omit it
  /// (tenant comes from the token).
  Future<TenantConfig> getTenantConfig({String? tenantSlug}) async =>
      TenantConfig.fromJson(await tool('get_tenant_config', {
        if (tenantSlug != null && tenantSlug.isNotEmpty)
          'tenantSlug': tenantSlug,
      }));

  Future<List<QueueOrder>> orderQueue({List<String>? states}) async {
    final data = await tool('order_queue', {
      if (states != null) 'states': states,
    });
    return _orders(data).map(QueueOrder.fromJson).toList();
  }

  Future<void> orderAccept(String orderId) async {
    await tool('order_accept', {'orderId': orderId});
  }

  Future<void> orderReject(String orderId, String reason) async {
    await tool('order_reject', {'orderId': orderId, 'reason': reason});
  }

  Future<KitchenBoard> kitchenBoard() async =>
      KitchenBoard.fromJson(await tool('kot_list'));
  Future<List<KotOrder>> kotList() async => (await kitchenBoard()).orders;

  /// state: 'preparing' | 'ready' (backend field is `state`)
  Future<void> orderKitchenUpdate(String orderId, String state) async {
    await tool('order_kitchen_update', {'orderId': orderId, 'state': state});
  }

  Future<List<DeliveryOrder>> deliveryAssignedList() async {
    final data = await tool('delivery_assigned_list');
    return _orders(data).map(DeliveryOrder.fromJson).toList();
  }

  /// state: out_for_delivery | delivered | delivery_failed | returned
  /// (backend field is `state`)
  Future<void> orderDeliveryUpdate(String orderId, String state,
      {String? reason}) async {
    await tool('order_delivery_update', {
      'orderId': orderId,
      'state': state,
      if (reason != null && reason.isNotEmpty) 'reason': reason,
    });
  }

  Future<void> orderAssignDelivery(String orderId, String membershipId) =>
      tool('order_assign_delivery',
          {'orderId': orderId, 'deliveryMembershipId': membershipId});

  Future<void> orderCancel(String orderId, String reason) => tool(
      'order_cancel_request', {'orderId': orderId, 'reason': reason});

  /// method: cash | upi. The server refuses more than is still due.
  Future<void> paymentRecord(String orderId, int amountPaise, String method) =>
      tool('payment_record', {
        'orderId': orderId,
        'amountPaise': amountPaise,
        'method': method,
      });

  // ---- Staff, settings, audit ---------------------------------------------
  Future<List<StaffMember>> deliveryStaff() async =>
      parseStaff(await tool('delivery_staff_list'));

  Future<List<StaffMember>> staffList() async =>
      parseStaff(await tool('staff_list'));

  Future<void> staffUpdate(String membershipId,
          {String? status, String? displayName, String? email}) =>
      tool('staff_update', {
        'membershipId': membershipId,
        if (status != null) 'status': status,
        if (displayName != null) 'displayName': displayName,
        if (email != null) 'email': email,
      });

  Future<StaffInvite> staffInvite(String phone, String role) async =>
      StaffInvite.fromJson(
          await tool('create_staff_invite', {'phone': phone, 'role': role}));

  /// Owner only. [version] is the configVersion these changes were made
  /// against; the server refuses if someone else saved in between.
  Future<void> configUpdate(int version, Json changes) => tool(
      'config_update', {'expectedVersion': version, 'changes': changes});

  Future<List<BranchTax>> branchTaxList() async =>
      parseBranchTax(await tool('branch_tax_list'));

  Future<void> branchTaxSet(Json profile) => tool('branch_tax_set', profile);

  Future<AuditPage> auditList({String? cursor}) async =>
      AuditPage.fromJson(await tool('audit_list', {
        'limit': 50,
        if (cursor != null) 'cursor': cursor,
      }));

  Future<List<MenuItem>> menuItems() async =>
      MenuItem.parseBrowse(await tool('menu_browse'));

  Future<void> menuItemUpdatePrice(String itemId, int pricePaise,
      {String? variantId}) async {
    await tool('menu_item_update', {
      'itemId': itemId,
      if (variantId != null) 'variantId': variantId,
      'pricePaise': pricePaise,
    });
  }

  Future<void> menuItemAvailabilitySet(String itemId, bool isAvailable) async {
    await tool('menu_item_availability_set', {
      'itemId': itemId,
      'isAvailable': isAvailable,
    });
  }

  // ---- Manual order-taking (owner/manager/cashier; server enforces) ------
  Future<List<SlotOption>> availableSlots({String? branchId}) async {
    final data = await tool('get_available_slots', {
      if (branchId != null && branchId.isNotEmpty) 'branchId': branchId,
    });
    final list = data['slots'];
    return list is List
        ? list
            .whereType<Map>()
            .map((e) => SlotOption.fromJson(e.cast<String, dynamic>()))
            .where((s) => s.isBookable)
            .toList()
        : const [];
  }

  /// Server quote grand total (paise) for the manual-entry bill preview.
  Future<Json> cartQuote({
    required List<Json> lines,
    required String orderType,
    String? branchId,
    Json extras = const {},
  }) =>
      tool('cart_quote', {
        'lines': lines,
        'orderType': orderType,
        if (branchId != null && branchId.isNotEmpty) 'branchId': branchId,
        ...extras,
      });

  Future<int> cartQuoteTotalPaise({
    required List<Json> lines,
    required String orderType,
    String? branchId,
  }) async {
    final data = await cartQuote(
        lines: lines, orderType: orderType, branchId: branchId);
    final quote = (data['quote'] as Map?)?.cast<String, dynamic>() ?? const {};
    final total = quote['grand_total_paise'];
    return total is num ? total.toInt() : 0;
  }

  /// Phone/walk-in order entry (FR-MAN). Idempotency key is generated
  /// once per entry form by the screen, so a double-tap/retry cannot
  /// duplicate; collected payment is recorded atomically server-side.
  /// Walk-in takeaway name/phone are optional (anonymous counter order);
  /// owner may pass branchId, manager/cashier are branch-bound server-side.
  Future<ManualOrderResult> manualOrderCreate({
    required String entry,
    String? customerName,
    String? customerPhone,
    required List<Json> lines,
    required String orderType,
    required String paymentMethod,
    required String idempotencyKey,
    String? branchId,
    Json? address,
    String? slotId,
    String? paymentCollectedMethod,
    String? note,
    Json extras = const {},
  }) async =>
      ManualOrderResult.fromJson(await tool('order_manual_create', {
        'entry': entry,
        'entrySurface': 'android_app',
        if (branchId != null && branchId.isNotEmpty) 'branchId': branchId,
        'customer': {
          if (customerName != null && customerName.isNotEmpty)
            'name': customerName,
          if (customerPhone != null && customerPhone.isNotEmpty)
            'phone': customerPhone,
        },
        'lines': lines,
        'orderType': orderType,
        'paymentMethod': paymentMethod,
        'idempotencyKey': idempotencyKey,
        if (address != null) 'address': address,
        if (slotId != null && slotId.isNotEmpty) 'slotId': slotId,
        if (paymentCollectedMethod != null)
          'paymentCollected': {'method': paymentCollectedMethod},
        if (note != null && note.isNotEmpty) 'note': note,
        ...extras,
      }));

  /// Today's sales. The server picks the day in the restaurant's time zone;
  /// the phone's own date can be another one.
  Future<DailySales> dailySales() async =>
      DailySales.fromJson(await tool('daily_sales', {}));

  List<Json> _orders(Json data) {
    final list = data['orders'];
    return list is List
        ? list.whereType<Map>().map((e) => e.cast<String, dynamic>()).toList()
        : const [];
  }
}
