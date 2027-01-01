// Models mapped to the ACTUAL core-mcp backend shapes
// (services/core-mcp/src/tools.mjs + auth endpoints in server.mjs).
// Tool/auth responses are camelCase. The only snake_case left is inside
// stored JSON blobs the backend passes through verbatim: the public
// tenant config (public.*) and the order quote snapshot (quote.*,
// packages/contracts/money.mjs). Parsing is tolerant: unknown/missing
// optional fields never crash a screen; money is integer paise
// end-to-end (Rs.1 = 100), formatted only for display.
typedef Json = Map<String, dynamic>;

String _s(Object? v, [String fallback = '']) =>
    v is String ? v : (v is num ? v.toString() : fallback);
String? _sn(Object? v) => v is String && v.isNotEmpty ? v : null;
int _i(Object? v, [int fallback = 0]) =>
    v is int ? v : (v is num ? v.round() : fallback);
bool _b(Object? v, [bool fallback = false]) => v is bool ? v : fallback;
List<Json> _list(Object? v) => v is List
    ? v.whereType<Map>().map((e) => e.cast<String, dynamic>()).toList()
    : const [];
Json _map(Object? v) =>
    v is Map ? v.cast<String, dynamic>() : const <String, dynamic>{};

/// Indian digit grouping: 1234567 paise -> "Rs.12,345.67"
String formatPaise(int paise) {
  final neg = paise < 0;
  final abs = paise.abs();
  final rupees = (abs ~/ 100).toString();
  final rem = (abs % 100).toString().padLeft(2, '0');
  String grouped;
  if (rupees.length <= 3) {
    grouped = rupees;
  } else {
    final tail = rupees.substring(rupees.length - 3);
    var head = rupees.substring(0, rupees.length - 3);
    final parts = <String>[];
    while (head.length > 2) {
      parts.insert(0, head.substring(head.length - 2));
      head = head.substring(0, head.length - 2);
    }
    if (head.isNotEmpty) parts.insert(0, head);
    grouped = '${parts.join(',')},$tail';
  }
  return '${neg ? '-' : ''}Rs.$grouped.$rem';
}

/// Server UTC timestamp -> "30 Dec, 7:30 PM" on the phone's clock.
String formatWhen(String? iso, {bool year = false}) {
  final t = iso == null ? null : DateTime.tryParse(iso)?.toLocal();
  if (t == null) return iso ?? '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug',
    'Sep', 'Oct', 'Nov', 'Dec'];
  final h = t.hour % 12 == 0 ? 12 : t.hour % 12;
  return '${t.day} ${months[t.month - 1]}${year ? ' ${t.year}' : ''}, '
      '$h:${t.minute.toString().padLeft(2, '0')} ${t.hour < 12 ? 'AM' : 'PM'}';
}

/// Rupees typed by a person -> integer paise; null when not a valid amount.
int? parseRupees(String text) {
  final m = RegExp(r'^(\d{1,7})(?:\.(\d{1,2}))?$').firstMatch(text.trim());
  if (m == null) return null;
  return int.parse(m[1]!) * 100 + int.parse((m[2] ?? '').padRight(2, '0'));
}

/// "out_for_delivery" -> "Out for delivery"
String prettyState(String state) {
  final words = state.replaceAll('_', ' ');
  return words.isEmpty ? words : words[0].toUpperCase() + words.substring(1);
}

enum StaffRole { owner, manager, cashier, chef, delivery, unknown }

StaffRole roleFromString(String? v) => switch (v) {
      'owner' => StaffRole.owner,
      'manager' => StaffRole.manager,
      'cashier' => StaffRole.cashier,
      'chef' => StaffRole.chef,
      'delivery' => StaffRole.delivery,
      _ => StaffRole.unknown,
    };

/// POST /api/auth/otp/request {phone, tenantSlug}
/// -> {sent, phone, tenantSlug, expiresInMinutes, devOtp?}
/// devOtp is present only in non-production backend mode.
class OtpRequestResult {
  const OtpRequestResult({
    required this.sent,
    required this.phone,
    required this.tenantSlug,
    required this.expiresInMinutes,
    this.devOtp,
  });
  final bool sent;
  final String phone;
  final String tenantSlug;
  final int expiresInMinutes;
  final String? devOtp;

