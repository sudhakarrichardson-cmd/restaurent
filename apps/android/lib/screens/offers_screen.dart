// What the owner sets up for the menu and for regular guests: required
// choices, happy hours, coupons and points.
import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import '../widgets/ops.dart';

String _percent(num bp) => '${qtyText(bp / 100)}%';

Widget _newButton(String label, VoidCallback? work) => Padding(
      padding: const EdgeInsets.all(12),
      child: SizedBox(
          width: double.infinity,
          child: FilledButton(onPressed: work, child: Text(label))),
    );

// --------------------------------------------------------------- choices --
/// "Choose 1 curry" for one dish. Nothing is saved before Save is pressed.
class ChoicesScreen extends StatefulWidget {
  const ChoicesScreen({super.key, required this.session, required this.item});
  final AppSession session;
  final MenuItem item;
  @override
  State<ChoicesScreen> createState() => _ChoicesScreenState();
}

class _ChoicesScreenState extends State<ChoicesScreen> {
  late final List<Json> _groups = [
    for (final c in widget.item.choices)
      {
        'name': c.name,
        'min': c.min,
        'max': c.max,
        'options': [
          for (final a in widget.item.addons.where((a) => a.choiceId == c.id))
            <String, dynamic>{
              'name': a.name,
              'pricePaise': a.pricePaise,
              'isAvailable': a.isAvailable,
            },
        ],
      },
  ];
  bool _busy = false;

  List<Json> _options(Json g) => (g['options'] as List).cast<Json>();

  Future<void> _group([Json? g]) async {
    final v = await askForm<Json>(context,
        title: g == null ? 'New choice' : 'Choice',
        confirm: 'Next',
        note: 'Example: "Curry", at least 1, at most 1.',
        fields: [
          Ask.text('name', 'What do guests choose?', initial: g?['name']),
          Ask.whole('min', 'At least', initial: g?['min'] ?? 1),
          Ask.whole('max', 'At most', initial: g?['max'] ?? 1),
        ],
        save: (v) async {
      if ((v['max'] as int) < 1 || (v['min'] as int) > (v['max'] as int)) {
        throw '"At most" must be 1 or more, and not below "at least".';
      }
      return v;
    });
    if (v == null) return;
    setState(() => g == null
        ? _groups.add({...v, 'options': <Json>[]})
        : g.addAll(v));
  }

  Future<void> _option(Json g, [Json? o]) async {
    final v = await askForm<Json>(context,
        title: o == null ? 'New option' : 'Option',
        confirm: 'Next',
        fields: [
          Ask.text('name', 'Name', initial: o?['name']),
          Ask.money('pricePaise', 'Extra price (0 for none)',
              initial: o?['pricePaise'] ?? 0),
        ],
        save: (v) async => v);
    if (v == null) return;
    setState(() => o == null ? _options(g).add({...v}) : o.addAll(v));
  }

