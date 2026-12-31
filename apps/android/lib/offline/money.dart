// The price of an order while there is no internet: the same steps, in the
// same order, as quoteCart() in packages/contracts/money.mjs, without
// discounts and distances. packages/contracts/money-vectors.json holds
// examples that both sides are tested against. The server prices the order
// again when it arrives; a difference goes to the owner, never away.
import '../api/models.dart';

class MoneyException implements Exception {
  const MoneyException(this.code, this.message);
  final String code, message;
  @override
  String toString() => message;
}

int _halfUp(int n, int d) => (2 * n + d) ~/ (2 * d);

Json _taxed(int gross, int taxable, String supply) {
  final tax = gross - taxable, cgst = (tax + 1) ~/ 2;
  final inter = supply == 'inter_state';
  return {
    'taxable_paise': taxable,
    'tax_paise': tax,
    'cgst_paise': inter ? 0 : cgst,
    'sgst_paise': inter ? 0 : tax - cgst,
    'igst_paise': inter ? tax : 0,
    'total': gross,
  };
}

/// [lines]: {item_id?, name, hsn_sac?, qty, unit_price_paise, gst_rate_bp}.
Json quoteCart({
  required List<Json> lines,
  required String orderType,
  Json gst = const {},
  int deliveryChargePaise = 0,
  int? freeAbovePaise,
  int minimumOrderPaise = 0,
}) {
  if (lines.isEmpty) {
    throw const MoneyException('VALIDATION_ERROR', 'Add at least one item.');
  }
  final enabled = gst['enabled'] != false;
  final inclusive = gst['prices_include_tax'] != false;
  final supply = gst['supply_type'] as String? ?? 'intra_state';
  final deliveryBp = (gst['delivery_rate_bp'] as num?)?.toInt() ?? 500;

  Json tax(int amount, int bp) {
    if (!enabled) return _taxed(amount, amount, supply);
    return inclusive
        ? _taxed(amount, _halfUp(amount * 10000, 10000 + bp), supply)
        : _taxed(amount + _halfUp(amount * bp, 10000), amount, supply);
  }

  var merchandise = 0;
  final out = <Json>[];
  for (final l in lines) {
    final qty = l['qty'] as int, unit = l['unit_price_paise'] as int;
    final bp = enabled ? (l['gst_rate_bp'] as num? ?? 0).toInt() : 0;
    final t = tax(qty * unit, bp);
    final total = t.remove('total') as int;
    merchandise += total;
    out.add({
      'item_id': l['item_id'],
      'name': l['name'],
      'hsn_sac': l['hsn_sac'],
      'qty': qty,
      'unit_price_paise': unit,
      'gst_rate_bp': bp,
      'line_gross_before_discount_paise': total,
      'discount_paise': 0,
      ...t,
      'line_total_paise': total,
    });
  }
  if (merchandise < minimumOrderPaise) {
    throw MoneyException('MIN_ORDER_NOT_MET',
        'The smallest order is ${formatPaise(minimumOrderPaise)}.');
  }
  Json? delivery;
  if (orderType == 'delivery') {
    final free = freeAbovePaise != null && merchandise >= freeAbovePaise;
    final charge = free ? 0 : deliveryChargePaise;
    final t = tax(charge, enabled ? deliveryBp : 0);
    final total = t.remove('total') as int;
    delivery = {
      'charge_paise': charge,
      'list_charge_paise': deliveryChargePaise,
      'free_delivery_applied': free,
      'band_max_distance_km': 0,
      'gst_rate_bp': enabled ? deliveryBp : 0,
      ...t,
      'total_paise': total,
    };
  }
  int sum(String key) =>
      out.fold(0, (a, l) => a + (l[key] as int)) +
      (delivery?[key] as int? ?? 0);
  return {
    'currency': 'INR',
    'gst_enabled': enabled,
    'prices_include_tax': inclusive,
    'supply_type': supply,
    'lines': out,
    'subtotal_before_discount_paise': merchandise,
    'discount': {'amount_paise': 0, 'actor_role': null, 'reason': null},
    'merchandise_total_paise': merchandise,
    'delivery': delivery,
    'taxable_total_paise': sum('taxable_paise'),
    'tax_total_paise': sum('tax_paise'),
    'cgst_total_paise': sum('cgst_paise'),
    'sgst_total_paise': sum('sgst_paise'),
    'igst_total_paise': sum('igst_paise'),
    'grand_total_paise':
        merchandise + (delivery?['total_paise'] as int? ?? 0),
  };
}
