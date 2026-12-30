// Receipt documents -> ESC/POS bytes + identical plain-text preview.
// KOT is price-free BY CONSTRUCTION: KotDocument has no price fields, so a
// KOT can never leak prices even if callers pass a full order elsewhere.
import '../api/models.dart';
import 'escpos.dart';

class KotDocument {
  const KotDocument({
    required this.orderNumber,
    required this.orderType,
    required this.items,
    this.tenantName = '',
    this.placedAtLabel = '',
  });
  final String orderNumber, orderType, tenantName, placedAtLabel;
  final List<KotItem> items;

  factory KotDocument.fromKotOrder(KotOrder o, {String tenantName = ''}) =>
      KotDocument(
        orderNumber: '${o.orderNumber}',
        orderType: o.orderType,
        items: o.items,
        tenantName: tenantName,
        placedAtLabel: o.scheduledFor ?? o.createdAt ?? '',
      );

  List<ReceiptLine> receiptLines() {
    final lines = <ReceiptLine>[
      if (tenantName.isNotEmpty)
        ReceiptLine(tenantName, align: ReceiptAlign.center, bold: true),
      const ReceiptLine('KOT', align: ReceiptAlign.center, bold: true, big: true),
      ReceiptLine('Order: $orderNumber', bold: true, big: true),
      ReceiptLine('Type: ${prettyState(orderType)}'),
      if (placedAtLabel.isNotEmpty) ReceiptLine('Time: $placedAtLabel'),
    ];
    lines.add(const ReceiptLine(
        '------------------------------------------------'));
    for (final item in items) {
      final variant =
          item.variantName == null ? '' : ' (${item.variantName})';
      lines.add(ReceiptLine('${item.qty} x ${item.name}$variant',
          bold: true, big: true));
      for (final addon in item.addons) {
        lines.add(ReceiptLine('    + $addon'));
      }
      if (item.note != null && item.note!.isNotEmpty) {
        for (final w in wrapText('    Note: ${item.note}')) {
          lines.add(ReceiptLine(w));
        }
      }
    }
    lines.add(const ReceiptLine(
        '------------------------------------------------'));
    return lines;
  }

  List<int> toBytes() => EscPosBuilder()
      .init()
      .lines(receiptLines())
      .feed()
      .cut()
      .build();

  String toText() => receiptLines().map((l) => l.text).join('\n');
}

class BillLineItem {
  const BillLineItem({required this.name, required this.qty,
      required this.unitPricePaise, this.gstRateBp = 0});
  final String name;
  final int qty, unitPricePaise, gstRateBp;
  int get amountPaise => qty * unitPricePaise;
}

/// Customer bill with GST breakup. All money integer paise; tax split is
/// supplied by the caller/server — this builder never invents tax amounts.
class BillDocument {
  const BillDocument({
    required this.tenantName,
    required this.orderNumber,
    required this.items,
    required this.grandTotalPaise,
    this.invoiceNumber,
    this.gstin,
    this.subtotalPaise,
    this.discountPaise = 0,
    this.taxablePaise,
    this.cgstPaise,
    this.sgstPaise,
    this.igstPaise,
    this.deliveryChargePaise = 0,
    this.collectAmountPaise,
    this.paymentState = '',
    this.dateLabel = '',
  });
  final String tenantName, orderNumber, paymentState, dateLabel;
  final String? invoiceNumber, gstin;
  final List<BillLineItem> items;
  final int grandTotalPaise, discountPaise, deliveryChargePaise;
  final int? subtotalPaise, taxablePaise, cgstPaise, sgstPaise, igstPaise;
  final int? collectAmountPaise;