  factory OtpRequestResult.fromJson(Json j) => OtpRequestResult(
        sent: _b(j['sent']),
        phone: _s(j['phone']),
        tenantSlug: _s(j['tenantSlug']),
        expiresInMinutes: _i(j['expiresInMinutes']),
        devOtp: _sn(j['devOtp']),
      );
}

/// POST /api/auth/otp/verify {phone, tenantSlug, code}
/// -> {token, expiresAt, role, tenantSlug, branchId, actorId, customerId}
/// Staff roles only in this app; a customer role is rejected by the
/// api client (customers use web/WhatsApp, never this app).
class AuthSession {
  const AuthSession({
    required this.token,
    required this.role,
    this.expiresAt,
    this.tenantSlug,
    this.branchId,
    this.actorId,
    this.customerId,
  });
  final String token;
  final StaffRole role;
  final String? expiresAt;
  final String? tenantSlug;
  final String? branchId;
  final String? actorId;
  final String? customerId;

  factory AuthSession.fromJson(Json j) => AuthSession(
        token: _s(j['token']),
        role: roleFromString(_sn(j['role'])),
        expiresAt: _sn(j['expiresAt']),
        tenantSlug: _sn(j['tenantSlug']),
        branchId: _sn(j['branchId']),
        actorId: _sn(j['actorId']),
        customerId: _sn(j['customerId']),
      );
}

/// POST /api/auth/activation/redeem
/// {code, phone, otp, deviceInstallationId} has two backend outcomes:
/// - owner_activation / staff_invite code: the OTP is consumed and a
///   membership is minted ->
///   {token, expiresAt, role, branchId, actorId, deviceCredential,
///    deviceInstallationId}
/// - reusable restaurant / demo code: configures the app to the tenant,
///   mints NO membership and does NOT consume the OTP ->
///   {codeType, tenantId, branchId}
///   The caller then logs in with otp/verify using the same OTP.
class ActivationResult {
  const ActivationResult({
    this.codeType,
    this.tenantId,
    this.branchId,
    this.token,
    this.expiresAt,
    this.role = StaffRole.unknown,
    this.actorId,
    this.deviceCredential,
    this.deviceInstallationId,
  });
  final String? codeType; // 'restaurant' | 'demo' on the no-token path
  final String? tenantId;
  final String? branchId;
  final String? token;
  final String? expiresAt;
  final StaffRole role;
  final String? actorId;
  final String? deviceCredential;
  final String? deviceInstallationId;

  bool get hasToken => token != null && token!.isNotEmpty;
  bool get isDemo => codeType == 'demo';

  factory ActivationResult.fromJson(Json j) => ActivationResult(
        codeType: _sn(j['codeType']),
        tenantId: _sn(j['tenantId']),
        branchId: _sn(j['branchId']),
        token: _sn(j['token']),
        expiresAt: _sn(j['expiresAt']),
        role: roleFromString(_sn(j['role'])),
        actorId: _sn(j['actorId']),
        deviceCredential: _sn(j['deviceCredential']),
        deviceInstallationId: _sn(j['deviceInstallationId']),
      );

  /// Session for the token path; null on the restaurant/demo path.
  AuthSession? toAuthSession({String? tenantSlug}) => hasToken
      ? AuthSession(
          token: token!,
          role: role,
          expiresAt: expiresAt,
          tenantSlug: tenantSlug,
          branchId: branchId,
          actorId: actorId,
        )
      : null;
}

/// get_tenant_config -> {tenantId, tenantSlug, branchId,
/// branches:[{id,name,status}], configVersion, public:{...stored config
/// blob, snake_case inside...}, staff?, owner?, role}
class BranchOption {
  const BranchOption({required this.id, required this.name, required this.status});
  final String id;
  final String name;
  final String status;
  bool get isActive => status == 'active';
}

