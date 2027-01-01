import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../platform/device.dart';
import '../widgets/common.dart';
import '../widgets/ops.dart';
import 'tables_screen.dart' show showTableCode;

/// Table bookings: new requests first, then the day in order of time.
class BookingsScreen extends LivePage {
  const BookingsScreen({super.key, required super.session});
  @override
  State<BookingsScreen> createState() => _BookingsScreenState();
}

class _BookingsScreenState extends LivePageState<BookingsScreen> {
  late DateTime _from, _to;

  @override
  void initState() {
    super.initState();
    final now = DateTime.now();
    _from = DateTime(now.year, now.month, now.day);
    _to = _from.add(const Duration(days: 6));
  }

  Future<bool> _set(Json b, String state, String done, [Json more = const {}]) =>
      run(() async {
        await tool('reservation_update',
            {'reservationId': b['id'], 'state': state, ...more});
        await widget.session.attention.refresh();
      }, done: done);

  Future<void> _reason(Json b, String state, String title, String done) async {
    final reason = await askText(context,
        title: title, label: 'Reason (the guest sees this)', confirm: 'Save');
    if (reason != null) await _set(b, state, done, {'reason': reason});
  }

  Future<void> _offer(Json b) async {
    final done = await askForm<Json>(context,
        title: 'Offer another time',
        note: 'The table is held until the guest answers.',
        confirm: 'Offer',
        fields: [Ask.when('startsAt', 'New time', initial: b['startsAt'])],
        save: (v) => tool('reservation_update',
            {'reservationId': b['id'], 'state': 'counter_proposed', ...v}));
    if (done == null) return;
    await widget.session.attention.refresh();
    await reload();
  }

  Future<List<Json>> _tables() async => (await tool('table_list'))
      .list('tables').where((t) => t.flag('isActive')).toList();

  Future<void> _changeTable(Json b) async {
    final tables = await _tables();
    if (!mounted) return;
    final done = await askForm<Json>(context,
        title: 'Table for ${b.text('name')}',
        confirm: 'Save',
        fields: [
          Ask.choice('table', 'Table', {
            for (final t in tables)
              t.text('id'): '${t['name']}, ${t['seats']} seats',
          }),
        ],
        save: (v) => tool('reservation_update', {
              'reservationId': b['id'], 'state': b['state'],
              'tableIds': [v['table']],
            }));
    if (done != null) await reload();
  }

  Future<void> _new() async {
    final tables = await _tables();
    if (!mounted) return;
    final key = newUuid();
    final now = DateTime.now();
    final done = await askForm<Json>(context,
        title: 'Book a table',
        confirm: 'Book',
        fields: [
          const Ask.text('name', 'Guest name'),
          const Ask.text('phone', 'Phone', optional: true),
          const Ask.whole('partySize', 'How many people', initial: 2),
          Ask.when('startsAt', 'When',
              initial: DateTime(now.year, now.month, now.day, now.hour + 1)),
          Ask.choice('table', 'Table (empty: the best free one)', {
            for (final t in tables)
              t.text('id'): '${t['name']}, ${t['seats']} seats',
          }, optional: true),
          const Ask.text('note', 'Note', optional: true),
        ],
        save: (v) {
          final table = v.remove('table');
          return tool('reservation_create', {
            ...v,
            if (table != null) 'tableIds': [table],
            'idempotencyKey': key,
          });
        });
    if (done == null) return;
    if (mounted) {
      showInfo(context, 'Booked: table ${(done['tables'] as List?)?.join(', ')}.');
    }
    await reload();
  }

