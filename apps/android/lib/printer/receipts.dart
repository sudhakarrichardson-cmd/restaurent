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
    this.note,
  });
  final String? note;
  final String orderNumber, orderType, tenantName, placedAtLabel;
  final List<KotItem> items;

  factory KotDocument.fromKotOrder(KotOrder o, {String tenantName = ''}) =>
      KotDocument(
        orderNumber: o.offlineNumber == null
            ? '${o.orderNumber}'
            : '${o.orderNumber} (${o.offlineNumber})',
        orderType: o.orderType,
        items: o.items,
        tenantName: tenantName,
        placedAtLabel: o.scheduledFor != null
            ? 'Scheduled ${formatWhen(o.scheduledFor)}'
            : formatWhen(o.createdAt),
        note: o.note,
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
      for (final w in wrapText('${item.qty} x ${item.name}$variant', 24)) {
        lines.add(ReceiptLine(w, bold: true, big: true));
      }
      for (final addon in item.addons) {
        lines.add(ReceiptLine('    + $addon'));
      }
      if (item.note != null && item.note!.isNotEmpty) {
        for (final w in wrapText('    Note: ${item.note}')) {
          lines.add(ReceiptLine(w));
        }
      }
    }
    if (note != null && note!.isNotEmpty) {
      lines.add(const ReceiptLine(
          '------------------------------------------------'));
      for (final w in wrapText('NOTE: $note', 24)) {
        lines.add(ReceiptLine(w, bold: true, big: true));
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
      required this.unitPricePaise, this.gstRateBp = 0, this.hsnSac});
  final String name;
  final String? hsnSac;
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
    this.invoiceType,
    this.sellerName,
    this.sellerAddress,
    this.customerName,
    this.deliveryAddress,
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
    this.notice,
  });
  final String tenantName, orderNumber, paymentState, dateLabel;
  final String? notice;
  final String? invoiceNumber, invoiceType, gstin, sellerName, sellerAddress;
  final String? customerName, deliveryAddress;

  /// Only a numbered invoice may carry the GST titles.
  String get title => invoiceNumber == null
      ? 'BILL'
      : (invoiceType == 'bill_of_supply' ? 'BILL OF SUPPLY' : 'TAX INVOICE');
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
      {required String tenantName, String? number, String? notice}) {
    final quote = o.quote ?? const <String, dynamic>{};
    int? opt(String key) =>
        quote[key] is num ? (quote[key] as num).round() : null;
    // No tax charged (GST off, composition): show no GST rate either.
    final taxed = (opt('cgst_total_paise') ?? 0) +
            (opt('sgst_total_paise') ?? 0) +
            (opt('igst_total_paise') ?? 0) >
        0;
    final items = o.items
        .map((i) => BillLineItem(
              name: i.variantName == null
                  ? i.name
                  : '${i.name} (${i.variantName})',
              qty: i.qty,
              unitPricePaise: i.unitPricePaise,
              gstRateBp: taxed ? i.gstRateBp : 0,
              hsnSac: i.hsnSac,
            ))
        .toList();
    final discount = quote['discount'];
    final delivery = quote['delivery'];
    return BillDocument(
      tenantName: tenantName,
      orderNumber: number ?? '${o.orderNumber}',
      notice: notice,
      gstin: o.invoice?.gstin,
      invoiceNumber: o.invoice?.number,
      invoiceType: o.invoice?.type,
      sellerName: o.invoice?.sellerName,
      sellerAddress: o.invoice?.sellerAddress,
      customerName: o.customerName,
      deliveryAddress: o.orderType == 'delivery' ? o.deliveryAddress : null,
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
      dateLabel: formatWhen(o.invoice?.issuedAt ?? o.createdAt, year: true),
    );
  }

  List<ReceiptLine> receiptLines() {
    final lines = <ReceiptLine>[
      ReceiptLine(tenantName, align: ReceiptAlign.center, bold: true, big: true),
      if (sellerName != null && sellerName != tenantName)
        ReceiptLine(sellerName!, align: ReceiptAlign.center),
      if (sellerAddress != null)
        for (final w in wrapText(sellerAddress!))
          ReceiptLine(w, align: ReceiptAlign.center),
      if (gstin != null && gstin!.isNotEmpty)
        ReceiptLine('GSTIN: $gstin', align: ReceiptAlign.center),
      ReceiptLine(title, align: ReceiptAlign.center, bold: true),
      if (invoiceType == 'bill_of_supply')
        for (final w in wrapText('Composition taxable person, '
            'not eligible to collect tax on supplies'))
          ReceiptLine(w, align: ReceiptAlign.center),
      ReceiptLine('Order: $orderNumber'),
      if (invoiceNumber != null && invoiceNumber!.isNotEmpty)
        ReceiptLine('Invoice: $invoiceNumber'),
      if (dateLabel.isNotEmpty) ReceiptLine('Date: $dateLabel'),
      if (customerName != null) ReceiptLine('Customer: $customerName'),
      if (deliveryAddress != null)
        for (final w in wrapText('Deliver to: $deliveryAddress'))
          ReceiptLine(w),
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
          '${item.hsnSac != null ? '  SAC ${item.hsnSac}' : ''}'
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
    // Double width leaves 24 characters on 80mm paper.
    lines.add(ReceiptLine(twoCol('TOTAL', formatPaise(grandTotalPaise), 24),
        bold: true, big: true));
    if (collectAmountPaise != null && collectAmountPaise! > 0) {
      lines.add(ReceiptLine(
          twoCol('Collect amount', formatPaise(collectAmountPaise!)),
          bold: true));
    }
    if (paymentState.isNotEmpty) {
      lines.add(ReceiptLine('Payment: ${prettyState(paymentState)}'));
    }
    if (notice != null) {
      for (final w in wrapText(notice!)) {
        lines.add(ReceiptLine(w));
      }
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

/// Printed proof of a refund on a numbered invoice, from the figures the
/// server froze with it.
class CreditNoteDocument {
  const CreditNoteDocument(this.refund, this.tenantName);
  final Json refund;
  final String tenantName;

  List<ReceiptLine> receiptLines() {
    final note = (refund['creditNote'] as Map).cast<String, dynamic>();
    final seller = note['seller'] as Map? ?? const {};
    final figures = note['snapshot'] as Map? ?? const {};
    int money(String key) => (figures[key] as num?)?.round() ?? 0;
    const rule = ReceiptLine('------------------------------------------------');
    return [
      ReceiptLine(tenantName, align: ReceiptAlign.center, bold: true, big: true),
      if (seller['legalName'] != null)
        ReceiptLine('${seller['legalName']}', align: ReceiptAlign.center),
      if (seller['address'] != null)
        for (final w in wrapText('${seller['address']}'))
          ReceiptLine(w, align: ReceiptAlign.center),
      if (seller['gstin'] != null)
        ReceiptLine('GSTIN: ${seller['gstin']}', align: ReceiptAlign.center),
      const ReceiptLine('CREDIT NOTE', align: ReceiptAlign.center, bold: true),
      ReceiptLine('Number: ${note['number']}'),
      ReceiptLine('Date: ${formatWhen(note['issuedAt'] as String?, year: true)}'),
      ReceiptLine('Order: ${refund['orderNumber']}'),
      if (note['against'] != null)
        ReceiptLine('For invoice: ${note['against']}'),
      if (note['invoiceIssuedAt'] != null)
        ReceiptLine('Invoice date: '
            '${formatWhen(note['invoiceIssuedAt'] as String?, year: true)}'),
      for (final w in wrapText('Reason: ${refund['reason']}')) ReceiptLine(w),
      rule,
      for (final l in (figures['lines'] as List? ?? const []).whereType<Map>())
        ReceiptLine(twoCol('${l['qty']} x ${l['name']}',
            formatPaise((l['gross_paise'] as num).round()))),
      if (figures['delivery'] is Map)
        ReceiptLine(twoCol('Delivery charge',
            formatPaise(((figures['delivery'] as Map)['gross_paise'] as num).round()))),
      rule,
      ReceiptLine(twoCol('Taxable value', formatPaise(money('taxable_total_paise')))),
      for (final (label, key) in const [
        ('CGST', 'cgst_total_paise'), ('SGST', 'sgst_total_paise'),
        ('IGST', 'igst_total_paise'),
      ])
        if (money(key) > 0) ReceiptLine(twoCol(label, formatPaise(money(key)))),
      ReceiptLine(twoCol('TOTAL', formatPaise(money('refund_total_paise')), 24),
          bold: true, big: true),
      if (money('refund_total_paise') != refund['amountPaise'])
        ReceiptLine(twoCol('Money given back',
            formatPaise((refund['amountPaise'] as num).round()))),
      rule,
    ];
  }

  List<int> toBytes() =>
      EscPosBuilder().init().lines(receiptLines()).feed().cut().build();
  String toText() => receiptLines().map((l) => l.text).join('\n');
}