class TenantConfig {
  const TenantConfig({
    required this.tenantId,
    required this.tenantSlug,
    required this.branchId,
    required this.branchNames,
    required this.branches,
    required this.configVersion,
    required this.publicConfig,
    required this.role,
    this.onlinePayment = false,
    this.pausedUntil,
  });

  /// Online orders are paused until then (add-on).
  final String? pausedUntil;
  bool get isPaused =>
      DateTime.tryParse(pausedUntil ?? '')?.isAfter(DateTime.now()) ?? false;

  /// A stored settings section of an add-on, such as public.loyalty.
  Json section(String name) => _map(publicConfig[name]);

  /// Switched on, and a payment company (or its stand-in) is connected.
  final bool onlinePayment;
  final String tenantId;
  final String tenantSlug;
  final String? branchId;
  final List<String> branchNames;
  final List<BranchOption> branches;
  final int configVersion;
  final Json publicConfig;
  final String role;

  /// The Phase 3 modules are on only when the owner switched them on.
  bool moduleOn(String name) {
    final v = _map(publicConfig['modules'])[name];
    return v == true || v is Map && v['enabled'] == true;
  }

  /// Display name from the stored public config blob, if present.
  String? get displayName =>
      _sn(publicConfig['name']) ?? _sn(publicConfig['display_name']);

  /// Tenant seed colour, only if the stored public config carries one
  /// (public.branding.primary_color). Absent in the demo seed; the app
  /// then keeps the default Ruchi terracotta.
  String? get primaryColorHex =>
      _sn(_map(publicConfig['branding'])['primary_color']) ??
      _sn(publicConfig['primary_color']);

  factory TenantConfig.fromJson(Json j) => TenantConfig(
        tenantId: _s(j['tenantId']),
        tenantSlug: _s(j['tenantSlug']),
        branchId: _sn(j['branchId']),
        branchNames: _list(j['branches'])
            .map((b) => _s(b['name']))
            .where((n) => n.isNotEmpty)
            .toList(),
        branches: _list(j['branches'])
            .map((b) => BranchOption(
                  id: _s(b['id']),
                  name: _s(b['name']),
                  status: _s(b['status'], 'active'),
                ))
            .where((b) => b.id.isNotEmpty)
            .toList(),
        configVersion: _i(j['configVersion']),
        publicConfig: _map(j['public']),
        onlinePayment: _map(j['onlinePayment'])['ready'] == true,
        pausedUntil: _sn(j['pausedUntil']),
        role: _s(j['role']),
      );
}

/// One order line as returned inside order_queue rows (itemSummary):
/// {id, itemId, name, variantName, addons:[{id,name,pricePaise}], qty,
///  unitPricePaise, lineTotalPaise, gstRateBp, note}
class QueueItem {
  const QueueItem({
    required this.name,
    required this.qty,
    required this.unitPricePaise,
    required this.lineTotalPaise,
    required this.gstRateBp,
    this.variantName,
    this.addonNames = const [],
    this.note,
    this.hsnSac,
  });
  final String? hsnSac;
  final String name;
  final int qty;
  final int unitPricePaise;
  final int lineTotalPaise;
  final int gstRateBp;
  final String? variantName;
  final List<String> addonNames;
  final String? note;

  factory QueueItem.fromJson(Json j) => QueueItem(
        name: _s(j['name']),
        qty: _i(j['qty'], 1),
        unitPricePaise: _i(j['unitPricePaise']),
        lineTotalPaise: _i(j['lineTotalPaise']),
        gstRateBp: _i(j['gstRateBp']),
        variantName: _sn(j['variantName']),
        addonNames: _list(j['addons'])
            .map((a) => _s(a['name']))
            .where((n) => n.isNotEmpty)
            .toList(),
        hsnSac: _sn(j['hsnSac']),
        note: _sn(j['note']),
      );
}

/// GST invoice issued at acceptance: number, type (tax_invoice /
/// bill_of_supply) and the seller details frozen on it.
class InvoiceInfo {
  const InvoiceInfo({
    required this.number,
    required this.type,
    this.issuedAt,
    this.sellerName,
    this.sellerAddress,
    this.gstin,
  });
  final String number, type;
  final String? issuedAt, sellerName, sellerAddress, gstin;

