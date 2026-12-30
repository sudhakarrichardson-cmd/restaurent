import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/api/models.dart';
import 'package:restaurent/printer/escpos.dart';
import 'package:restaurent/printer/printer_transport.dart';
import 'package:restaurent/printer/receipts.dart';

bool containsSublist(List<int> haystack, List<int> needle) {
  for (var i = 0; i + needle.length <= haystack.length; i++) {
    var match = true;
    for (var j = 0; j < needle.length; j++) {
      if (haystack[i + j] != needle[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

void main() {
  group('EscPosBuilder', () {
    test('init + cut sequences are exact', () {
      final bytes = EscPosBuilder().init().feed().cut().build();
      expect(bytes.sublist(0, 2), [0x1B, 0x40]); // ESC @
      expect(bytes.sublist(bytes.length - 4), [0x1D, 0x56, 66, 0]); // GS V
    });

    test('twoCol pads to 48 and never truncates the value', () {
      final line = twoCol('Subtotal', 'Rs.100.00');
      expect(line.length, 48);
      expect(line.endsWith('Rs.100.00'), isTrue);
      final long = twoCol('A' * 60, 'Rs.1.00');
      expect(long.length, 48);
      expect(long.endsWith('Rs.1.00'), isTrue);
    });

    test('wrapText wraps at width', () {
      expect(wrapText('one two three', 7), ['one two', 'three']);
    });
  });

  group('KOT (price-free)', () {
    final kot = KotDocument(
      tenantName: 'Test Hotel',
      orderNumber: 'A-101',
      orderType: 'takeaway',
      items: const [
        KotItem(name: 'Masala Dosa', qty: 2, addons: ['Extra chutney'],
            note: 'Less spicy'),
        KotItem(name: 'Filter Coffee', qty: 1, variantName: 'Large'),
      ],
    );

    test('bytes start ESC@, contain KOT + items, end with cut', () {
      final bytes = kot.toBytes();
      expect(bytes.sublist(0, 2), [0x1B, 0x40]);
      expect(containsSublist(bytes, utf8.encode('KOT')), isTrue);
      expect(containsSublist(bytes, utf8.encode('2 x Masala Dosa')), isTrue);
      expect(bytes.sublist(bytes.length - 4), [0x1D, 0x56, 66, 0]);
    });

    test('no price markers anywhere in KOT text or bytes', () {
      final text = kot.toText();
      for (final marker in ['Rs.', '₹', 'Total', 'GST', 'Collect']) {
        expect(text.contains(marker), isFalse, reason: 'KOT leaked $marker');
        expect(containsSublist(kot.toBytes(), utf8.encode(marker)), isFalse);
      }
    });
  });

  group('Bill (GST breakup)', () {
    final bill = BillDocument(
      tenantName: 'Test Hotel',
      gstin: '37ABCDE1234F1Z5',
      orderNumber: 'A-101',
      invoiceNumber: 'INV-1',
      items: const [
        BillLineItem(name: 'Masala Dosa', qty: 2, unitPricePaise: 12000,
            gstRateBp: 500),
      ],
      subtotalPaise: 24000,
      taxablePaise: 24000,
      cgstPaise: 600,
      sgstPaise: 600,
      grandTotalPaise: 25200,
      collectAmountPaise: 25200,
      paymentState: 'unpaid',
    );

    test('text has GST lines, grand total, footer', () {
      final text = bill.toText();
      expect(text, contains('CGST'));
      expect(text, contains('SGST'));
      expect(text, contains('Rs.6.00'));
      expect(text, contains('GRAND TOTAL'));
      expect(text, contains('Rs.252.00'));
      expect(text, contains('Powered by PlotFarms.com'));
      expect(text, contains('GSTIN: 37ABCDE1234F1Z5'));
    });

    test('bytes contain footer and cut', () {
      final bytes = bill.toBytes();
      expect(
          containsSublist(bytes, utf8.encode('Powered by PlotFarms.com')),
          isTrue);
      expect(bytes.sublist(bytes.length - 4), [0x1D, 0x56, 66, 0]);
    });

    test('queue bill without quote snapshot omits GST, never invents it',
        () {
      final order = QueueOrder.fromJson(const {
        'orderId': 'o1',
        'orderNumber': 102,
        'state': 'accepted',
        'paymentState': 'unpaid',
        'orderType': 'delivery',
        'channel': 'web',
        'totalPaise': 30000,
        'collectAmountPaise': 30000,
        'items': <Object>[],
      });
      final text =
          BillDocument.fromQueueOrder(order, tenantName: 'T').toText();
      expect(text, contains('Rs.300.00'));
      expect(text.contains('CGST'), isFalse);
    });

    test('queue bill uses items + quote snapshot GST breakup', () {
      // items[] is camelCase; quote is the stored snake_case snapshot.
      final order = QueueOrder.fromJson(const {
        'orderId': 'o1',
        'orderNumber': 103,
        'state': 'accepted',
        'paymentState': 'unpaid',
        'orderType': 'takeaway',
        'channel': 'web',
        'totalPaise': 25200,
        'collectAmountPaise': 25200,
        'createdAt': '2026-12-29T00:00:00.000Z',
        'items': [
          {
            'id': 'oi1',
            'itemId': 'i1',
            'name': 'Masala Dosa',
            'variantName': null,
            'addons': <Object>[],
            'qty': 2,
            'unitPricePaise': 12600,
            'lineTotalPaise': 25200,
            'gstRateBp': 500,
            'note': null,
          }
        ],
        'quote': {
          'subtotal_before_discount_paise': 25200,
          'discount': {'amount_paise': 0},
          'taxable_total_paise': 24000,
          'cgst_total_paise': 600,
          'sgst_total_paise': 600,
          'igst_total_paise': 0,
          'grand_total_paise': 25200,
        },
      });
      final text =
          BillDocument.fromQueueOrder(order, tenantName: 'T').toText();
      expect(text, contains('2 x Masala Dosa'));
      expect(text, contains('CGST'));
      expect(text, contains('Rs.6.00'));
      expect(text, contains('GRAND TOTAL'));
      expect(text, contains('Rs.252.00'));
    });
  });

  group('FakePrinterTransport', () {
    test('records jobs', () async {
      final fake = FakePrinterTransport();
      await fake.printBytes([1, 2, 3], address: '00:11:22:33:44:55');
      expect(fake.printedJobs, [
        [1, 2, 3]
      ]);
      expect(fake.lastAddress, '00:11:22:33:44:55');
    });
  });
}
