import 'package:flutter/material.dart';

import '../api/models.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';

/// Owner and manager menu for everything that is not today's orders.
class ManageScreen extends StatelessWidget {
  const ManageScreen({super.key, required this.session});
  final AppSession session;

  @override
  Widget build(BuildContext context) {
    Widget entry(IconData icon, String title, String subtitle, Widget page) =>
        Card(
          child: ListTile(
            leading: Icon(icon),
            title: Text(title),
            subtitle: Text(subtitle),
            trailing: const Icon(Icons.chevron_right),
            onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(
                builder: (_) => Scaffold(
                    appBar: AppBar(title: Text(title)),
                    body: SafeArea(child: page)))),
          ),
        );
    return ListView(padding: const EdgeInsets.all(12), children: [
      entry(Icons.group, 'Staff', 'Invite people, switch access off',
          StaffScreen(session: session)),
      if (session.isOwner) ...[
        entry(Icons.tune, 'Restaurant settings',
            'Order types, payment, delivery, modules',
            RestaurantSettingsScreen(session: session)),
        entry(Icons.receipt, 'GST details', 'GSTIN and invoice numbers',
            TaxScreen(session: session)),
        entry(Icons.history, 'Activity', 'Who changed what, and when',
            AuditScreen(session: session)),
      ],
    ]);
  }
}

class StaffScreen extends StatefulWidget {
  const StaffScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<StaffScreen> createState() => _StaffScreenState();
}

class _StaffScreenState extends State<StaffScreen> {
  final _view = GlobalKey<LiveViewState<List<StaffMember>>>();

  Future<void> _save(Future<void> Function() work) async {
    try {
      await work();
    } catch (e) {
      if (mounted) showError(context, e);
    }
    await _view.currentState?.refresh();
  }

  Future<void> _invite() async {
    final invite = await showDialog<StaffInvite>(
        context: context, builder: (_) => _InviteDialog(widget.session));
    if (invite == null || !mounted) return;
    await showDialog<void>(
      context: context,
      barrierDismissible: false,
      builder: (c) => AlertDialog(
        title: const Text('Give them this code'),
        content: Column(mainAxisSize: MainAxisSize.min, children: [
          SelectableText(invite.code,
              style:
                  const TextStyle(fontSize: 22, fontWeight: FontWeight.w700)),
          const SizedBox(height: 12),
          Text('It works only with ${invite.phone}, as '
              '${invite.role}, until ${formatWhen(invite.expiresAt)}. '
              'It is shown only now.'),
        ]),
        actions: [
          FilledButton(
              onPressed: () => Navigator.pop(c), child: const Text('Done')),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) => Column(children: [
        Expanded(
          child: LiveView<List<StaffMember>>(
            key: _view,
            load: widget.session.api.staffList,
            builder: (context, staff) => liveList(staff, _row),
          ),
        ),
        Padding(
          padding: const EdgeInsets.all(12),
          child: SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
                onPressed: _invite,
                icon: const Icon(Icons.person_add),
                label: const Text('Invite staff')),
          ),
        ),
      ]);

  Widget _row(BuildContext context, StaffMember m) {
    final canEdit = widget.session.isOwner;
    return Card(
      child: ListTile(
        title: Text(m.label),
        subtitle: Text([
          prettyState(m.role.name),
          if (m.displayName != null && m.phone != null) m.phone!,
          if (m.email != null) m.email!,
          if (!m.isActive) 'Access off',
        ].join(' • ')),
        onTap: !canEdit
            ? null
            : () async {
                final email = await showDialog<bool>(
                  context: context,
                  builder: (c) => SimpleDialog(title: Text(m.label), children: [
                    SimpleDialogOption(
                        onPressed: () => Navigator.pop(c, false),
                        child: const Text('Change name')),
                    SimpleDialogOption(
                        onPressed: () => Navigator.pop(c, true),
                        child: const Text('Change login email')),
                  ]),
                );
                if (email == null || !context.mounted) return;
                final text = await askText(context,
                    title: email ? 'Login email' : 'Name',
                    label: email ? 'Login codes go here' : 'Name shown to staff',
                    confirm: 'Save',
                    keyboard: email ? TextInputType.emailAddress : null,
                    initial: (email ? m.email : m.displayName) ?? '');
                if (text != null) {
                  await _save(() => widget.session.api.staffUpdate(
                      m.membershipId,
                      displayName: email ? null : text,
                      email: email ? text : null));
                }
              },
        trailing: canEdit && m.role != StaffRole.owner
            ? Switch(
                value: m.isActive,
                onChanged: (on) => _save(() => widget.session.api.staffUpdate(
                    m.membershipId,
                    status: on ? 'active' : 'suspended')),
              )
            : null,
      ),
    );
  }
}

class _InviteDialog extends StatefulWidget {
  const _InviteDialog(this.session);
  final AppSession session;
  @override
  State<_InviteDialog> createState() => _InviteDialogState();
}

class _InviteDialogState extends State<_InviteDialog> {
  final _phone = TextEditingController(text: '+91');
  String _role = 'cashier';
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _phone.dispose();
    super.dispose();
  }