  static InvoiceInfo? fromJson(Object? v) {
    if (v is! Map) return null;
    final j = _map(v), seller = _map(j['seller']);
    return InvoiceInfo(
      number: _s(j['number']),
      type: _s(j['type']),
      issuedAt: _sn(j['issuedAt']),
      sellerName: _sn(seller['legalName']),
      sellerAddress: _sn(seller['address']),
      gstin: _sn(seller['gstin']),
    );
  }
}

/// order_queue row (orderSummary + items). [quote] is the stored
/// quote_snapshot blob (snake_case money.mjs keys) used for the bill GST
/// breakup; it is never recomputed on device.
class QueueOrder {
  const QueueOrder({
    required this.orderId,
    required this.orderNumber,
    required this.state,
    required this.paymentState,
    required this.orderType,
    required this.channel,
    required this.totalPaise,
    required this.collectAmountPaise,
    required this.items,
    this.customerName,
    this.customerPhone,
    this.deliveryAddress,
    this.paymentMethod,
    this.scheduledFor,
    this.createdAt,
    this.quote,
    this.branchId,
    this.assignedDeliveryId,
    this.note,
    this.stateReason,
    this.invoice,
    this.offlineNumber,
    this.tableName,
  });

  /// Set on the bill of a table.
  final String? tableName;

  /// The number on the ticket when the order was taken without internet.
  final String? offlineNumber;

  /// The customer chose to pay online and has not finished. The server does
  /// not let anyone accept the order before the money is there.
  bool get waitsForOnlinePayment =>
      paymentMethod == 'online_now' && paymentState == 'unpaid';
  final String? branchId, assignedDeliveryId, note, stateReason;
  final InvoiceInfo? invoice;
  final String orderId;
  final int orderNumber;
  final String state, paymentState, orderType, channel;
  final int totalPaise, collectAmountPaise;
  final List<QueueItem> items;
  final String? customerName, customerPhone, deliveryAddress;
  final String? paymentMethod, scheduledFor, createdAt;
  final Json? quote;

  int get itemsCount => items.fold(0, (sum, i) => sum + i.qty);

  factory QueueOrder.fromJson(Json j) => QueueOrder(
        orderId: _s(j['orderId']),
        orderNumber: _i(j['orderNumber']),
        state: _s(j['state']),
        paymentState: _s(j['paymentState']),
        orderType: _s(j['orderType']),
        channel: _s(j['channel']),
        totalPaise: _i(j['totalPaise']),
        collectAmountPaise: _i(j['collectAmountPaise']),
        items: _list(j['items']).map(QueueItem.fromJson).toList(),
        customerName: _sn(j['customerName']),
        customerPhone: _sn(j['customerPhone']),
        deliveryAddress: _sn(j['deliveryAddress']),
        paymentMethod: _sn(j['paymentMethod']),
        scheduledFor: _sn(j['scheduledFor']),
        createdAt: _sn(j['createdAt']),
        quote: j['quote'] is Map ? _map(j['quote']) : null,
        branchId: _sn(j['branchId']),
        assignedDeliveryId: _sn(j['assignedDeliveryId']),
        note: _sn(j['note']),
        stateReason: _sn(j['stateReason']),
        invoice: InvoiceInfo.fromJson(j['invoice']),
        offlineNumber: _sn(_map(j['offline'])['number']),
        tableName: _sn(j['tableName']),
      );
}

/// kot_list row — PRICE-FREE BY BACKEND CONSTRUCTION. Addons arrive as
/// [{name}] only (snapshot prices are stripped server-side); no price
/// fields exist here and none may be added (chef must never see prices).
class KotItem {
  const KotItem({
    required this.name,
    required this.qty,
    this.variantName,
    this.addons = const [],
    this.note,
  });
  final String name;
  final int qty;
  final String? variantName, note;
  final List<String> addons;