  Widget _card(BuildContext context, Json b) {
    final state = b.text('state'), name = b.text('name');
    final tables = (b['tables'] as List? ?? const []).join(', ');
    final late = DateTime.tryParse(b.text('startsAt'))
            ?.isBefore(DateTime.now()) ?? false;
    Widget button(String label, VoidCallback tap, {bool main = false}) => main
        ? FilledButton(onPressed: busy ? null : tap, child: Text(label))
        : OutlinedButton(onPressed: busy ? null : tap, child: Text(label));
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            Expanded(
              child: Text(formatWhen(b.maybe('startsAt')),
                  style: const TextStyle(
                      fontSize: 18, fontWeight: FontWeight.w700)),
            ),
            StatusChip(state),
          ]),
          Text('$name, ${b['partySize']} people'
              '${tables.isEmpty ? '' : ' • table $tables'}'),
          if (b['note'] != null) Text('Note: ${b['note']}'),
          if (state == 'requested')
            Text('Answer by ${formatWhen(b.maybe('respondBy'))}'),
          if (b['reason'] != null) Text('Reason: ${b['reason']}'),
          const SizedBox(height: 8),
          Wrap(spacing: 8, runSpacing: 8, children: [
            if (state == 'requested') ...[
              button('Confirm', () => _set(b, 'confirmed', '$name is booked.'),
                  main: true),
              button('Offer another time', () => _offer(b)),
              button('Refuse', () => _reason(b, 'rejected', 'Refuse this booking?',
                  'Refused.')),
            ],
            if (state == 'confirmed') ...[
              button('Seated', () => _set(b, 'seated', '$name is seated.'),
                  main: true),
              if (late)
                button('Did not come',
                    () => _set(b, 'no_show', 'Marked as not come.')),
              button('Change table', () => _changeTable(b)),
              button('Cancel', () => _reason(b, 'cancelled',
                  'Cancel this booking?', 'Cancelled.')),
            ],
            if (state == 'seated')
              button('Table is free again',
                  () => _set(b, 'completed', 'Table is free.'), main: true),
            if (b['phone'] != null)
              button('Call', () => Device.dial(b.text('phone'))),
          ]),
        ]),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => Column(children: [
        RangeBar(_from, _to, ahead: true, (from, to) {
          setState(() {
            _from = from;
            _to = to;
          });
          reload();
        }),
        Expanded(
          child: LiveView<Json>(
            key: view,
            tick: widget.session.tick,
            load: () => tool('reservation_list',
                {'from': dayKey(_from), 'to': dayKey(_to)}),
            builder: (context, data) {
              final all = data.list('reservations');
              int rank(Json b) => switch (b['state']) {
                    'requested' => 0,
                    'confirmed' || 'seated' || 'counter_proposed' => 1,
                    _ => 2,
                  };
              return liveList([
                for (var r = 0; r < 3; r++) ...all.where((b) => rank(b) == r),
              ], _card, empty: 'No bookings for these days.');
            },
          ),
        ),
        Padding(
          padding: const EdgeInsets.all(12),
          child: SizedBox(
              width: double.infinity,
              child: FilledButton(
                  onPressed: _new, child: const Text('Book a table'))),
        ),
      ]);
}

class TablesScreen extends LivePage {
  const TablesScreen({super.key, required super.session});
  @override
  State<TablesScreen> createState() => _TablesScreenState();
}

class _TablesScreenState extends LivePageState<TablesScreen> {
  bool get _dineIn =>
      widget.session.tenantConfig?.moduleOn('dine_in') ?? false;
  Future<void> _edit([Json? t]) async {
    final done = await askForm<Json>(context,
        title: t == null ? 'New table' : 'Table ${t['name']}',
        confirm: 'Save',
        fields: [
          Ask.text('name', 'Name or number', initial: t?['name']),
          Ask.whole('seats', 'Seats', initial: t?['seats'] ?? 4),
          if (t != null)
            Ask.toggle('isActive', 'In use', initial: t['isActive']),
        ],
        save: (v) =>
            tool('table_save', {...v, if (t != null) 'tableId': t['id']}));
    if (done != null) await reload();
  }

  @override
  Widget build(BuildContext context) => Column(children: [
        Expanded(
          child: LiveView<Json>(
            key: view,
            load: () => tool('table_list'),
            builder: (context, data) => liveList(
                data.list('tables'),
                (_, t) => Card(
                      child: ListTile(
                          title: Text(t.text('name')),
                          subtitle: Text('${t['seats']} seats'
                              '${t.flag('isActive') ? '' : ' • not in use'}'),
                          trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                            if (_dineIn && t.flag('isActive'))
                              IconButton(
                                  tooltip: 'QR code of table ${t['name']}',
                                  onPressed: () => showTableCode(
                                      context, widget.session, t),
                                  icon: const Icon(Icons.qr_code_2)),
                            const Icon(Icons.edit),
                          ]),
                          onTap: () => _edit(t)),
                    ),
                empty: 'No tables yet. Add the first one.'),
          ),
        ),
        Padding(
          padding: const EdgeInsets.all(12),
          child: SizedBox(
              width: double.infinity,
              child: FilledButton(
                  onPressed: _edit, child: const Text('New table'))),
        ),
      ]);
}
