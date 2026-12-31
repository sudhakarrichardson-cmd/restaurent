import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/offline/money.dart';

// The same file the server's own test reads (packages/contracts/money.test.mjs).
void main() {
  test('prices offline orders like the server does', () {
    final cases = (jsonDecode(File(
            '../../packages/contracts/money-vectors.json').readAsStringSync())
        as List).cast<Map<String, dynamic>>();
    expect(cases.length, greaterThanOrEqualTo(50));
    for (final c in cases) {
      final i = c['input'] as Map<String, dynamic>;
      final d = (i['delivery'] as Map?)?['config'] as Map?;
      Object? got;
      try {
        got = quoteCart(
          lines: (i['lines'] as List).cast<Map<String, dynamic>>(),
          orderType: i['order_type'] as String,
          gst: i['gst'] as Map<String, dynamic>,
          deliveryChargePaise:
              ((d?['bands'] as List?)?.first as Map?)?['charge_paise'] as int? ?? 0,
          freeAbovePaise: d?['free_above_paise'] as int?,
          minimumOrderPaise: i['minimum_order_paise'] as int,
        );
      } on MoneyException catch (e) {
        got = {'error': e.code};
      }
      expect(got, c['expected']);
    }
  });
}
