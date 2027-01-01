// Counter add-ons: the cash drawer from opening to closing, a code that
// allows one bigger discount, and a pause for online orders.
import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import '../widgets/ops.dart';

class CashDayScreen extends LivePage {
  const CashDayScreen({super.key, required super.session});
  @override
  State<CashDayScreen> createState() => _CashDayScreenState();
}

class _CashDayScreenState extends LivePageState<CashDayScreen> {
  bool get _sees =>
      widget.session.role == StaffRole.owner ||
      widget.session.role == StaffRole.manager;

  Future<Json> _load() async => {
        ...await tool('cash_day_status'),
        if (_sees) ...await tool('cash_day_list'),
      };

  Future<void> _open() async {
    final done = await askForm<Json>(context,
        title: 'Open the cash drawer',
        confirm: 'Open',
        note: 'Count the change that is in the drawer now. Do this before the '
            'first order is paid.',
        fields: const [Ask.money('openingPaise', 'Cash in the drawer')],
        save: (v) => tool('cash_day_open', v));
    if (done != null) await reload();
  }

  Future<void> _move(bool take) async {
    final key = newUuid();
    final done = await askForm<Json>(context,
        title: take ? 'Take cash out' : 'Put cash in',
        confirm: 'Save',
        fields: [
          const Ask.money('amount', 'Amount'),
          Ask.text('reason', 'Reason',
              hint: take ? 'Paid the milkman' : 'More change'),
        ],
        save: (v) => tool('cash_day_move', {
              'amountPaise': take ? -(v['amount'] as int) : v['amount'],
              'reason': v['reason'],
              'idempotencyKey': key,
            }));
    if (done != null) await reload();
  }

  Future<void> _close() async {
    final done = await askForm<Json>(context,
        title: 'Close the day',
        confirm: 'Close the day',
        note: 'Count all the cash in the drawer. This cannot be changed later.',
        fields: const [
          Ask.money('countedPaise', 'Counted cash'),
          Ask.text('note', 'Note', optional: true),
        ],
        save: (v) => tool('cash_day_close', v));
    if (done == null) return;
    await reload();
    if (mounted && done['differencePaise'] != null) {
      showInfo(context, 'Closed. ${_difference(done.whole('differencePaise'))}.');
    } else if (mounted) {
      showInfo(context, 'Closed. The manager or owner sees the result.');
    }
  }

  String _difference(int paise) => paise == 0
      ? 'The cash is right'
      : paise < 0
          ? '${formatPaise(-paise)} is missing'
          : '${formatPaise(paise)} too much';

  List<Widget> _summary(Json s) => [
        Pair('In the drawer at the start', formatPaise(s.whole('openingPaise'))),
        Pair('Cash sales', formatPaise(s.whole('cashSalesPaise'))),
        if (s.whole('cashRefundsPaise') > 0)
          Pair('Cash refunds', '-${formatPaise(s.whole('cashRefundsPaise'))}'),
        if (s.whole('addedPaise') > 0)
          Pair('Put in', formatPaise(s.whole('addedPaise'))),
        if (s.whole('takenPaise') != 0)
          Pair('Taken out', '-${formatPaise(s.whole('takenPaise').abs())}'),
        Pair('Should be in the drawer', formatPaise(s.whole('expectedPaise')),
            bold: true),
        Pair('UPI, not in the drawer', formatPaise(s.whole('upiSalesPaise'))),
        if (s.whole('onlineSalesPaise') > 0)
          Pair('Paid online', formatPaise(s.whole('onlineSalesPaise'))),
      ];

  Future<void> _day(Json d) async {
    final Json full;
    try {
      full = (await tool('cash_day_list', {'cashDayId': d['id']}))
          .list('days')
          .first;
    } catch (e) {
      if (mounted) showError(context, e);
      return;
    }
    if (!mounted) return;
    await openPage<void>(
        context,
        formatWhen(d.maybe('openedAt')),
        ListView(padding: const EdgeInsets.all(16), children: [
          Pair('Opened', formatWhen(full.maybe('openedAt'))),
          Pair('Closed', formatWhen(full.maybe('closedAt'))),
          const Divider(),
          ..._summary(full.object('summary')),
          Pair('Counted', formatPaise(full.whole('countedPaise')), bold: true),
          Text(_difference(full.whole('differencePaise')),
              style: TextStyle(
                  fontWeight: FontWeight.w700,
                  color: full.whole('differencePaise') == 0
                      ? RuchiTokens.success
                      : RuchiTokens.danger)),
          if (full['note'] != null) Text('Note: ${full['note']}'),
          ..._moves(full.list('moves')),
        ]));
  }

  List<Widget> _moves(List<Json> moves) => [
        if (moves.isNotEmpty) sectionTitle(context, 'Put in and taken out'),
        for (final m in moves)
          Pair('${m['reason']}, ${formatWhen(m.maybe('at'))}',
              formatPaise(m.whole('amountPaise'))),
      ];

