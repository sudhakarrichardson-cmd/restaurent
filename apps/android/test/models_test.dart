import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/api/api_client.dart';
import 'package:restaurent/api/models.dart';
import 'package:restaurent/screens/activation_screen.dart';

// Fixtures mirror the ACTUAL backend responses in
// services/core-mcp/src/tools.mjs / server.mjs (camelCase). If a backend
// shape changes, these tests should change with it — not the reverse.
void main() {
  group('formatPaise (Indian grouping)', () {
    test('formats paise', () {
      expect(formatPaise(0), 'Rs.0.00');
      expect(formatPaise(25200), 'Rs.252.00');
      expect(formatPaise(1234567), 'Rs.12,345.67');
      expect(formatPaise(10000000), 'Rs.1,00,000.00');
      expect(formatPaise(-500), '-Rs.5.00');
    });
  });

  group('activation code grouping', () {
    test('groups 16 chars as 4-4-4-4, uppercases, strips separators', () {
      expect(formatActivationCode('abcd1234efgh5678'), 'ABCD-1234-EFGH-5678');
      expect(formatActivationCode('ab cd-12'), 'ABCD-12');
      expect(formatActivationCode('A' * 20), 'AAAA-AAAA-AAAA-AAAA');
      expect(normalizeActivationCode('abcd-1234'), 'ABCD1234');
    });

    test('deviceInstallationId is generated and unique per call', () {
      final a = newDeviceInstallationId();
      final b = newDeviceInstallationId();
      expect(a, startsWith('android-'));
      expect(a, isNot(b));
    });
  });

  group('auth shapes', () {
    test('otp/request response parses devOtp (camelCase)', () {
      final result = OtpRequestResult.fromJson(const {
        'sent': true,
        'phone': '+919000000001',
        'tenantSlug': 'demo-dosa-house',
        'expiresInMinutes': 10,
        'devOtp': '123456',
      });
      expect(result.sent, isTrue);
      expect(result.tenantSlug, 'demo-dosa-house');
      expect(result.devOtp, '123456');
    });

    test('otp/verify response parses session', () {
      final session = AuthSession.fromJson(const {
        'token': 'tok',
        'expiresAt': '2026-12-29T12:00:00.000Z',
        'role': 'cashier',
        'tenantSlug': 'demo-dosa-house',
        'branchId': 'b1',
        'actorId': 'm1',
        'customerId': null,
      });
      expect(session.token, 'tok');
      expect(session.role, StaffRole.cashier);
      expect(session.branchId, 'b1');
    });

    test('activation redeem (invite) parses token + device credential', () {
      final result = ActivationResult.fromJson(const {
        'token': 'tok',
        'expiresAt': '2026-12-29T12:00:00.000Z',
        'role': 'owner',
        'branchId': null,
        'actorId': 'm1',
        'deviceCredential': 'cred',
        'deviceInstallationId': 'android-x',
      });
      expect(result.hasToken, isTrue);
      expect(result.role, StaffRole.owner);
      expect(result.deviceCredential, 'cred');
      expect(result.toAuthSession(tenantSlug: 'demo')?.role, StaffRole.owner);
    });

    test('activation redeem (restaurant/demo) has no token', () {
      final result = ActivationResult.fromJson(const {
        'codeType': 'demo',
        'tenantId': 't1',
        'branchId': 'b1',
      });
      expect(result.hasToken, isFalse);
      expect(result.isDemo, isTrue);
      expect(result.toAuthSession(), isNull);
    });

    test('get_tenant_config parses name from public config blob', () {
      final config = TenantConfig.fromJson(const {
        'tenantId': 't1',
        'tenantSlug': 'demo-dosa-house',
        'branchId': 'b1',
        'branches': [
          {'id': 'b1', 'name': 'Main Branch', 'status': 'active'}
        ],
        'configVersion': 1,
        'public': {
          'name': 'Demo Dosa House (fictional)',
          'slug': 'demo-dosa-house',
          'currency': 'INR',
        },
        'role': 'owner',
      });
      expect(config.displayName, 'Demo Dosa House (fictional)');
      expect(config.branchNames, ['Main Branch']);
      expect(config.primaryColorHex, isNull);
    });
  });

  group('order shapes', () {
    test('order_queue row parses camelCase totals, flat items, addons', () {
      final order = QueueOrder.fromJson(const {
        'orderId': 'o1',
        'orderNumber': 101,
        'state': 'placed',
        'paymentState': 'unpaid',
        'orderType': 'delivery',
        'channel': 'web',
        'branchId': 'b1',
        'customerId': 'c1',
        'customerName': 'Test Customer',
        'customerPhone': '+919000000010',
        'deliveryAddress': '1 Test Street',
        'paymentMethod': 'cash_on_delivery',
        'totalPaise': 30000,
        'collectAmountPaise': 30000,
        'scheduledFor': null,
        'createdAt': '2026-12-29T00:00:00.000Z',
        'items': [
          {
            'id': 'oi1',
            'itemId': 'i1',
            'name': 'Masala Dosa',
            'variantName': 'Large',
            'addons': [
              {'id': 'a1', 'name': 'Extra chutney', 'pricePaise': 2000}
            ],
            'qty': 2,
            'unitPricePaise': 14000,
            'lineTotalPaise': 28000,
            'gstRateBp': 500,
            'note': null,
          }
        ],
      });
      expect(order.orderId, 'o1');
      expect(order.orderNumber, 101);
      expect(order.totalPaise, 30000);
      expect(order.itemsCount, 2);
      expect(order.items.single.addonNames, ['Extra chutney']);
      expect(order.items.single.unitPricePaise, 14000);
    });

    test('kot_list row parses addon {name} objects, no prices', () {
      final order = KotOrder.fromJson(const {
        'orderId': 'o1',
        'orderNumber': 101,
        'orderType': 'delivery',
        'state': 'accepted',
        'scheduledFor': null,
        'createdAt': '2026-12-29T00:00:00.000Z',
        'items': [
          {
            'name': 'Idli',
            'variantName': null,
            'addons': [
              {'name': 'Extra sambar'}
            ],
            'qty': 4,
            'note': 'Less spicy',
          }
        ],
      });
      expect(order.orderNumber, 101);
      expect(order.items.single.qty, 4);
      expect(order.items.single.addons, ['Extra sambar']);
    });

    test('delivery_assigned_list row parses phoneToCall + collect', () {
      final order = DeliveryOrder.fromJson(const {
        'orderId': 'o1',
        'orderNumber': 102,
        'state': 'ready',
        'deliveryAddress': '1 Test Street, Kavali',
        'phoneToCall': '+919000000010',
        'collectAmountPaise': 30000,
        'itemsCount': 3,
        'paymentState': 'unpaid',
        'scheduledFor': null,
        'createdAt': '2026-12-29T00:00:00.000Z',
      });
      expect(order.deliveryAddress, contains('Kavali'));
      expect(order.phoneToCall, '+919000000010');
      expect(order.collectAmountPaise, 30000);
    });
  });

  group('menu + sales shapes', () {
    test('menu_browse parses FLAT items with isAvailable/isVeg', () {
      final items = MenuItem.parseBrowse(const {
        'sessions': [
          {
            'id': 's1',
            'name': 'breakfast',
            'startsAt': '07:00:00',
            'endsAt': '11:00:00',
            'isEnabled': true,
          }
        ],
        'items': [
          {
            'id': 'i1',
            'name': 'Idli',
            'description': null,
            'category': 'Tiffins',
            'isVeg': true,
            'pricePaise': 6000,
            'gstRateBp': 500,
            'isAvailable': false,
            'sessions': ['breakfast'],
            'variants': [
              {
                'id': 'v1',
                'name': 'Plate (4 pc)',
                'pricePaise': 8000,
                'isAvailable': true,
              }
            ],
            'addons': <Object>[],
          }
        ],
      });
      expect(items.single.id, 'i1');
      expect(items.single.category, 'Tiffins');
      expect(items.single.pricePaise, 6000);
      expect(items.single.isAvailable, isFalse);
      expect(items.single.isVeg, isTrue);
      expect(items.single.variants.single.pricePaise, 8000);
    });

    test('daily_sales parses date/orderCount/byState/byMethod', () {
      final sales = DailySales.fromJson(const {
        'date': '2026-12-29',
        'orderCount': 12,
        'grossPaise': 150000,
        'byState': [
          {'state': 'delivered', 'orders': 10, 'grossPaise': 130000},
          {'state': 'cancelled', 'orders': 1, 'grossPaise': 10000},
          {'state': 'placed', 'orders': 2, 'grossPaise': 20000},
        ],
        'collectedPaise': 120000,
        'byMethod': [
          {'method': 'cash', 'payments': 7, 'collectedPaise': 80000},
          {'method': 'upi', 'payments': 3, 'collectedPaise': 40000},
        ],
      });
      expect(sales.date, '2026-12-29');
      expect(sales.orderCount, 12);
      expect(sales.grossPaise, 150000);
      expect(sales.ordersInState('delivered'), 10);
      expect(sales.collectedByMethod('upi'), 40000);
      expect(sales.collectedByMethod('online'), 0);
    });
  });
}