  factory KotItem.fromJson(Json j) => KotItem(
        name: _s(j['name']),
        qty: _i(j['qty'], 1),
        variantName: _sn(j['variantName']),
        addons: _list(j['addons'])
            .map((a) => _s(a['name']))
            .where((n) => n.isNotEmpty)
            .toList(),
        note: _sn(j['note']),
      );
}

class KotOrder {
  const KotOrder({
    required this.orderId,
    required this.orderNumber,
    required this.state,
    required this.orderType,
    required this.items,
    this.scheduledFor,
    this.createdAt,
    this.note,
    this.offlineNumber,
    this.alreadyPrinted = false,
    this.kitchenAt,
    this.tableName,
    this.round,
  });

  /// When the kitchen got it; the timer counts from here.
  final String? kitchenAt;

  /// Food for a table: each round of dishes is a ticket of its own.
  final String? tableName;
  final int? round;

  /// Taken without internet: the ticket was printed with this number then.
  final String? offlineNumber;
  final bool alreadyPrinted;

  /// Order-level kitchen note (allergies, "no onion").
  final String? note;
  final String orderId;
  final int orderNumber;
  final String state, orderType;
  final List<KotItem> items;
  final String? scheduledFor, createdAt;

  factory KotOrder.fromJson(Json j) => KotOrder(
        orderId: _s(j['orderId']),
        orderNumber: _i(j['orderNumber']),
        state: _s(j['state']),
        orderType: _s(j['orderType']),
        items: _list(j['items']).map(KotItem.fromJson).toList(),
        scheduledFor: _sn(j['scheduledFor']),
        createdAt: _sn(j['createdAt']),
        note: _sn(j['note']),
        offlineNumber: _sn(j['offlineNumber']),
        alreadyPrinted: _b(j['alreadyPrinted']),
        kitchenAt: _sn(j['kitchenAt']),
        tableName: _sn(j['tableName']),
        round: j['round'] is num ? _i(j['round']) : null,
      );
}

/// delivery_assigned_list row — address + phone to call + collect amount
/// only, by backend view construction.
class DeliveryOrder {
  const DeliveryOrder({
    required this.orderId,
    required this.orderNumber,
    required this.state,
    required this.deliveryAddress,
    required this.itemsCount,
    required this.collectAmountPaise,
    required this.paymentState,
    this.phoneToCall,
    this.scheduledFor,
    this.createdAt,
  });
  final String orderId;
  final int orderNumber;
  final String state, deliveryAddress, paymentState;
  final int itemsCount, collectAmountPaise;
  final String? phoneToCall, scheduledFor, createdAt;

  factory DeliveryOrder.fromJson(Json j) => DeliveryOrder(
        orderId: _s(j['orderId']),
        orderNumber: _i(j['orderNumber']),
        state: _s(j['state']),
        deliveryAddress: _s(j['deliveryAddress']),
        itemsCount: _i(j['itemsCount']),
        collectAmountPaise: _i(j['collectAmountPaise']),
        paymentState: _s(j['paymentState']),
        phoneToCall: _sn(j['phoneToCall']),
        scheduledFor: _sn(j['scheduledFor']),
        createdAt: _sn(j['createdAt']),
      );
}

/// kot_list: the tickets, the dishes taken off a table's order since, and the
/// server's clock, because a phone's own clock may be wrong.
class KitchenBoard {
  const KitchenBoard(this.orders, this.cancelled, this.now);
  final List<KotOrder> orders;
  final List<CancelledDish> cancelled;
  final DateTime now;

  factory KitchenBoard.fromJson(Json j) => KitchenBoard(
      _list(j['orders']).map(KotOrder.fromJson).toList(),
      _list(j['cancelled']).map(CancelledDish.fromJson).toList(),
      DateTime.tryParse(_s(j['now'])) ?? DateTime.now());

  int minutesOf(KotOrder o) {
    final from = DateTime.tryParse(o.kitchenAt ?? o.createdAt ?? '');
    final n = from == null ? 0 : now.difference(from).inMinutes;
    return n < 0 ? 0 : n;
  }
}