  Future<void> _create() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final invite =
          await widget.session.api.staffInvite(_phone.text.trim(), _role);
      if (mounted) Navigator.pop(context, invite);
    } catch (e) {
      if (mounted) {
        setState(() {
          _busy = false;
          _error = errorText(e);
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: const Text('Invite staff'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            TextField(
              controller: _phone,
              keyboardType: TextInputType.phone,
              decoration:
                  InputDecoration(labelText: 'Mobile number', errorText: _error),
            ),
            const SizedBox(height: 16),
            DropdownButtonFormField<String>(
              initialValue: _role,
              decoration: const InputDecoration(labelText: 'Job'),
              items: [
                for (final r in const ['manager', 'cashier', 'chef', 'delivery'])
                  DropdownMenuItem(value: r, child: Text(prettyState(r))),
              ],
              onChanged: (v) => setState(() => _role = v ?? _role),
            ),
          ]),
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('Back')),
          FilledButton(
              onPressed: _busy ? null : _create,
              child: const Text('Create code')),
        ],
      );
}

/// Owner switches. Each change is saved at once against the version shown,
/// so two phones cannot silently overwrite each other.
class RestaurantSettingsScreen extends StatefulWidget {
  const RestaurantSettingsScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<RestaurantSettingsScreen> createState() =>
      _RestaurantSettingsScreenState();
}

class _RestaurantSettingsScreenState extends State<RestaurantSettingsScreen> {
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

  @override
  Widget build(BuildContext context) => LiveView<TenantConfig>(
      key: _view, load: _load, builder: (context, c) => _list(c));

