// What can lower a bill: a discount by staff, a coupon and points. Used in
// Take Order and on the bill of a table. The server works out every amount.
import 'package:flutter/material.dart';

import '../api/models.dart';
import '../printer/receipts.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import 'common.dart';
import 'ops.dart';

class Extras {
  Json? discount;
  String? coupon;
  bool usePoints = false;

  Json toJson() => {
        if (discount != null) 'discount': discount,
        if (coupon != null) 'couponCode': coupon,
        if (usePoints) 'usePoints': true,
      };
  bool get isEmpty => toJson().isEmpty;
  void clear() {
    discount = coupon = null;
    usePoints = false;
  }

  static const _modules = ['discounts', 'coupons', 'loyalty'];
  static bool any(AppSession s) =>
      _modules.any((m) => s.tenantConfig?.moduleOn(m) ?? false);
}

/// [answer] is the server's last answer: {quote, loyalty, approvalNeeded}.
class ExtrasBox extends StatelessWidget {
  const ExtrasBox(
      {super.key,
      required this.session,
      required this.extras,
      required this.answer,
      required this.onChanged});
  final AppSession session;
  final Extras extras;
  final Json answer;
  final VoidCallback onChanged;

  bool _on(String m) => session.tenantConfig?.moduleOn(m) ?? false;

  Future<void> _discount(BuildContext context) async {
    final given = await askForm<Json>(context,
        title: 'Discount',
        confirm: 'Use',
        note: 'Fill in a percentage or an amount, not both.',
        fields: const [
          Ask.whole('percent', 'Percent off', optional: true),
          Ask.money('amount', 'Or rupees off', optional: true),
          Ask.text('reason', 'Reason', hint: 'Food was late'),
        ],
        save: (v) async {
      final percent = v['percent'] as int?, amount = v['amount'] as int?;
      if ((percent == null) == (amount == null)) {
        throw 'Fill in a percentage or an amount, not both.';
      }
      if (percent != null && (percent < 1 || percent > 100)) {
        throw 'The percentage must be 1 to 100.';
      }
      if (amount == 0) throw 'The amount must be above 0.';
      return {
        if (percent != null) 'percentBp': percent * 100,
        if (amount != null) 'amountPaise': amount,
        'reason': v['reason'],
      };
    });
    if (given == null) return;
    extras.discount = given;
    onChanged();
  }

  Future<void> _code(BuildContext context) async {
    final code = await askText(context,
        title: 'Approval code',
        label: '6 digits from the manager or owner',
        confirm: 'Use',
        keyboard: TextInputType.number);
    if (code == null || extras.discount == null) return;
    extras.discount = {...extras.discount!, 'approvalCode': code};
    onChanged();
  }

  Future<void> _coupon(BuildContext context) async {
    final code = await askText(context,
        title: 'Coupon', label: 'Coupon code', confirm: 'Use');
    if (code == null) return;
    extras.coupon = code.toUpperCase();
    onChanged();
  }

  @override
  Widget build(BuildContext context) {
    final loyalty = answer.object('loyalty');
    final usable = loyalty.whole('usablePoints');
    final code = extras.discount?['approvalCode'] != null;
    Widget remove(String tip, VoidCallback work) => IconButton(
        tooltip: tip,
        onPressed: () {
          work();
          onChanged();
        },
        icon: const Icon(Icons.close));
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      if (_on('discounts'))
        ListTile(
          contentPadding: EdgeInsets.zero,
          leading: const Icon(Icons.percent),
          title: Text(extras.discount == null
              ? 'Give a discount'
              : 'Discount: ${extras.discount!['reason']}'),
          onTap: () => _discount(context),
          trailing: extras.discount == null
              ? const Icon(Icons.add)
              : remove('Remove the discount', () => extras.discount = null),
        ),
      if (answer.flag('approvalNeeded') && extras.discount != null)
        ListTile(
          contentPadding: EdgeInsets.zero,
          leading: const Icon(Icons.lock, color: RuchiTokens.warning),
          title: Text(code
              ? 'Approval code filled in'
              : 'This discount needs a code from the manager or owner'),
          subtitle: code
              ? null
              : const Text('They make it under Manage, "Approve a discount"'),
          trailing: TextButton(
              onPressed: () => _code(context),
              child: Text(code ? 'Change' : 'Enter code')),
        ),
      if (_on('coupons'))
        ListTile(
          contentPadding: EdgeInsets.zero,
          leading: const Icon(Icons.local_offer),
          title: Text(extras.coupon == null
              ? 'Use a coupon'
              : 'Coupon ${extras.coupon}'),
          onTap: () => _coupon(context),
          trailing: extras.coupon == null
              ? const Icon(Icons.add)
              : remove('Remove the coupon', () => extras.coupon = null),
        ),
      if (_on('loyalty') && loyalty.isNotEmpty)
        CheckboxListTile(
          contentPadding: EdgeInsets.zero,
          value: extras.usePoints && usable > 0,
          title: Text(usable > 0
              ? 'Use $usable points, ${formatPaise(loyalty.whole('usableAmountPaise'))} off'
              : '${loyalty.whole('balance')} points'),
          subtitle: usable > 0
              ? Text('${loyalty.whole('balance')} points saved')
              : Text('Points work from ${loyalty.whole('minPoints')}'),
          onChanged: usable == 0
              ? null
              : (v) {
                  extras.usePoints = v ?? false;
                  onChanged();
                },
        ),
    ]);
  }
}

/// The lines of a bill, from the server's quote.
class QuoteLines extends StatelessWidget {
  const QuoteLines(this.quote, {super.key});
  final Json quote;
  @override
  Widget build(BuildContext context) {
    final discount = quote.object('discount');
    final parts = discount.list('parts');
    final tax = quote.whole('cgst_total_paise') +
        quote.whole('sgst_total_paise') +
        quote.whole('igst_total_paise');
    final total = quote.whole('grand_total_paise');
    // Menu prices normally have the GST in them.
    final included = total ==
        quote.whole('subtotal_before_discount_paise') -
            discount.whole('amount_paise') +
            quote.object('delivery').whole('total_paise');
    return Column(children: [
      Pair('Dishes', formatPaise(quote.whole('subtotal_before_discount_paise'))),
      for (final p in parts)
        Pair(discountLabel(p), '-${formatPaise(p.whole('amount_paise'))}'),
      if (quote.object('delivery').whole('total_paise') > 0)
        Pair('Delivery', formatPaise(quote.object('delivery').whole('total_paise'))),
      if (tax > 0 && !included) Pair('GST', formatPaise(tax)),
      Pair('Total', formatPaise(total), bold: true),
      if (tax > 0 && included) Pair('GST in this total', formatPaise(tax)),
    ]);
  }
}