class CancelledDish {
  const CancelledDish(this.id, this.dish, this.qty, this.where);
  final String id, dish, where;
  final int qty;
  factory CancelledDish.fromJson(Json j) => CancelledDish(
      _s(j['id']),
      j['variantName'] == null
          ? _s(j['name'])
          : '${_s(j['name'])} (${j['variantName']})',
      _i(j['qty'], 1),
      '${j['tableName'] == null ? '' : 'Table ${j['tableName']}, '}#${_i(j['orderNumber'])}');
}

/// menu_browse variant/addon option: {id, name, pricePaise, isAvailable}
class MenuOption {
  const MenuOption({
    required this.id,
    required this.name,
    required this.pricePaise,
    required this.isAvailable,
    this.choiceId,
    int? listPricePaise,
  }) : listPricePaise = listPricePaise ?? pricePaise;
  final String id, name;
  final int pricePaise;

  /// The normal price; [pricePaise] is lower during a happy hour.
  final int listPricePaise;

  /// The [MenuChoice] this add-on belongs to.
  final String? choiceId;
  final bool isAvailable;

  factory MenuOption.fromJson(Json j) => MenuOption(
        id: _s(j['id']),
        name: _s(j['name']),
        pricePaise: _i(j['pricePaise']),
        isAvailable: _b(j['isAvailable'], true),
        choiceId: _sn(j['choiceId']),
        listPricePaise: j['listPricePaise'] is num ? _i(j['listPricePaise']) : null,
      );

  MenuOption atListPrice() => MenuOption(
      id: id, name: name, pricePaise: listPricePaise, isAvailable: isAvailable,
      choiceId: choiceId);
}

/// "Choose 1 curry": between [min] and [max] of the add-ons in this group.
class MenuChoice {
  const MenuChoice(this.id, this.name, this.min, this.max);
  final String id, name;
  final int min, max;
  factory MenuChoice.fromJson(Json j) =>
      MenuChoice(_s(j['id']), _s(j['name']), _i(j['min']), _i(j['max'], 1));

  String get rule => min == max
      ? 'choose $min'
      : min == 0
          ? 'up to $max'
          : 'choose $min to $max';
}

/// menu_browse returns a FLAT items[] list (plus sessions[]); category is
/// a plain string on each item, sessions are session-name strings.
class MenuItem {
  const MenuItem({
    required this.id,
    required this.name,
    required this.category,
    required this.pricePaise,
    required this.gstRateBp,
    required this.isAvailable,
    this.isVeg,
    this.sessions = const [],
    this.variants = const [],
    this.addons = const [],
    this.choices = const [],
    int? listPricePaise,
  }) : listPricePaise = listPricePaise ?? pricePaise;
  final String id, name, category;
  final int listPricePaise;
  final List<MenuChoice> choices;
  final int pricePaise, gstRateBp;
  final bool isAvailable;
  final bool? isVeg;
  final List<String> sessions;
  final List<MenuOption> variants;
  final List<MenuOption> addons;

  MenuItem copyWith({int? pricePaise, bool? isAvailable}) => _copy(
      pricePaise ?? this.pricePaise, isAvailable ?? this.isAvailable,
      variants, addons);

  /// Without the happy hour it was saved with.
  MenuItem atListPrice() => _copy(listPricePaise, isAvailable,
      [for (final v in variants) v.atListPrice()],
      [for (final a in addons) a.atListPrice()]);

  MenuItem _copy(int price, bool available, List<MenuOption> sizes,
          List<MenuOption> extras) =>
      MenuItem(
        id: id,
        name: name,
        category: category,
        pricePaise: price,
        gstRateBp: gstRateBp,
        isAvailable: available,
        isVeg: isVeg,
        sessions: sessions,
        variants: sizes,
        addons: extras,
        choices: choices,
      );

  factory MenuItem.fromJson(Json j) => MenuItem(
        id: _s(j['id']),
        name: _s(j['name']),
        category: _s(j['category']),
        pricePaise: _i(j['pricePaise']),
        gstRateBp: _i(j['gstRateBp']),
        isAvailable: _b(j['isAvailable'], true),
        isVeg: j['isVeg'] is bool ? j['isVeg'] as bool : null,
        sessions:
            (j['sessions'] as List? ?? const []).whereType<String>().toList(),
        variants: _list(j['variants']).map(MenuOption.fromJson).toList(),
        addons: _list(j['addons']).map(MenuOption.fromJson).toList(),
        choices: _list(j['choices']).map(MenuChoice.fromJson).toList(),
        listPricePaise: j['listPricePaise'] is num ? _i(j['listPricePaise']) : null,
      );

