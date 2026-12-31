import 'package:flutter/material.dart';

import '../api/models.dart';
import '../offline/offline_desk.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import '../widgets/ops.dart';

/// What to do with an order right after it was taken without internet, and
/// later from the waiting list: ticket, bill, handed over.
class OfflineOrderCard extends StatelessWidget {
  const OfflineOrderCard(this.session, this.order, {super.key});
  final AppSession session;
  final OfflineOrder order;

  Future<void> _kot(BuildContext context) async {
    final kot = order.kot(session.tenantName);
    await printOrPreview(context,
        session: session,
        title: 'KOT ${order.number}',
        previewText: kot.toText(),
        print: () => session.printer.printBytes(kot.toBytes(),
            address: session.settings.printerAddress));
    // On paper or on this screen: the kitchen has it, do not print it again.
    await session.offline.mark(order, kotPrinted: true);
  }

  Future<void> _bill(BuildContext context) async {
    final bill = order.bill(session.tenantName);
    await printOrPreview(context,
        session: session,
        title: 'Bill ${order.number}',
        previewText: bill.toText(),
        print: () => session.printer.printBytes(bill.toBytes(),
            address: session.settings.printerAddress));
  }

  @override
  Widget build(BuildContext context) {
    final q = order.asQueueOrder;
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(order.number,
              style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w700)),
          Text('${prettyState(q.orderType)} • ${formatWhen(order.capturedAt)}'),
          for (final i in q.items)
            Text('${i.qty} × ${i.name}'
                '${i.variantName != null ? ' (${i.variantName})' : ''}'),
          if (q.customerName != null) Text(q.customerName!),
          Text('Total ${formatPaise(order.totalPaise)} • '
              '${order.collected ? 'Paid' : 'Not paid yet'}',
              style: const TextStyle(fontWeight: FontWeight.w600)),
          if (order.error != null)
            Text('Not sent: ${order.error}',
                style: const TextStyle(color: RuchiTokens.danger)),
          const SizedBox(height: 8),
          Wrap(spacing: 8, runSpacing: 8, children: [
            FilledButton.tonal(
                onPressed: () => _kot(context),
                child: Text(order.kotPrinted ? 'Print KOT again' : 'Print KOT')),
            OutlinedButton(
                onPressed: () => _bill(context),
                child: const Text('Print bill')),
          ]),
          if (order.canHandOver)
            CheckboxListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Already given to the customer'),
              value: order.handedOver,
              onChanged: (v) =>
                  session.offline.mark(order, handedOver: v ?? false),
            ),
        ]),
      ),
    );
  }
}

/// Orders that wait on this phone, and the ones the server could not accept
/// as they are.
class OfflineScreen extends LivePage {
  const OfflineScreen({super.key, required super.session});
  @override
  State<OfflineScreen> createState() => _OfflineScreenState();
}

class _OfflineScreenState extends LivePageState<OfflineScreen> {
  bool get _decides =>
      widget.session.role == StaffRole.owner ||
      widget.session.role == StaffRole.manager;

  Future<void> _resolve(Json c, String action, String done) => run(() async {
        await tool('offline_conflict_resolve',
            {'conflictId': c['id'], 'action': action});
        await widget.session.attention.refresh();
      }, done: done);

  Future<void> _drop(Json c) async {
    final reason = await askText(context,
        title: 'Drop order ${c.text('offlineNumber')}?',
        label: 'Reason',
        hint: 'Customer left',
        confirm: 'Drop it');
    if (reason == null) return;
    await run(() async {
      await tool('offline_conflict_resolve',
          {'conflictId': c['id'], 'action': 'discard', 'reason': reason});
      await widget.session.attention.refresh();
    }, done: '${c.text('offlineNumber')} dropped.');
  }

  Widget _conflict(Json c) {
    final now = c['serverTotalPaise'];
    final n = c.text('offlineNumber');
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text(n,
              style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w700)),
          Text(errorText(c.text('message')),
              style: const TextStyle(color: RuchiTokens.danger)),
          Text('${formatWhen(c.maybe('capturedAt'))}'
              '${c['takenBy'] == null ? '' : ' • taken by ${c['takenBy']}'}'
              '${c['customerName'] == null ? '' : ' • ${c['customerName']}'}'),
          for (final l in c.list('lines'))
            Text('${l.whole('qty')} × ${l.text('name')}'),
          Pair('Told to the customer', formatPaise(c.whole('shownTotalPaise')),
              bold: true),
          if (now != null) Pair('With today\'s prices', formatPaise(c.whole('serverTotalPaise'))),
          if (c['paymentCollected'] != null)
            const Text('The money was already collected.'),
          if (!_decides)
            const Padding(
                padding: EdgeInsets.only(top: 8),
                child: Text('The owner or manager decides about this order.'))
          else ...[
            const SizedBox(height: 8),
            FilledButton(
                onPressed:
                    busy ? null : () => _resolve(c, 'as_taken', '$n accepted.'),
                child: const Text('Keep what the customer was told')),
            const SizedBox(height: 8),
            Row(children: [
              Expanded(
                child: OutlinedButton(
                    onPressed: busy
                        ? null
                        : () => _resolve(c, 'current_price', '$n accepted.'),
                    child: const Text('Use today\'s prices',
                        textAlign: TextAlign.center)),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: OutlinedButton(
                    style: OutlinedButton.styleFrom(
                        foregroundColor: RuchiTokens.danger,
                        minimumSize: const Size(0, kTarget)),
                    onPressed: busy ? null : () => _drop(c),
                    child: const Text('Drop it')),
              ),
            ]),
          ],
        ]),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
        listenable: widget.session.offline,
        builder: (context, _) {
          final desk = widget.session.offline;
          return Column(children: [
            if (desk.waiting.isNotEmpty)
              Flexible(
                child: ListView(
                    shrinkWrap: true,
                    padding: const EdgeInsets.all(12),
                    children: [
                      Text(desk.online
                          ? 'Sending. These orders are still on this phone.'
                          : 'No internet. These orders are safe on this phone '
                              'and are sent when it is back.'),
                      const SizedBox(height: 8),
                      for (final o in desk.waiting)
                        OfflineOrderCard(widget.session, o),
                    ]),
              ),
            for (final s in desk.sent.take(3))
              ListTile(
                  dense: true, leading: const Icon(Icons.done), title: Text(s)),
            if (desk.online)
              Expanded(
                child: LiveView<Json>(
                  key: view,
                  tick: widget.session.tick,
                  load: () => tool('offline_conflict_list'),
                  builder: (context, data) => liveList(
                      data.list('conflicts'), (_, c) => _conflict(c),
                      empty: 'No order needs a decision.'),
                ),
              )
            else if (desk.waiting.isEmpty)
              const Padding(
                  padding: EdgeInsets.all(32),
                  child: Text('No internet, and no orders are waiting.')),
          ]);
        },
      );
}
