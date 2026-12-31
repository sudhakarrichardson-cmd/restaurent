import 'package:flutter/material.dart';

import '../api/models.dart';
import '../platform/device.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import '../widgets/ops.dart';

/// Sales with cost and margin (owner), stock (owner and manager). Attendance
/// has its own screen; its file is here with the others.
class ReportsScreen extends LivePage {
  const ReportsScreen({super.key, required super.session});
  @override
  State<ReportsScreen> createState() => _ReportsScreenState();
}

class _ReportsScreenState extends LivePageState<ReportsScreen> {
  late DateTime _from, _to;
  late String _what = widget.session.isOwner ? 'sales' : 'stock';

  @override
  void initState() {
    super.initState();
    final now = DateTime.now();
    _to = DateTime(now.year, now.month, now.day);
    _from = _to.subtract(const Duration(days: 6));
  }

  Json get _range => {'from': dayKey(_from), 'to': dayKey(_to)};
  bool _on(String module) =>
      widget.session.tenantConfig?.moduleOn(module) ?? false;

  Future<void> _file(String report) => run(() async {
        final f = await tool('report_export', {'report': report, ..._range});
        final name = f.text('filename');
        final saved =
            await Device.saveDownload(name, f.text('mimeType'), f.text('content'));
        if (mounted) {
          showInfo(context, saved
              ? '$name is in Downloads.'
              : 'This phone cannot save files from the app (needs Android 10).');
        }
      });

  Widget _bars(List<Json> days) {
    final most = days.fold(1, (a, d) => a > d.whole('salesPaise') ? a : d.whole('salesPaise'));
    return Column(children: [
      for (final d in days)
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 3),
          child: Row(children: [
            SizedBox(width: 60, child: Text(dayLabel(d.text('date')))),
            Expanded(
              child: Align(
                alignment: Alignment.centerLeft,
                child: FractionallySizedBox(
                  widthFactor: (d.whole('salesPaise') / most).clamp(0.01, 1.0),
                  child: Container(
                      height: 14,
                      decoration: BoxDecoration(
                          color: Theme.of(context).colorScheme.primary,
                          borderRadius: const BorderRadius.horizontal(
                              right: Radius.circular(4)))),
                ),
              ),
            ),
            SizedBox(
                width: 104,
                child: Text(formatPaise(d.whole('salesPaise')),
                    textAlign: TextAlign.end)),
          ]),
        ),
    ]);
  }

  List<Widget> _sales(Json r) {
    final margin = r.object('margin');
    String label(String key) => const {
          'manual_phone': 'Phone', 'manual_walk_in': 'Walk-in', 'web': 'Web shop',
          'whatsapp': 'WhatsApp', 'online': 'Online', 'upi': 'UPI',
        }[key] ?? prettyState(key);
    return [
      Pair('Sales', formatPaise(r.whole('salesPaise')), bold: true),
      Pair('Orders', '${r['orders']}'),
      Pair('Average order', formatPaise(r.whole('averagePaise'))),
      for (final l in r.list('lost'))
        Pair(prettyState(l.text('state')), '${l['orders']}'),
      sectionTitle(context, 'By day'),
      _bars(r.list('days')),
      sectionTitle(context, 'Money'),
      Pair('Collected', formatPaise(r.whole('collectedPaise'))),
      for (final m in r.list('byMethod'))
        Pair('  ${label(m.text('method'))}', formatPaise(m.whole('amountPaise'))),
      Pair('Given back', formatPaise(r.whole('refundedPaise'))),
      sectionTitle(context, 'GST in these sales'),
      Pair('Taxable value', formatPaise(r.whole('taxablePaise'))),
      Pair('CGST', formatPaise(r.whole('cgstPaise'))),
      Pair('SGST', formatPaise(r.whole('sgstPaise'))),
      if (r.whole('igstPaise') > 0)
        Pair('IGST', formatPaise(r.whole('igstPaise'))),
      sectionTitle(context, 'Where orders come from'),
      for (final c in r.list('byChannel'))
        Pair('${label(c.text('key'))} (${c['orders']})',
            formatPaise(c.whole('salesPaise'))),
      for (final c in r.list('byType'))
        Pair('${label(c.text('key'))} (${c['orders']})',
            formatPaise(c.whole('salesPaise'))),
      sectionTitle(context, 'Margin (only you see this)'),
      Pair('Sales of dishes with a bought price',
          formatPaise(margin.whole('salesPaise'))),
      Pair('Bought for', formatPaise(margin.whole('boughtPaise'))),
      Pair('Margin', formatPaise(margin.whole('marginPaise')), bold: true),
      if (margin.whole('itemsWithoutPrice') > 0)
        Text('${margin['itemsWithoutPrice']} dishes have no bought price yet, '
            'so they are not counted.',
            style: const TextStyle(color: RuchiTokens.inkMuted)),
      sectionTitle(context, 'Dishes'),
      for (final i in r.list('items'))
        ListTile(
          dense: true,
          contentPadding: EdgeInsets.zero,
          title: Text('${i['qty']} × ${i['name']}'
              '${i['size'] == null ? '' : ' (${i['size']})'}'),
          subtitle: Text(i['marginPaise'] == null
              ? 'No bought price'
              : 'Margin ${formatPaise(i.whole('marginPaise'))}'),
          trailing: Text(formatPaise(i.whole('salesPaise'))),
        ),
    ];
  }

  List<Widget> _stock(Json r) => [
        for (final i in r.list('items'))
          Card(
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Column(children: [
                Pair(i.text('name'),
                    '${qtyText(i.number('closing'))} ${i.text('unit')}',
                    bold: true),
                Pair([
                  'start ${qtyText(i.number('opening'))}',
                  for (final (label, key) in const [
                    ('in', 'in'), ('sold', 'sold'), ('used', 'used'),
                    ('thrown away', 'wasted'),
                    ('count difference', 'countDifference'),
                  ])
                    if (i.number(key) != 0) '$label ${qtyText(i.number(key))}',
                ].join(', '),
                    i['closingValuePaise'] == null
                        ? ''
                        : formatPaise(i.whole('closingValuePaise'))),
              ]),
            ),
          ),
      ];

  @override
  Widget build(BuildContext context) {
    final owner = widget.session.isOwner;
    return Column(children: [
      if (owner && _on('inventory'))
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 12, 12, 0),
          child: SegmentedButton<String>(
            segments: const [
              ButtonSegment(value: 'sales', label: Text('Sales')),
              ButtonSegment(value: 'stock', label: Text('Stock')),
            ],
            selected: {_what},
            onSelectionChanged: (s) => setState(() => _what = s.first),
          ),
        ),
      RangeBar(_from, _to, (from, to) {
        setState(() {
          _from = from;
          _to = to;
        });
        reload();
      }),
      Expanded(
        child: LiveView<Json>(
          key: ValueKey(_what),
          load: () => tool('report_$_what', _range),
          builder: (context, data) => ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.all(16),
              children: [
                ...(_what == 'sales' ? _sales(data) : _stock(data)),
                sectionTitle(context, 'Files for Excel'),
                Wrap(spacing: 8, runSpacing: 8, children: [
                  for (final (report, label, on) in [
                    ('sales', 'Sales by day', owner),
                    ('items', 'Dishes', owner),
                    ('stock', 'Stock', _on('inventory')),
                    ('attendance', 'Attendance', _on('employee')),
                  ])
                    if (on)
                      OutlinedButton.icon(
                          onPressed: busy ? null : () => _file(report),
                          icon: const Icon(Icons.download),
                          label: Text(label)),
                ]),
              ]),
        ),
      ),
    ]);
  }
}