  static List<MenuItem> parseBrowse(Json data) =>
      _list(data['items']).map(MenuItem.fromJson).toList();
}

/// daily_sales (owner-only) -> {date, orderCount, grossPaise,
/// byState:[{state,orders,grossPaise}], collectedPaise,
/// byMethod:[{method,payments,collectedPaise}]}
/// The backend provides no net/GST/online/outstanding split; the
/// dashboard shows only what is returned, never invented figures.
class DailySalesState {
  const DailySalesState({
    required this.state,
    required this.orders,
    required this.grossPaise,
  });
  final String state;
  final int orders;
  final int grossPaise;

  factory DailySalesState.fromJson(Json j) => DailySalesState(
        state: _s(j['state']),
        orders: _i(j['orders']),
        grossPaise: _i(j['grossPaise']),
      );
}

class DailySalesMethod {
  const DailySalesMethod({
    required this.method,
    required this.payments,
    required this.collectedPaise,
  });
  final String method;
  final int payments;
  final int collectedPaise;

  factory DailySalesMethod.fromJson(Json j) => DailySalesMethod(
        method: _s(j['method']),
        payments: _i(j['payments']),
        collectedPaise: _i(j['collectedPaise']),
      );
}

class DailySales {
  const DailySales({
    required this.date,
    required this.orderCount,
    required this.grossPaise,
    required this.byState,
    required this.collectedPaise,
    required this.byMethod,
  });
  final String date;
  final int orderCount;
  final int grossPaise;
  final List<DailySalesState> byState;
  final int collectedPaise;
  final List<DailySalesMethod> byMethod;

  int ordersInState(String state) =>
      byState.where((s) => s.state == state).fold(0, (sum, s) => sum + s.orders);

  int collectedByMethod(String method) => byMethod
      .where((m) => m.method == method)
      .fold(0, (sum, m) => sum + m.collectedPaise);

  factory DailySales.fromJson(Json j) => DailySales(
        date: _s(j['date']),
        orderCount: _i(j['orderCount']),
        grossPaise: _i(j['grossPaise']),
        byState: _list(j['byState']).map(DailySalesState.fromJson).toList(),
        collectedPaise: _i(j['collectedPaise']),
        byMethod: _list(j['byMethod']).map(DailySalesMethod.fromJson).toList(),
      );
}

/// get_available_slots slot: {id, session, startsAt, endsAt, capacity,
/// bookedCount, remaining, isBookable}
class SlotOption {
  const SlotOption({
    required this.id,
    required this.startsAt,
    required this.isBookable,
    this.session,
    this.remaining,
  });
  final String id, startsAt;
  final bool isBookable;
  final String? session;
  final int? remaining;

  factory SlotOption.fromJson(Json j) => SlotOption(
        id: _s(j['id']),
        startsAt: _s(j['startsAt']),
        isBookable: _b(j['isBookable'], false),
        session: _sn(j['session']),
        remaining: j['remaining'] is num ? (j['remaining'] as num).toInt() : null,
      );
}

/// order_manual_create result (order summary + manual provenance:
/// source manual_phone/manual_walk_in, entrySurface, createdBy +
/// creatorRole snapshot, acceptedBy = creator). State is accepted (ASAP)
/// or scheduled — confirming is the acceptance (FR-MAN-07).
/// Selling totals only — bought price/margin never reach this app screen.
class ManualOrderResult {
  const ManualOrderResult({
    required this.orderId,
    required this.orderNumber,
    required this.state,
    required this.totalPaise,
    required this.source,
    required this.entry,
    this.entrySurface,
    this.createdBy,
    this.creatorRole,
    this.acceptedBy,
    this.customerId,
  });
  final String orderId, state, source, entry;
  final int orderNumber, totalPaise;
  final String? entrySurface, createdBy, creatorRole, acceptedBy, customerId;