  Widget _list(TenantConfig c) {
    final p = c.publicConfig;
    final delivery = (p['delivery'] as Map?) ?? const <String, dynamic>{};
    final modules = (p['modules'] as Map?) ?? const <String, dynamic>{};
    final gst = (p['gst'] as Map?) ?? const <String, dynamic>{};

    bool moduleOn(String key) {
      final v = modules[key];
      return v is Map ? v['enabled'] != false : v != false;
    }

    Widget toggle(String title, bool value, Json Function(bool) change,
            {String? note}) =>
        SwitchListTile(
          title: Text(title),
          subtitle: note == null ? null : Text(note),
          value: value,
          onChanged: _busy ? null : (v) => _save(c, change(v)),
        );

    // One switch per allowed value; the server refuses an empty list.
    List<Widget> choices(String key, String field, Map<String, String> labels) {
      final on = ((p[key] as List?) ?? labels.keys.toList())
          .whereType<String>()
          .toList();
      return [
        for (final e in labels.entries)
          toggle(
              e.value,
              on.contains(e.key),
              (v) => {
                    field: v
                        ? [...on, e.key]
                        : on.where((x) => x != e.key).toList(),
                  }),
      ];
    }

    Widget amount(String title, Object? paise, Json Function(int?) change,
        {bool optional = false}) {
      final value = paise is num ? paise.toInt() : null;
      return ListTile(
        title: Text(title),
        trailing: Text(value == null ? 'Not set' : formatPaise(value)),
        onTap: _busy
            ? null
            : () async {
                final text = await askText(context,
                    title: title,
                    label: optional
                        ? 'Rupees, or "off" to remove'
                        : 'Rupees',
                    confirm: 'Save',
                    initial: value == null
                        ? ''
                        : (value / 100)
                            .toStringAsFixed(value % 100 == 0 ? 0 : 2));
                if (text == null) return;
                final off = optional && text.toLowerCase() == 'off';
                final next = off ? null : parseRupees(text);
                if (next == null && !off) {
                  if (mounted) showInfo(context, 'Enter a valid amount.');
                  return;
                }
                await _save(c, change(next));
              },
      );
    }

    Widget minutes(String title, String key, String field, int fallback) {
      final value = p[key] is num ? (p[key] as num).toInt() : fallback;
      return ListTile(
        title: Text(title),
        trailing: Text('$value min'),
        onTap: _busy
            ? null
            : () async {
                final text = await askText(context,
                    title: title,
                    label: 'Minutes',
                    confirm: 'Save',
                    keyboard: TextInputType.number,
                    initial: '$value');
                if (text == null) return;
                final next = int.tryParse(text);
                if (next == null) {
                  if (mounted) showInfo(context, 'Enter whole minutes.');
                  return;
                }
                await _save(c, {field: next});
              },
      );
    }

    Widget heading(String text) => Padding(
        padding: const EdgeInsets.fromLTRB(16, 20, 16, 4),
        child: Text(text, style: Theme.of(context).textTheme.titleMedium));

    final pincodes =
        ((delivery['service_pincodes'] as List?) ?? const <Object>[]).join(', ');
    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      children: [
        heading('Switched on'),
        toggle('Web ordering', moduleOn('web_ordering'),
            (v) => {'modules': {'web_ordering': v}},
            note: 'Off: customers can see the menu but not order'),
        toggle('Phone and walk-in orders', moduleOn('manual_orders'),
            (v) => {'modules': {'manual_orders': v}}),
        toggle('Scheduled orders', moduleOn('scheduled_orders'),
            (v) => {'modules': {'scheduled_orders': v}}),
        toggle('Only take web orders in opening hours',
            p['enforce_session_hours'] == true,
            (v) => {'enforceSessionHours': v}),
        heading('Order types'),
        ...choices('order_types', 'orderTypes',
            const {'delivery': 'Delivery', 'takeaway': 'Takeaway'}),
        heading('Payment'),
        ...choices('payment_methods', 'paymentMethods', const {
          'cash_on_delivery': 'Cash on delivery',
          'upi_on_delivery': 'UPI on delivery',
          'pay_at_counter': 'Pay at counter',
        }),
        toggle('Charge GST', gst['enabled'] != false,
            (v) => {'gst': {'enabled': v}},
            note: 'Ask your accountant before changing this'),
        heading('Delivery'),
        amount('Minimum order', p['minimum_order_paise'],
            (v) => {'minimumOrderPaise': v}),
        amount('Delivery charge', delivery['flat_charge_paise'],
            (v) => {'delivery': {'flatChargePaise': v}}),
        amount('Free delivery above', delivery['free_above_paise'],
            (v) => {'delivery': {'freeAbovePaise': v}},
            optional: true),
        ListTile(
          title: const Text('Delivery pincodes'),
          subtitle: Text(pincodes.isEmpty ? 'Not set' : pincodes),
          onTap: _busy
              ? null
              : () async {
                  final text = await askText(context,
                      title: 'Delivery pincodes',
                      label: 'Separate with commas',
                      confirm: 'Save',
                      initial: pincodes);
                  if (text == null) return;
                  await _save(c, {
                    'delivery': {
                      'servicePincodes': text
                          .split(RegExp(r'[,\s]+'))
                          .where((x) => x.isNotEmpty)
                          .toList(),
                    },
                  });
                },
        ),
        heading('Timing'),
        minutes('Cooking time', 'prep_minutes', 'prepMinutes', 20),
        minutes('Customers can cancel for', 'cancel_window_minutes',
            'cancelWindowMinutes', 10),
        minutes(
            'Send scheduled orders to the kitchen before the slot',
            'scheduled_release_lead_minutes',
            'scheduledReleaseLeadMinutes',
            p['prep_minutes'] is num ? (p['prep_minutes'] as num).toInt() : 30),
        const SizedBox(height: 24),
      ],
    );
  }
}

class TaxScreen extends StatefulWidget {
  const TaxScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<TaxScreen> createState() => _TaxScreenState();
}

class _TaxScreenState extends State<TaxScreen> {
  final _view = GlobalKey<LiveViewState<List<BranchTax>>>();

  @override
  Widget build(BuildContext context) => LiveView<List<BranchTax>>(
        key: _view,
        load: widget.session.api.branchTaxList,
        builder: (context, branches) => liveList(
          branches,
          (context, b) => Card(
            child: ListTile(
              title: Text(b.branchName),
              subtitle: Text(b.gstin == null
                  ? 'Not filled in. Orders get a plain bill with no '
                      'invoice number.'
                  : '${b.legalName}\nGSTIN ${b.gstin}\n'
                      'Invoices start with ${b.invoicePrefix}/'),
              trailing: const Icon(Icons.edit),
              onTap: () async {
                final saved = await showDialog<bool>(
                    context: context,
                    builder: (_) => _TaxDialog(widget.session, b));
                if (saved ?? false) await _view.currentState?.refresh();
              },
            ),
          ),
        ),
      );
}