/// What must be cooked for orders with a booked time. No prices.
class KitchenPlanScreen extends LivePage {
  const KitchenPlanScreen({super.key, required super.session});
  @override
  State<KitchenPlanScreen> createState() => _KitchenPlanScreenState();
}

class _KitchenPlanScreenState extends LivePageState<KitchenPlanScreen> {
  int _day = 0;

  String _dish(Json i) => '${i['qty']} × ${i['name']}'
      '${i['size'] == null ? '' : ' (${i['size']})'}';

  @override
  Widget build(BuildContext context) => Column(children: [
        Padding(
          padding: const EdgeInsets.all(12),
          child: SegmentedButton<int>(
            segments: const [
              ButtonSegment(value: 0, label: Text('Today')),
              ButtonSegment(value: 1, label: Text('Tomorrow')),
            ],
            selected: {_day},
            onSelectionChanged: (s) => setState(() => _day = s.first),
          ),
        ),
        Expanded(
          child: LiveView<Json>(
            key: ValueKey(_day),
            tick: widget.session.tick,
            load: () => tool('report_prep',
                {'date': dayKey(DateTime.now().add(Duration(days: _day)))}),
            builder: (context, r) => ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.all(16),
                children: [
                  if (r.list('totals').isEmpty)
                    const Text('No orders with a booked time.')
                  else ...[
                    sectionTitle(context, 'All day'),
                    for (final i in r.list('totals'))
                      Text(_dish(i), style: const TextStyle(fontSize: 18)),
                  ],
                  for (final t in r.list('times')) ...[
                    sectionTitle(context, formatWhen(t.maybe('startsAt'))),
                    for (final i in t.list('items'))
                      Text(_dish(i), style: const TextStyle(fontSize: 18)),
                  ],
                ]),
          ),
        ),
      ]);
}