  /// Build from a cashier queue row. order_queue rows carry typed
  /// items[] plus the stored quote snapshot (quote.* snake_case
  /// money.mjs blob: subtotal_before_discount_paise, discount.amount_paise,
  /// taxable_total_paise, cgst_total_paise, sgst_total_paise,
  /// igst_total_paise, delivery.total_paise). GST lines come from that
  /// snapshot only; when it is absent they are omitted, never fabricated.
  factory BillDocument.fromQueueOrder(QueueOrder o,
      {required String tenantName, String? gstin}) {
    final items = o.items
        .map((i) => BillLineItem(
              name: i.variantName == null
                  ? i.name
                  : '${i.name} (${i.variantName})',
              qty: i.qty,
              unitPricePaise: i.unitPricePaise,
              gstRateBp: i.gstRateBp,
            ))
        .toList();
    final quote = o.quote ?? const <String, dynamic>{};
    int? opt(String key) =>
        quote[key] is num ? (quote[key] as num).round() : null;
    final discount = quote['discount'];
    final delivery = quote['delivery'];
    return BillDocument(
      tenantName: tenantName,
      orderNumber: '${o.orderNumber}',
      gstin: gstin,
      items: items,
      subtotalPaise: opt('subtotal_before_discount_paise'),
      discountPaise: discount is Map && discount['amount_paise'] is num
          ? (discount['amount_paise'] as num).round()
          : 0,
      taxablePaise: opt('taxable_total_paise'),
      cgstPaise: opt('cgst_total_paise'),
      sgstPaise: opt('sgst_total_paise'),
      igstPaise: opt('igst_total_paise'),
      deliveryChargePaise:
          delivery is Map && delivery['total_paise'] is num
              ? (delivery['total_paise'] as num).round()
              : 0,
      grandTotalPaise: o.totalPaise,
      collectAmountPaise: o.collectAmountPaise,
      paymentState: o.paymentState,
      dateLabel: o.createdAt ?? '',
    );
  }

  List<ReceiptLine> receiptLines() {
    final lines = <ReceiptLine>[
      ReceiptLine(tenantName, align: ReceiptAlign.center, bold: true, big: true),
      if (gstin != null && gstin!.isNotEmpty)
        ReceiptLine('GSTIN: $gstin', align: ReceiptAlign.center),
      const ReceiptLine('TAX INVOICE / BILL', align: ReceiptAlign.center),
      ReceiptLine('Order: $orderNumber'),
      if (invoiceNumber != null && invoiceNumber!.isNotEmpty)
        ReceiptLine('Invoice: $invoiceNumber'),
      if (dateLabel.isNotEmpty) ReceiptLine('Date: $dateLabel'),
      const ReceiptLine('------------------------------------------------'),
    ];
    if (items.isEmpty) {
      lines.add(const ReceiptLine('(Item details on order record)'));
    }
    for (final item in items) {
      lines.add(ReceiptLine(twoCol(
          '${item.qty} x ${item.name}', formatPaise(item.amountPaise))));
      lines.add(ReceiptLine(
          '    @ ${formatPaise(item.unitPricePaise)}'
          '${item.gstRateBp > 0 ? '  GST ${(item.gstRateBp / 100).toStringAsFixed(item.gstRateBp % 100 == 0 ? 0 : 2)}%' : ''}'));
    }
    lines.add(const ReceiptLine(
        '------------------------------------------------'));
    if (subtotalPaise != null) {
      lines.add(ReceiptLine(twoCol('Subtotal', formatPaise(subtotalPaise!))));
    }
    if (discountPaise > 0) {
      lines.add(ReceiptLine(twoCol('Discount', '-${formatPaise(discountPaise)}')));
    }
    if (taxablePaise != null) {
      lines.add(ReceiptLine(twoCol('Taxable value', formatPaise(taxablePaise!))));
    }
    if (cgstPaise != null && cgstPaise! > 0) {
      lines.add(ReceiptLine(twoCol('CGST', formatPaise(cgstPaise!))));
    }
    if (sgstPaise != null && sgstPaise! > 0) {
      lines.add(ReceiptLine(twoCol('SGST', formatPaise(sgstPaise!))));
    }
    if (igstPaise != null && igstPaise! > 0) {
      lines.add(ReceiptLine(twoCol('IGST', formatPaise(igstPaise!))));
    }
    if (deliveryChargePaise > 0) {
      lines.add(ReceiptLine(
          twoCol('Delivery charge', formatPaise(deliveryChargePaise))));
    }
    lines.add(ReceiptLine(twoCol('GRAND TOTAL', formatPaise(grandTotalPaise)),
        bold: true, big: true));
    if (collectAmountPaise != null && collectAmountPaise! > 0) {
      lines.add(ReceiptLine(
          twoCol('Collect amount', formatPaise(collectAmountPaise!)),
          bold: true));
    }
    if (paymentState.isNotEmpty) {
      lines.add(ReceiptLine('Payment: ${prettyState(paymentState)}'));
    }
    lines.addAll(const [
      ReceiptLine('------------------------------------------------'),
      ReceiptLine('Thank you!', align: ReceiptAlign.center),
      ReceiptLine('Powered by PlotFarms.com',
          align: ReceiptAlign.center, bold: true),
    ]);
    return lines;
  }

  List<int> toBytes() => EscPosBuilder()
      .init()
      .lines(receiptLines())
      .feed()
      .cut()
      .build();

  String toText() => receiptLines().map((l) => l.text).join('\n');
}