  factory ManualOrderResult.fromJson(Json j) => ManualOrderResult(
        orderId: _s(j['orderId']),
        orderNumber: _i(j['orderNumber']),
        state: _s(j['state']),
        totalPaise: _i(j['totalPaise']),
        source: _s(j['source']),
        entry: _s(j['entry']),
        entrySurface: _sn(j['entrySurface']),
        createdBy: _sn(j['createdBy']),
        creatorRole: _sn(j['creatorRole']),
        acceptedBy: _sn(j['acceptedBy']),
        customerId: _sn(j['customerId']),
      );
}

/// delivery_staff_list row; staff_list rows also carry role/status/phone.
class StaffMember {
  const StaffMember({
    required this.membershipId,
    this.displayName,
    this.phone,
    this.role = StaffRole.delivery,
    this.status = 'active',
    this.branchId,
    this.email,
  });
  final String membershipId, status;
  final String? displayName, phone, branchId, email;
  final StaffRole role;
  bool get isActive => status == 'active';
  String get label => displayName ?? phone ?? 'Unnamed staff';

  factory StaffMember.fromJson(Json j) => StaffMember(
        membershipId: _s(j['membershipId']),
        displayName: _sn(j['displayName']),
        phone: _sn(j['phone']) ??
            (j['phoneLast4'] == null ? null : 'Phone ending ${j['phoneLast4']}'),
        role: j['role'] == null
            ? StaffRole.delivery
            : roleFromString(_sn(j['role'])),
        status: _s(j['status'], 'active'),
        branchId: _sn(j['branchId']),
        email: _sn(j['email']),
      );
}

/// create_staff_invite result. The code is shown once and never again.
class StaffInvite {
  const StaffInvite(this.code, this.phone, this.role, this.expiresAt);
  final String code, phone, role;
  final String? expiresAt;
  factory StaffInvite.fromJson(Json j) => StaffInvite(
      _s(j['code']), _s(j['phone']), _s(j['role']), _sn(j['expiresAt']));
}

/// branch_tax_list row; empty until the owner fills it in.
class BranchTax {
  const BranchTax({
    required this.branchId,
    required this.branchName,
    this.legalName,
    this.address,
    this.gstin,
    this.scheme = 'regular',
    this.invoicePrefix,
  });
  final String branchId, branchName, scheme;
  final String? legalName, address, gstin, invoicePrefix;

  factory BranchTax.fromJson(Json j) => BranchTax(
        branchId: _s(j['branchId']),
        branchName: _s(j['branchName']),
        legalName: _sn(j['legalName']),
        address: _sn(j['address']),
        gstin: _sn(j['gstin']),
        scheme: _s(j['scheme'], 'regular'),
        invoicePrefix: _sn(j['invoicePrefix']),
      );
}

/// audit_list row (owner only).
class AuditEntry {
  const AuditEntry({
    required this.id,
    required this.at,
    required this.action,
    required this.detail,
    this.actorRole,
    this.actorName,
  });
  final String id, at, action;
  final String? actorRole, actorName;
  final Json detail;

  factory AuditEntry.fromJson(Json j) => AuditEntry(
        id: _s(j['id']),
        at: _s(j['at']),
        action: _s(j['action']),
        detail: _map(j['detail']),
        actorRole: _sn(j['actorRole']),
        actorName: _sn(j['actorName']),
      );
}

class AuditPage {
  const AuditPage(this.entries, this.nextCursor);
  final List<AuditEntry> entries;
  final String? nextCursor;
  factory AuditPage.fromJson(Json j) => AuditPage(
      _list(j['entries']).map(AuditEntry.fromJson).toList(),
      _sn(j['nextCursor']));
}

List<StaffMember> parseStaff(Json j) =>
    _list(j['staff']).map(StaffMember.fromJson).toList();
List<BranchTax> parseBranchTax(Json j) =>
    _list(j['branches']).map(BranchTax.fromJson).toList();
