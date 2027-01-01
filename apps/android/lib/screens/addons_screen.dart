// The owner switches the add-ons on and off here. Each one is off until then
// and its buttons do not exist while it is off. See docs/add-ons.md.
import 'package:flutter/material.dart';

import '../api/models.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import '../widgets/ops.dart';

class AddOnsScreen extends StatefulWidget {
  const AddOnsScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<AddOnsScreen> createState() => _AddOnsScreenState();
}

/// (module, name, what it does)
const addOnGroups = {
  'Tables': [
    ('dine_in', 'Orders at the table',
        'Food in rounds on one bill, split bills, QR code on the table'),
  ],
  'Counter and kitchen': [
    ('discounts', 'Discounts',
        'With a reason. Big ones need a code from the manager or owner'),
    ('upi_qr', 'UPI QR with the amount',
        'The customer scans and pays exactly the bill'),
    ('day_close', 'Cash drawer and day close',
        'Count the cash at the start and the end, see what is missing'),
    ('kitchen_display', 'Kitchen timers and sound',
        'A clock on every ticket, and a sound for a new one'),
    ('pause_orders', 'Pause online orders',
        'Stop web and chat orders for a while when it is too busy'),
  ],
  'Menu and regular guests': [
    ('menu_import', 'Menu from a spreadsheet',
        'In the web shop: sign in as the owner and open "Menu file"'),
    ('menu_choices', 'Required choices',
        '"Choose 1 curry". Set them in the Menu tab'),
    ('price_rules', 'Happy hours', 'Lower prices at set times'),
    ('coupons', 'Coupons', 'Codes that take something off'),
    ('loyalty', 'Points for regular guests',
        'Collected by phone number, used on a later bill'),
  ],
};

class _AddOnsScreenState extends State<AddOnsScreen> {
  final _view = GlobalKey<LiveViewState<TenantConfig>>();
  bool _busy = false;

  Future<TenantConfig> _load() async {
    final config = await widget.session.api.getTenantConfig();
    widget.session.setTenantConfig(config);
    return config;
  }

  Future<void> _save(TenantConfig c, Json changes) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await widget.session.api.configUpdate(c.configVersion, changes);
    } catch (e) {
      if (mounted) showError(context, e);
    }
    await _view.currentState?.refresh();
    if (mounted) setState(() => _busy = false);
  }

  /// Opens a form with the settings of one add-on.
  Widget _settings(TenantConfig c, String text, String section,
          List<Ask> fields, {String? note, Json Function(Json)? change}) =>
      ListTile(
        contentPadding: const EdgeInsets.only(left: 32, right: 16),
        title: Text(text),
        trailing: const Icon(Icons.edit),
        onTap: _busy
            ? null
            : () async {
                final done = await askForm<Json>(context,
                    title: 'Settings',
                    confirm: 'Save',
                    note: note,
                    fields: fields,
                    save: (v) async {
                  await widget.session.api.configUpdate(c.configVersion,
                      {section: change == null ? v : change(v)});
                  return v;
                });
                if (done != null) await _view.currentState?.refresh();
              },
      );

  List<Widget> _more(TenantConfig c, String module) {
    int whole(String section, String key, int fallback) =>
        (c.section(section)[key] as num?)?.toInt() ?? fallback;
    switch (module) {
      case 'dine_in':
        final d = c.section('dine_in');
        final url = d['shop_url'] as String?;
        return [
          SwitchListTile(
            contentPadding: const EdgeInsets.only(left: 32, right: 16),
            title: const Text('Guests order with the QR code'),
            subtitle: const Text('Staff accept each order before it is cooked'),
            value: d['guest_orders'] == true,
            onChanged: _busy
                ? null
                : (v) => _save(c, {'dineIn': {'guestOrders': v}}),
          ),
          _settings(c, 'Web shop address: ${url ?? 'not set'}', 'dineIn', [
            Ask.text('shopUrl', 'Address',
                initial: url, optional: true, hint: 'https://order.example.com'),
          ],
              note: 'The QR codes on the tables open this address.',
              change: (v) => {'shopUrl': v['shopUrl']}),
        ];
      case 'discounts':
        final m = whole('discounts', 'manager_max_percent', 10);
        final k = whole('discounts', 'cashier_max_percent', 0);
        return [
          _settings(c, 'Without a code: manager $m%, cashier $k%', 'discounts', [
            Ask.whole('managerMaxPercent', 'Manager, at most percent', initial: m),
            Ask.whole('cashierMaxPercent', 'Cashier, at most percent', initial: k),
          ]),
        ];
      case 'upi_qr':
        final id = c.section('upi')['id'] as String?;
        return [
          _settings(c, 'UPI id: ${id ?? 'not set, so no code is shown'}', 'upi', [
            Ask.text('id', 'UPI id', initial: id, optional: true,
                hint: 'name@bank'),
            Ask.text('payeeName', 'Name that guests see', optional: true,
                initial: c.section('upi')['payee_name']),
          ],
              note: 'The money goes straight to this UPI id. Check it twice and '
                  'pay yourself Rs.1 first.',
              change: (v) => {
                    'id': v['id'],
                    if (v['payeeName'] != null) 'payeeName': v['payeeName'],
                  }),
        ];
      case 'kitchen_display':
        final w = whole('kitchen', 'warn_minutes', 10);
        final l = whole('kitchen', 'late_minutes', 20);
        final sound = c.section('kitchen')['sound'] != false;
        return [
          _settings(c, 'Amber after $w min, red after $l min'
              '${sound ? '' : ', no sound'}', 'kitchen', [
            Ask.whole('warnMinutes', 'Amber after minutes', initial: w),
            Ask.whole('lateMinutes', 'Red after minutes', initial: l),
            Ask.toggle('sound', 'Sound for a new ticket', initial: sound),
          ]),
        ];
      case 'loyalty':
        final per = whole('loyalty', 'points_per_100', 5);
        final worth = whole('loyalty', 'point_paise', 50);
        final min = whole('loyalty', 'min_points', 50);
        final max = whole('loyalty', 'max_percent', 50);
        return [
          _settings(c, '$per points per Rs.100, a point is worth '
              '${formatPaise(worth)}', 'loyalty', [
            Ask.whole('pointsPer100', 'Points for every Rs.100', initial: per),
            Ask.money('pointPaise', 'A point is worth', initial: worth),
            Ask.whole('minPoints', 'Can be used from points', initial: min),
            Ask.whole('maxPercent', 'Pays at most percent of a bill', initial: max),
          ]),
        ];
    }
    return const [];
  }

  @override
  Widget build(BuildContext context) => LiveView<TenantConfig>(
        key: _view,
        load: _load,
        builder: (context, c) => ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.only(bottom: 24),
          children: [
            const Padding(
              padding: EdgeInsets.fromLTRB(16, 16, 16, 0),
              child: Text('Switch on only what this restaurant needs. Switching '
                  'one off hides it and keeps what was saved.',
                  style: TextStyle(color: RuchiTokens.inkMuted)),
            ),
            for (final g in addOnGroups.entries) ...[
              Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  child: sectionTitle(context, g.key)),
              for (final (module, name, what) in g.value) ...[
                SwitchListTile(
                  title: Text(name),
                  subtitle: Text(what),
                  value: c.moduleOn(module),
                  onChanged: _busy
                      ? null
                      : (v) => _save(c, {'modules': {module: v}}),
                ),
                if (c.moduleOn(module)) ..._more(c, module),
              ],
            ],
          ],
        ),
      );
}
