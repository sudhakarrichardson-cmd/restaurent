import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../printer/receipts.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import '../widgets/ops.dart';

/// Money that goes back to guests. Online money goes back by itself; cash and
/// UPI wait here until someone says that it was handed over.
class RefundsScreen extends LivePage {
  const RefundsScreen({super.key, required super.session});
  @override
  State<RefundsScreen> createState() => _RefundsScreenState();
}

class _RefundsScreenState extends LivePageState<RefundsScreen> {
  bool get _runs =>
      widget.session.isOwner || widget.session.role == StaffRole.manager;

  Future<void> _new() async {
    final text = await askText(context,
        title: 'Refund an order',
        label: 'Order number',
        confirm: 'Find',
        keyboard: TextInputType.number);
    final number = int.tryParse(text ?? '');
    if (number == null) return;
    try {
      final orders =
          (await tool('order_queue', {'orderNumber': number})).list('orders');
      if (orders.isEmpty) {
        if (mounted) showInfo(context, 'There is no order $number.');
        return;
      }
      if (mounted) await _choose(orders.first);
    } catch (e) {
      if (mounted) showError(context, e);
    }
  }

  Future<void> _choose(Json order) async {
    final key = newUuid();
    final id = order['orderId'];
    final lines = order.list('items');
    final quote = await askForm<Json>(context,
        title: 'Order ${order['orderNumber']}',
        note: 'Total ${formatPaise(order.whole('totalPaise'))}, '
            '${prettyState(order.text('paymentState')).toLowerCase()}. '
            'How many of each go back?',
        confirm: 'Next',
        fields: [
          const Ask.toggle('full', 'The whole order'),
          for (final (i, l) in lines.indexed)
            Ask.whole('$i', '${l['name']} (ordered ${l['qty']})', optional: true),
          const Ask.toggle('delivery', 'The delivery charge too'),
        ],
        save: (v) async {
          final args = {
            'orderId': id,
            if (v['full'] == true)
              'full': true
            else
              'lines': [
                for (final (i, _) in lines.indexed)
                  if ((v['$i'] as int? ?? 0) > 0) {'lineIndex': i, 'qty': v['$i']},
              ],
            'refundDelivery': v['delivery'] == true,
          };
          return {...await tool('refund_quote', args), 'args': args};
        });
    if (quote == null || !mounted) return;
    final reason = await askText(context,
        title: 'Give back ${formatPaise(quote.whole('amountPaise'))}?',
        label: 'Reason',
        confirm: 'Refund');
    if (reason == null) return;
    await run(() async {
      await tool('refund_create',
          {...quote.object('args'), 'reason': reason, 'idempotencyKey': key});
      await widget.session.attention.refresh();
    }, done: 'Refund saved.');
  }

  Future<void> _creditNote(Json r) async {
    final note = CreditNoteDocument(r, widget.session.tenantName);
    await printOrPreview(context,
        session: widget.session,
        title: 'Credit note ${r.object('creditNote')['number']}',
        previewText: note.toText(),
        print: () => widget.session.printer.printBytes(note.toBytes(),
            address: widget.session.settings.printerAddress));
  }

  Widget _part(Json r, Json p) {
    final online = p['method'] == 'online';
    final waiting = p['state'] != 'done';
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Pair('${switch (p['method']) { 'online' => 'Online', 'upi' => 'UPI', _ => 'Cash' }}, '
            '${switch (p['state']) {
              'done' => 'given back',
              'failed' => 'did not work',
              'sent' => 'on its way',
              _ => online ? 'on its way' : 'still to give back',
            }}', formatPaise(p.whole('amountPaise'))),
        if (p['failure'] != null)
          Text(p.text('failure'),
              style: const TextStyle(color: RuchiTokens.danger)),
        if (waiting && _runs)
          Align(
            alignment: Alignment.centerLeft,
            child: online
                ? OutlinedButton(
                    onPressed: busy
                        ? null
                        : () => run(() => tool('refund_retry', {'refundId': r['id']})),
                    child: const Text('Send again'))
                : FilledButton(
                    onPressed: busy
                        ? null
                        : () => run(() async {
                              await tool('refund_settle', {'partId': p['id']});
                              await widget.session.attention.refresh();
                            }, done: 'Marked as given back.'),
                    child: const Text('I gave it back')),
          ),
      ]),
    );
  }

  Widget _card(BuildContext context, Json r) => Card(
        margin: const EdgeInsets.only(bottom: 12),
        child: Padding(
          padding: const EdgeInsets.all(16),
          child:
              Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Pair('Order ${r['orderNumber']}', formatPaise(r.whole('amountPaise')),
                bold: true),
            Text([
              if (r['customerName'] != null) r.text('customerName'),
              r.text('reason'),
              formatWhen(r.maybe('createdAt')),
            ].join(' • ')),
            for (final p in r.list('parts')) _part(r, p),
            if (r['creditNote'] != null)
              Align(
                alignment: Alignment.centerLeft,
                child: TextButton.icon(
                    onPressed: () => _creditNote(r),
                    icon: const Icon(Icons.print),
                    label: Text('Credit note ${r.object('creditNote')['number']}')),
              ),
          ]),
        ),
      );

  @override
  Widget build(BuildContext context) => Column(children: [
        Expanded(
          child: LiveView<Json>(
            key: view,
            tick: widget.session.tick,
            load: () => tool('refund_list'),
            builder: (context, data) =>
                liveList(data.list('refunds'), _card, empty: 'No refunds.'),
          ),
        ),
        if (_runs)
          Padding(
            padding: const EdgeInsets.all(12),
            child: SizedBox(
                width: double.infinity,
                child: FilledButton(
                    onPressed: busy ? null : _new,
                    child: const Text('Refund an order'))),
          ),
      ]);
}