  Future<void> _save() async {
    setState(() => _busy = true);
    try {
      await widget.session.api.tool('menu_choices_set',
          {'itemId': widget.item.id, 'groups': _groups});
      if (!mounted) return;
      showInfo(context, 'Choices of ${widget.item.name} saved.');
      Navigator.pop(context);
    } catch (e) {
      if (!mounted) return;
      showError(context, e);
      setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => Column(children: [
        Expanded(
          child: ListView(padding: const EdgeInsets.all(12), children: [
            if (_groups.isEmpty)
              const Padding(
                  padding: EdgeInsets.all(24),
                  child: Text('Guests choose nothing for this dish yet.')),
            for (final g in _groups)
              Card(
                child: Column(children: [
                  ListTile(
                    title: Text(g.text('name'),
                        style: const TextStyle(fontWeight: FontWeight.w700)),
                    subtitle: Text(MenuChoice('', '', g.whole('min'),
                            g.whole('max')).rule),
                    onTap: () => _group(g),
                    trailing: IconButton(
                        tooltip: 'Remove ${g['name']}',
                        onPressed: () => setState(() => _groups.remove(g)),
                        icon: const Icon(Icons.delete)),
                  ),
                  for (final o in _options(g))
                    ListTile(
                      dense: true,
                      title: Text(o.text('name')),
                      subtitle: o.whole('pricePaise') == 0
                          ? null
                          : Text('+ ${formatPaise(o.whole('pricePaise'))}'),
                      onTap: () => _option(g, o),
                      trailing: IconButton(
                          tooltip: 'Remove ${o['name']}',
                          onPressed: () => setState(() => _options(g).remove(o)),
                          icon: const Icon(Icons.close)),
                    ),
                  TextButton(
                      onPressed: () => _option(g),
                      child: const Text('Add an option')),
                ]),
              ),
            OutlinedButton(
                onPressed: _group, child: const Text('Add a choice')),
          ]),
        ),
        _newButton('Save choices', _busy ? null : _save),
      ]);
}

// ----------------------------------------------------------- happy hours --
class HappyHoursScreen extends LivePage {
  const HappyHoursScreen({super.key, required super.session});
  @override
  State<HappyHoursScreen> createState() => _HappyHoursScreenState();
}

const _days = {
  '1': 'Mon', '2': 'Tue', '3': 'Wed', '4': 'Thu', '5': 'Fri', '6': 'Sat',
  '7': 'Sun',
};

class _HappyHoursScreenState extends LivePageState<HappyHoursScreen> {
  Future<void> _edit([Json? r]) async {
    final List<MenuItem> items;
    try {
      items = await widget.session.api.menuItems();
    } catch (e) {
      if (mounted) showError(context, e);
      return;
    }
    if (!mounted) return;
    final groups = {
      for (final i in items)
        if (i.category.isNotEmpty) i.category: i.category,
    };
    final done = await askForm<Json>(context,
        title: r == null ? 'New happy hour' : 'Happy hour',
        confirm: 'Save',
        note: 'It lowers the price of the dishes by itself. It is for every '
            'way of ordering.',
        fields: [
          Ask.text('name', 'Name', initial: r?['name'], hint: 'Evening snacks'),
          Ask.whole('percent', 'Percent off',
              initial: r == null ? null : r.whole('percentBp') ~/ 100),
          Ask.clock('startsAt', 'From', initial: r?['startsAt'] ?? '16:00'),
          Ask.clock('endsAt', 'Until', initial: r?['endsAt'] ?? '18:00'),
          Ask.many('days', 'Days', _days, initial: [
            for (final d in (r?['days'] as List?) ?? _days.keys.toList()) '$d',
          ]),
          Ask.many('categories', 'Only these parts of the menu (none: all)',
              groups,
              initial: [
                for (final c in r?['categories'] as List? ?? const [])
                  if (groups.containsKey(c)) c,
              ]),
          Ask.toggle('isActive', 'Switched on', initial: r?['isActive'] ?? true),
        ],
        save: (v) {
      final days = [for (final d in v['days'] as List) int.parse('$d')];
      if (days.isEmpty) throw 'Choose at least one day.';
      return tool('price_rule_save', {
        if (r != null) 'ruleId': r['id'],
        'name': v['name'],
        'percentBp': (v['percent'] as int) * 100,
        'startsAt': v['startsAt'],
        'endsAt': v['endsAt'],
        'days': days,
        'categories': v['categories'],
        // Single dishes can be set through the server only; keep them.
        'itemIds': r?['itemIds'] ?? const <String>[],
        'isActive': v['isActive'] ?? false,
      });
    });
    if (done != null) await reload();
  }

  @override
  Widget build(BuildContext context) => Column(children: [
        Expanded(
          child: LiveView<Json>(
            key: view,
            load: () => tool('price_rule_list'),
            builder: (context, data) => liveList(
                data.list('rules'),
                (_, r) => Card(
                      child: ListTile(
                        title: Text('${r['name']}: ${_percent(r.whole('percentBp'))} off'),
                        subtitle: Text([
                          '${r['startsAt']} to ${r['endsAt']}, '
                              '${(r['days'] as List).length == 7 ? 'every day' : [for (final d in r['days'] as List) _days['$d']].join(', ')}',
                          if ((r['categories'] as List).isNotEmpty)
                            (r['categories'] as List).join(', '),
                          if (!r.flag('isActive')) 'Switched off',
                        ].join('\n')),
                        onTap: () => _edit(r),
                        trailing: IconButton(
                            tooltip: 'Delete ${r['name']}',
                            onPressed: () async {
                              if (await sure('Delete ${r['name']}?', 'Delete')) {
                                await run(() => tool(
                                    'price_rule_delete', {'ruleId': r['id']}));
                              }
                            },
                            icon: const Icon(Icons.delete)),
                      ),
                    ),
                empty: 'No happy hours yet.'),
          ),
        ),
        _newButton('New happy hour', busy ? null : _edit),
      ]);
}

// --------------------------------------------------------------- coupons --
class CouponsScreen extends LivePage {
  const CouponsScreen({super.key, required super.session});
  @override
  State<CouponsScreen> createState() => _CouponsScreenState();
}

class _CouponsScreenState extends LivePageState<CouponsScreen> {
  Future<void> _edit([Json? c]) async {
    final done = await askForm<Json>(context,
        title: c == null ? 'New coupon' : 'Coupon ${c['code']}',
        confirm: 'Save',
        note: 'Fill in a percentage or an amount, not both.',
        fields: [
          Ask.text('code', 'Code', initial: c?['code'], hint: 'WELCOME10'),
          Ask.whole('percent', 'Percent off',
              optional: true,
              initial: c?['percentBp'] == null ? null : c!.whole('percentBp') ~/ 100),
          Ask.money('amountPaise', 'Or rupees off',
              optional: true, initial: c?['amountPaise']),
          Ask.money('maxDiscountPaise', 'At most rupees off',
              optional: true, initial: c?['maxDiscountPaise']),
          Ask.money('minOrderPaise', 'For orders from',
              optional: true,
              initial: c == null || c.whole('minOrderPaise') == 0
                  ? null
                  : c['minOrderPaise']),
          Ask.when('startsAt', 'From', optional: true, initial: c?['startsAt']),
          Ask.when('endsAt', 'Until', optional: true, initial: c?['endsAt']),
          Ask.whole('maxUses', 'How often in all (empty: no limit)',
              optional: true, initial: c?['maxUses']),
          Ask.whole('maxPerCustomer', 'How often per customer (empty: no limit)',
              optional: true, initial: c?['maxPerCustomer']),
          Ask.toggle('isActive', 'Switched on', initial: c?['isActive'] ?? true),
        ],
        save: (v) {
          final percent = v.remove('percent') as int?;
          return tool('coupon_save', {
            ...v,
            if (percent != null) 'percentBp': percent * 100,
            if (c != null) 'couponId': c['id'],
          });
        });
    if (done != null) await reload();
  }

  @override
  Widget build(BuildContext context) => Column(children: [
        Expanded(
          child: LiveView<Json>(
            key: view,
            load: () => tool('coupon_list'),
            builder: (context, data) => liveList(
                data.list('coupons'),
                (_, c) => Card(
                      child: ListTile(
                        title: Text('${c['code']}: '
                            '${c['percentBp'] != null ? _percent(c.whole('percentBp')) : formatPaise(c.whole('amountPaise'))} off'),
                        subtitle: Text([
                          'Used ${c.whole('uses')} times'
                              '${c['maxUses'] == null ? '' : ' of ${c['maxUses']}'}, '
                              '${formatPaise(c.whole('givenPaise'))} given',
                          if (c.whole('minOrderPaise') > 0)
                            'From ${formatPaise(c.whole('minOrderPaise'))}',
                          if (c['endsAt'] != null)
                            'Until ${formatWhen(c.maybe('endsAt'))}',
                          if (!c.flag('isActive')) 'Switched off',
                        ].join('\n')),
                        trailing: const Icon(Icons.edit),
                        onTap: () => _edit(c),
                      ),
                    ),
                empty: 'No coupons yet.'),
          ),
        ),
        _newButton('New coupon', busy ? null : _edit),
      ]);
}

// ---------------------------------------------------------------- points --
class PointsScreen extends StatefulWidget {
  const PointsScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<PointsScreen> createState() => _PointsScreenState();
}

class _PointsScreenState extends State<PointsScreen> {
  final _phone = TextEditingController();
  Json? _who;
  bool _busy = false;

  @override
  void dispose() {
    _phone.dispose();
    super.dispose();
  }

  Future<void> _find() async {
    if (_busy) return;
    setState(() => _busy = true);
    Json? who;
    try {
      who = await widget.session.api
          .tool('loyalty_get', {'phone': _phone.text.trim()});
    } catch (e) {
      if (mounted) showError(context, e);
    }
    if (mounted) {
      setState(() {
        _who = who;
        _busy = false;
      });
    }
  }

  Future<void> _change() async {
    final key = newUuid();
    final done = await askForm<Json>(context,
        title: 'Change the points',
        confirm: 'Save',
        fields: const [
          Ask.choice('way', 'What', {'add': 'Give points', 'take': 'Take points away'},
              initial: 'add'),
          Ask.whole('points', 'Points'),
          Ask.text('reason', 'Reason'),
        ],
        save: (v) => widget.session.api.tool('loyalty_adjust', {
              'customerId': _who!['customerId'],
              'points': (v['way'] == 'add' ? 1 : -1) * (v['points'] as int),
              'reason': v['reason'],
              'idempotencyKey': key,
            }));
    if (done != null) await _find();
  }

  @override
  Widget build(BuildContext context) {
    final who = _who, rules = who?.object('rules');
    return ListView(padding: const EdgeInsets.all(16), children: [
      TextField(
          controller: _phone,
          keyboardType: TextInputType.phone,
          onSubmitted: (_) => _find(),
          decoration: const InputDecoration(labelText: 'Customer phone')),
      const SizedBox(height: 12),
      FilledButton(
          onPressed: _busy ? null : _find, child: const Text('Show points')),
      if (who != null) ...[
        const SizedBox(height: 16),
        Text(who.text('name', 'Customer'),
            style: Theme.of(context).textTheme.titleMedium),
        Pair('Points', '${who.whole('points')}', bold: true),
        Pair('Worth', formatPaise(who.whole('worthPaise'))),
        Text('${rules!['pointsPer100']} points for every Rs.100. '
            'They can be used from ${rules['minPoints']} points.',
            style: const TextStyle(color: RuchiTokens.inkMuted)),
        if (widget.session.isOwner)
          TextButton(
              onPressed: _change, child: const Text('Change the points')),
        for (final e in who.list('entries'))
          Pair(
              '${e['orderNumber'] != null ? 'Order ${e['orderNumber']}' : e['reason'] ?? prettyState(e.text('kind'))}'
              ', ${formatWhen(e.maybe('at'))}',
              '${e.whole('points') > 0 ? '+' : ''}${e['points']}'),
      ],
    ]);
  }
}