class _TaxDialog extends StatefulWidget {
  const _TaxDialog(this.session, this.branch);
  final AppSession session;
  final BranchTax branch;
  @override
  State<_TaxDialog> createState() => _TaxDialogState();
}

class _TaxDialogState extends State<_TaxDialog> {
  late final _name = TextEditingController(text: widget.branch.legalName);
  late final _address = TextEditingController(text: widget.branch.address);
  late final _gstin = TextEditingController(text: widget.branch.gstin);
  late final _prefix = TextEditingController(text: widget.branch.invoicePrefix);
  late String _scheme = widget.branch.scheme;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    for (final c in [_name, _address, _gstin, _prefix]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _save() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.session.api.branchTaxSet({
        'branchId': widget.branch.branchId,
        'legalName': _name.text.trim(),
        'address': _address.text.trim(),
        'gstin': _gstin.text.trim(),
        'scheme': _scheme,
        'invoicePrefix': _prefix.text.trim(),
      });
      if (mounted) Navigator.pop(context, true);
    } catch (e) {
      if (mounted) {
        setState(() {
          _busy = false;
          _error = errorText(e);
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    Widget field(TextEditingController c, String label, {String? help}) =>
        Padding(
          padding: const EdgeInsets.only(bottom: 12),
          child: TextField(
              controller: c,
              decoration: InputDecoration(labelText: label, helperText: help)),
        );
    return AlertDialog(
      title: Text('GST details, ${widget.branch.branchName}'),
      content: SingleChildScrollView(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          field(_name, 'Legal name'),
          field(_address, 'Address on the invoice'),
          field(_gstin, 'GSTIN'),
          field(_prefix, 'Invoice prefix', help: '1 to 3 letters or digits'),
          DropdownButtonFormField<String>(
            initialValue: _scheme,
            decoration: const InputDecoration(labelText: 'Scheme'),
            items: const [
              DropdownMenuItem(value: 'regular', child: Text('Regular')),
              DropdownMenuItem(value: 'composition', child: Text('Composition')),
            ],
            onChanged: (v) => setState(() => _scheme = v ?? _scheme),
          ),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: Text(_error!,
                  style: const TextStyle(color: RuchiTokens.danger)),
            ),
        ]),
      ),
      actions: [
        TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('Back')),
        FilledButton(
            onPressed: _busy ? null : _save, child: const Text('Save')),
      ],
    );
  }
}

class AuditScreen extends StatefulWidget {
  const AuditScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<AuditScreen> createState() => _AuditScreenState();
}

class _AuditScreenState extends State<AuditScreen> {
  List<AuditEntry> _older = const [];
  String? _cursor;
  bool _busy = false;

  Future<List<AuditEntry>> _load() async {
    final page = await widget.session.api.auditList();
    _older = const [];
    _cursor = page.nextCursor;
    return page.entries;
  }

  Future<void> _more() async {
    setState(() => _busy = true);
    try {
      final page = await widget.session.api.auditList(cursor: _cursor);
      _older = [..._older, ...page.entries];
      _cursor = page.nextCursor;
    } catch (e) {
      if (mounted) showError(context, e);
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) => LiveView<List<AuditEntry>>(
        load: _load,
        builder: (context, first) {
          final all = [...first, ..._older];
          return ListView.builder(
            physics: const AlwaysScrollableScrollPhysics(),
            itemCount: all.length + 1,
            itemBuilder: (context, i) {
              if (i == all.length) {
                return _cursor == null
                    ? const Padding(
                        padding: EdgeInsets.all(24),
                        child: Text('No older activity.',
                            textAlign: TextAlign.center))
                    : TextButton(
                        onPressed: _busy ? null : _more,
                        child: const Text('Show older'));
              }
              final e = all[i];
              return ExpansionTile(
                title: Text(prettyState(e.action.replaceAll('.', ' '))),
                subtitle: Text('${formatWhen(e.at)} • '
                    '${e.actorName ?? prettyState(e.actorRole ?? 'system')}'),
                childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
                expandedCrossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  for (final d in e.detail.entries)
                    if (d.value != null) Text('${d.key}: ${d.value}'),
                ],
              );
            },
          );
        },
      );
}