  @override
  Widget build(BuildContext context) => LiveView<Json>(
        key: view,
        load: _load,
        builder: (context, data) {
          final open = data['open'] == null ? null : data.object('open');
          return ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.all(16),
            children: [
              if (open == null) ...[
                const Text('The cash drawer is closed.'),
                const SizedBox(height: 12),
                FilledButton(
                    onPressed: busy ? null : _open,
                    child: const Text('Open the cash drawer')),
              ] else ...[
                Text('Open since ${formatWhen(open.maybe('openedAt'))}',
                    style: Theme.of(context).textTheme.titleMedium),
                const SizedBox(height: 8),
                if (open['summary'] is Map)
                  ..._summary(open.object('summary'))
                else
                  Pair('In the drawer at the start',
                      formatPaise(open.whole('openingPaise'))),
                const SizedBox(height: 12),
                Row(children: [
                  Expanded(
                      child: FilledButton.tonal(
                          onPressed: busy ? null : () => _move(false),
                          child: const Text('Put cash in'))),
                  const SizedBox(width: 8),
                  Expanded(
                      child: FilledButton.tonal(
                          onPressed: busy ? null : () => _move(true),
                          child: const Text('Take cash out'))),
                ]),
                const SizedBox(height: 8),
                FilledButton(
                    onPressed: busy ? null : _close,
                    child: const Text('Close the day')),
                ..._moves(open.list('moves')),
              ],
              if (data.list('days').isNotEmpty)
                sectionTitle(context, 'Closed days'),
              for (final d in data.list('days'))
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  title: Text(formatWhen(d.maybe('openedAt'))),
                  subtitle: Text(_difference(d.whole('differencePaise')),
                      style: TextStyle(
                          color: d.whole('differencePaise') == 0
                              ? null
                              : RuchiTokens.danger)),
                  trailing: const Icon(Icons.chevron_right),
                  onTap: () => _day(d),
                ),
            ],
          );
        },
      );
}

/// A manager or owner allows one discount above the limit of the cashier.
class ApproveDiscountScreen extends LivePage {
  const ApproveDiscountScreen({super.key, required super.session});
  @override
  State<ApproveDiscountScreen> createState() => _ApproveDiscountScreenState();
}

class _ApproveDiscountScreenState extends LivePageState<ApproveDiscountScreen> {
  Json? _code;

  Future<void> _make() async {
    final made = await askForm<Json>(context,
        title: 'Approve a discount',
        confirm: 'Make a code',
        fields: const [Ask.whole('percent', 'At most this percent', initial: 10)],
        save: (v) => tool(
            'discount_approve', {'maxPercentBp': (v['percent'] as int) * 100}));
    if (made != null && mounted) setState(() => _code = made);
  }

  @override
  Widget build(BuildContext context) {
    final code = _code?.text('code');
    return ListView(padding: const EdgeInsets.all(16), children: [
      const Text('When a cashier wants to give more than they may, make a '
          'code here and tell it to them. It works once, for 10 minutes.'),
      const SizedBox(height: 16),
      if (code != null)
        Card(
          child: Padding(
            padding: const EdgeInsets.all(20),
            child: Column(children: [
              SelectableText('${code.substring(0, 3)} ${code.substring(3)}',
                  style: const TextStyle(
                      fontSize: 40, fontWeight: FontWeight.w800)),
              Text('Up to ${_code!.whole('maxPercentBp') ~/ 100}%, until '
                  '${formatWhen(_code!.maybe('expiresAt'))}'),
            ]),
          ),
        ),
      const SizedBox(height: 16),
      FilledButton(
          onPressed: _make,
          child: Text(code == null ? 'Make a code' : 'Make another code')),
    ]);
  }
}

/// How long online orders stop. The kitchen can catch up; people at the
/// counter and on the phone can still order.
Future<void> pauseOrders(BuildContext context, AppSession session) async {
  final minutes = await showDialog<int>(
    context: context,
    builder: (c) => SimpleDialog(
      title: const Text('Pause online orders for'),
      children: [
        for (final (n, label) in const [
          (15, '15 minutes'), (30, '30 minutes'), (60, '1 hour'),
          (120, '2 hours'), (720, 'The rest of today (12 hours)'),
        ])
          SimpleDialogOption(
              onPressed: () => Navigator.pop(c, n),
              child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Text(label, style: const TextStyle(fontSize: 17)))),
      ],
    ),
  );
  if (minutes != null && context.mounted) {
    await setPause(context, session, minutes);
  }
}

Future<void> setPause(
    BuildContext context, AppSession session, int minutes) async {
  try {
    await session.api.tool('orders_pause_set', {'minutes': minutes});
    await session.loadTenantConfig();
  } catch (e) {
    if (context.mounted) showError(context, e);
  }
}
