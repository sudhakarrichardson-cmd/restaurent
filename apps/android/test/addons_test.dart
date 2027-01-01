import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/api/models.dart';
import 'package:restaurent/offline/offline_desk.dart';
import 'package:restaurent/printer/escpos.dart';
import 'package:restaurent/printer/receipts.dart';
import 'package:restaurent/widgets/dishes.dart';

TenantConfig _config({bool on = true, Object? id = 'demo@okbank'}) =>
    TenantConfig.fromJson({
      'public': {
        'display_name': 'Demo & Sons',
        'modules': {'upi_qr': on},
        'upi': {'id': id},
      },
    });

void main() {
  test('UPI: the exact amount, and nothing when it is off or has no id', () {
    expect(upiLink(_config(), 23605, 'Order 7'),
        'upi://pay?pa=demo@okbank&pn=Demo%20%26%20Sons&am=236.05&cu=INR&tn=Order%207');
    expect(upiLink(_config(on: false), 100, 'x'), isNull);
    expect(upiLink(_config(id: null), 100, 'x'), isNull);
    expect(upiLink(_config(), 0, 'x'), isNull);
    expect(upiLink(null, 100, 'x'), isNull);
  });

  test('the printer draws the QR code itself', () {
    final bytes = EscPosBuilder().qrCode('a' * 300).build();
    final text = latin1.decode(bytes);
    // Store: length 300 + 3, low byte first.
    expect(text, contains('\x1D(k\x2F\x01\x31\x50\x30aaa'));
    expect(text, contains('\x1D(k\x03\x00\x31\x51\x30'));
  });

  test('bill of a table: table, each discount, QR for what is left', () {
    final bill = BillDocument.fromQueueOrder(
        QueueOrder.fromJson(const {
          'orderId': 'o', 'orderNumber': 7, 'state': 'accepted',
          'tableName': '4', 'orderType': 'dine_in', 'totalPaise': 9000,
          'collectAmountPaise': 4500, 'items': <Object>[],
          'quote': {
            'discount': {
              'amount_paise': 1000,
              'parts': [
                {'kind': 'staff', 'amount_paise': 600, 'label': 'Late'},
                {'kind': 'coupon', 'amount_paise': 300, 'label': 'HI10'},
                {'kind': 'points', 'amount_paise': 100, 'label': '2 points'},
              ],
            },
          },
        }),
        tenantName: 'Demo', config: _config());
    final text = bill.toText();
    expect(text, contains('Table: 4'));
    for (final l in ['Discount (Late)', 'Coupon HI10', 'Points (2 points)']) {
      expect(text, contains(l));
    }
    expect(latin1.decode(bill.toBytes()), contains('am=45.00'));
  });

  test('kitchen: table, round, minutes by the clock of the server', () {
    final b = KitchenBoard.fromJson(const {
      'now': '2027-01-01T10:30:00Z',
      'orders': [
        {'orderId': 't', 'orderNumber': 7, 'state': 'accepted',
          'orderType': 'dine_in', 'tableName': '4', 'round': 2,
          'kitchenAt': '2027-01-01T10:08:30Z', 'items': <Object>[]},
      ],
      'cancelled': [
        {'id': 'v', 'orderNumber': 7, 'tableName': '4', 'name': 'Dosa',
          'variantName': 'Big', 'qty': 1},
      ],
    });
    expect(b.minutesOf(b.orders.single), 21);
    expect(KotDocument.fromKotOrder(b.orders.single).toText(),
        contains('Table 4, round 2'));
    final off = latin1.decode(cancelledKotBytes(b.cancelled));
    expect(off, contains('CANCELLED'));
    expect(off, contains('1 x Dosa (Big)'));
  });

  test('basket: same dish twice, and what still has to be chosen', () {
    final item = MenuItem.fromJson(const {
      'id': 'm', 'name': 'Thali', 'pricePaise': 20000, 'listPricePaise': 25000,
      'choices': [{'id': 'c', 'name': 'Curry', 'min': 1, 'max': 1}],
      'addons': [
        {'id': 'a', 'name': 'Dal', 'pricePaise': 0, 'choiceId': 'c'},
        {'id': 'b', 'name': 'Palak', 'pricePaise': 0, 'choiceId': 'c'},
      ],
    });
    final basket = Basket();
    final first = basket.of(item).single..qty = 2;
    expect(basket.missing([item]), 'Thali: choose 1 (Curry)');
    first.addonIds.add('a');
    basket.of(item).add(DishLine()..qty = 1..addonIds.add('b'));
    expect(basket.missing([item]), isNull);
    expect(basket.dishes, 3);
    expect(basket.payload([item]), [
      {'itemId': 'm', 'qty': 2, 'addonIds': ['a']},
      {'itemId': 'm', 'qty': 1, 'addonIds': ['b']},
    ]);
    expect(item.atListPrice().pricePaise, 25000);
  });

  test('a saved happy hour ends, also after midnight', () {
    final saved = DateTime(2027, 1, 1, 17);
    expect(happyHourOver('18:00', saved, DateTime(2027, 1, 1, 17, 59)), isFalse);
    expect(happyHourOver('18:00', saved, DateTime(2027, 1, 1, 18)), isTrue);
    expect(happyHourOver('01:00', saved, DateTime(2027, 1, 1, 23)), isFalse);
    expect(happyHourOver('01:00', saved, DateTime(2027, 1, 2, 2)), isTrue);
    expect(happyHourOver('18:00', null, saved), isTrue);
  });
}
