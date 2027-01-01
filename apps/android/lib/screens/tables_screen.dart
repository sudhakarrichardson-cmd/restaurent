// Dine-in: what every table has ordered, more food, and the bill. One bill
// can have several rounds of dishes, and one table several bills.
import 'dart:async';

import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../platform/device.dart';
import '../printer/receipts.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import '../widgets/dishes.dart';
import '../widgets/extras.dart';
import '../widgets/ops.dart';
import '../widgets/qr_view.dart';
import 'cashier_screen.dart' show printBill;

bool _runs(AppSession s) =>
    s.role == StaffRole.owner || s.role == StaffRole.manager;

/// Every table at a glance. Rings when guests ask for something at their
/// table, and when food is ready to be brought.
class TableBoardScreen extends LivePage {
  const TableBoardScreen({super.key, required super.session});
  @override
  State<TableBoardScreen> createState() => _TableBoardScreenState();
}

class _TableBoardScreenState extends LivePageState<TableBoardScreen> {
  Set<String>? _known;

  void _onData(Json data) {
    final now = <String>{
      for (final t in data.list('tables')) ...[
        for (final r in t.list('requests')) r.text('ticketId'),
        for (final b in t.list('bills'))
          for (var i = 1; i <= b.whole('ready'); i++) '${b['orderId']} $i',
      ],
    };
    if (_known != null && now.difference(_known!).isNotEmpty) Device.chime();
    _known = now;
  }

  Future<void> _open(Json t) async {
    await openPage<void>(context, 'Table ${t['name']}',
        TableScreen(session: widget.session, tableId: t.text('id')));
    await reload();
  }

  Widget _card(Json t) {
    final bills = t.list('bills'), requests = t.list('requests');
    final ready = bills.fold(0, (a, b) => a + b.whole('ready'));
    final toPay = bills.any((b) => b.flag('billed'));
    final color = requests.isNotEmpty
        ? RuchiTokens.info
        : ready > 0
            ? RuchiTokens.success
            : toPay
                ? RuchiTokens.warning
                : bills.isNotEmpty
                    ? RuchiTokens.primary
                    : RuchiTokens.border;
    final lines = [
      if (requests.isNotEmpty) 'Guests want to order',
      if (ready > 0) 'Food is ready to bring',
      if (bills.isEmpty && requests.isEmpty) 'Free, ${t['seats']} seats',
      for (final b in bills)
        b.flag('billed')
            ? 'Bill made, ${formatPaise(b.whole('collectAmountPaise'))} to pay'
            : '${b['dishes']} ${b['dishes'] == 1 ? 'dish' : 'dishes'}, ${formatPaise(b.whole('totalPaise'))}',
    ];
    return Card(
      shape: RoundedRectangleBorder(
          side: BorderSide(color: color, width: 2),
          borderRadius: BorderRadius.circular(12)),
      child: ListTile(
        title: Text('Table ${t['name']}',
            style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
        subtitle: Text(lines.join('\n')),
        trailing: const Icon(Icons.chevron_right),
        onTap: () => _open(t),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => LiveView<Json>(
        key: view,
        tick: widget.session.tick,
        load: () => tool('table_board'),
        onData: _onData,
        builder: (context, data) => liveList<Json>(
            [
              ...data.list('tables'),
              for (final b in data.list('otherBills')) {...b, 'other': true},
            ],
            (_, t) => t.flag('other')
                ? Card(
                    child: ListTile(
                    title: Text('Order ${t['orderNumber']}'),
                    subtitle: Text('Its table is switched off. '
                        '${formatPaise(t.whole('collectAmountPaise'))} to pay'),
                    onTap: () async {
                      await openPage<void>(
                          context,
                          'Order ${t['orderNumber']}',
                          TableScreen(
                              session: widget.session,
                              orderId: t.text('orderId')));
                      await reload();
                    },
                  ))
                : _card(t),
            empty: 'No tables yet. The owner or manager adds them under '
                'Manage, "Set up tables".'),
      );
}

/// One table: what guests ask for, and its bills.
class TableScreen extends LivePage {
  const TableScreen(
      {super.key, required super.session, this.tableId, this.orderId});
  final String? tableId, orderId;
  @override
  State<TableScreen> createState() => _TableScreenState();
}

class _TableScreenState extends LivePageState<TableScreen> {
  List<Json> _tables = const [];

  /// {table, bills}: each bill in full.
  Future<Json> _load() async {
    final board = await tool('table_board');
    _tables = board.list('tables');
    final table = _tables
        .where((t) => t['id'] == widget.tableId)
        .firstOrNull;
    final ids = widget.orderId != null
        ? [widget.orderId]
        : [for (final b in table?.list('bills') ?? const <Json>[]) b['orderId']];
    return {
      'table': table ?? const <String, dynamic>{},
      'bills': await Future.wait(
          [for (final id in ids) tool('table_bill_get', {'orderId': id})]),
    };
  }

  Future<void> _order({Json? bill, bool newBill = false}) async {
    final sent = await openPage<bool>(
        context,
        'Dishes for table ${bill?['tableName'] ?? _name}',
        TableOrderScreen(
            session: widget.session,
            tableId: bill?.text('tableId') ?? widget.tableId!,
            orderId: bill?.text('orderId'),
            newBill: newBill));
    if (sent == true && mounted) {
      showInfo(context, 'Sent to the kitchen.');
      unawaited(widget.session.kotPrinter.poll());
    }
    await reload();
  }

  String get _name =>
      _tables
          .where((t) => t['id'] == widget.tableId)
          .firstOrNull
          ?.text('name') ??
      '';

  Future<void> _answer(Json r, bool accept, List<Json> bills) async {
    String? reason, orderId;
    if (!accept) {
      reason = await askText(context,
          title: 'Refuse this order?',
          label: 'Reason (the guests see this)',
          confirm: 'Refuse');
      if (reason == null) return;
    } else {
      final open = bills.where((b) => b['billedAt'] == null).toList();
      if (open.length > 1) {
        orderId = await _pick('On which bill?', {
          for (final b in open) b.text('orderId'): _billName(b),
        });
        if (orderId == null) return;
      }
    }
    await run(
        () => tool('table_request_answer', {
              'ticketId': r['ticketId'],
              'accept': accept,
              if (reason != null) 'reason': reason,
              if (orderId != null) 'orderId': orderId,
            }),
        done: accept ? 'Sent to the kitchen.' : 'The guests are told.');
    if (accept) unawaited(widget.session.kotPrinter.poll());
  }

  String _billName(Json b) =>
      'Bill ${b['orderNumber']}, ${formatPaise(b.whole('totalPaise'))}';

  Future<String?> _pick(String title, Map<String, String> options) =>
      showDialog<String>(
        context: context,
        builder: (c) => SimpleDialog(title: Text(title), children: [
          for (final e in options.entries)
            SimpleDialogOption(
                onPressed: () => Navigator.pop(c, e.key),
                child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 8),
                    child:
                        Text(e.value, style: const TextStyle(fontSize: 17)))),
        ]),
      );

  Future<void> _takeOff(Json bill, Json item) async {
    final qty = item.whole('qty');
    await askForm<Json>(context,
        title: 'Take off ${item['name']}?',
        confirm: 'Take off',
        note: 'The kitchen is told if it has not finished the dish.',
        fields: [
          if (qty > 1) Ask.whole('qty', 'How many of $qty', initial: qty),
          const Ask.text('reason', 'Reason'),
        ],
        save: (v) => tool('table_item_void', {
              'orderItemId': item['orderItemId'],
              ...v,
            }));
    await reload();
  }

  Future<void> _move(Json bill) async {
    final to = await _pick('Move to which table?', {
      for (final t in _tables)
        if (t['id'] != bill['tableId']) t.text('id'): 'Table ${t['name']}',
    });
    if (to == null) return;
    await run(
        () => tool('table_move', {'orderId': bill['orderId'], 'tableId': to}),
        done: 'Moved.');
  }

  Future<void> _split(Json bill) async {
    final items = await showDialog<List<Json>>(
        context: context, builder: (_) => _SplitDialog(bill));
    if (items == null || items.isEmpty) return;
    await run(
        () => tool('table_split', {'orderId': bill['orderId'], 'items': items}),
        done: 'There are two bills now.');
  }

  Future<void> _cancel(Json bill) async {
    final reason = await askText(context,
        title: 'Cancel bill ${bill['orderNumber']}?',
        label: 'Reason',
        confirm: 'Cancel the bill');
    if (reason == null) return;
    await run(
        () => tool(
            'table_cancel', {'orderId': bill['orderId'], 'reason': reason}),
        done: 'Bill cancelled.');
  }

  Future<void> _makeBill(Json bill) async {
    final made = await openPage<Json>(
        context,
        'Bill ${bill['orderNumber']}',
        TableBillScreen(session: widget.session, bill: bill));
    await reload();
    if (made != null && mounted) {
      await printBill(context, widget.session, QueueOrder.fromJson(made));
    }
  }

  /// All that is left, or a part: guests who share pay one after another.
  Future<void> _pay(Json bill, {bool part = false}) async {
    var amount = bill.whole('collectAmountPaise');
    if (part) {
      final given = await askForm<Json>(context,
          title: 'Part of ${formatPaise(amount)}',
          confirm: 'Next',
          note: 'Fill in how many people share what is left, or an amount.',
          fields: const [
            Ask.whole('people', 'People who share it equally', optional: true),
            Ask.money('amount', 'Or an amount', optional: true),
          ],
          save: (v) async {
        final n = v['people'] as int?, a = v['amount'] as int?;
        if ((n == null) == (a == null)) throw 'Fill in one of the two.';
        if (n != null && (n < 1 || n > 50)) throw 'That is not 1 to 50 people.';
        if (a != null && (a < 1 || a > amount)) {
          throw 'At most ${formatPaise(amount)} is left.';
        }
        return v;
      });
      if (given == null || !mounted) return;
      final people = given['people'] as int?;
      // Rounded up to a rupee; the last person pays the rest.
      amount = given['amount'] as int? ??
          ((amount + people! - 1) ~/ people + 99) ~/ 100 * 100;
      if (amount > bill.whole('collectAmountPaise')) {
        amount = bill.whole('collectAmountPaise');
      }
    }
    final method = await askPaymentMethod(
        context, widget.session, amount, 'Order ${bill['orderNumber']}');
    if (method == null) return;
    final last = amount == bill.whole('collectAmountPaise');
    final ok = await run(
        () => widget.session.api
            .paymentRecord(bill.text('orderId'), amount, method),
        done: last
            ? 'Paid. Bill ${bill['orderNumber']} is closed.'
            : '${formatPaise(amount)} taken.');
    if (ok && last && widget.orderId != null && mounted) Navigator.pop(context);
  }

  Widget _request(Json r, List<Json> bills) => Card(
        color: const Color(0xFFE0EAFF),
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('Guests want to order${r['name'] == null ? '' : ' (${r['name']})'}',
                style: const TextStyle(fontWeight: FontWeight.w700)),
            Text(formatWhen(r.maybe('at'))),
            for (final i in r.list('items'))
              Text('${i['qty']} × ${i['name']}'
                  '${i['variantName'] == null ? '' : ' (${i['variantName']})'}'
                  '${(i['addons'] as List? ?? const []).isEmpty ? '' : ' + ${(i['addons'] as List).join(', ')}'}'
                  '${i['note'] == null ? '' : '\n    Note: ${i['note']}'}'),
            if (r['note'] != null) Text('Note: ${r['note']}'),
            const SizedBox(height: 8),
            Row(children: [
              Expanded(
                  child: FilledButton(
                      onPressed: busy ? null : () => _answer(r, true, bills),
                      child: const Text('Accept'))),
              const SizedBox(width: 8),
              Expanded(
                  child: OutlinedButton(
                      style: OutlinedButton.styleFrom(
                          foregroundColor: RuchiTokens.danger,
                          minimumSize: const Size(0, kTarget)),
                      onPressed: busy ? null : () => _answer(r, false, bills),
                      child: const Text('Refuse'))),
            ]),
          ]),
        ),
      );

  Widget _bill(Json b) {
    final billed = b['billedAt'] != null;
    final rounds = <String, List<Json>>{};
    for (final i in b.list('items')) {
      (rounds[i.text('ticketId')] ??= []).add(i);
    }
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Expanded(
                child: Text('Bill ${b['orderNumber']}',
                    style: const TextStyle(
                        fontSize: 18, fontWeight: FontWeight.w700))),
            if (b['guests'] != null) Text('${b['guests']} guests'),
            PopupMenuButton<VoidCallback>(
              tooltip: 'More for bill ${b['orderNumber']}',
              enabled: !busy,
              onSelected: (work) => work(),
              itemBuilder: (_) => [
                if (!billed)
                  PopupMenuItem(
                      value: () => _split(b),
                      child: const Text('Split off some dishes')),
                if (b['tableId'] != null)
                  PopupMenuItem(
                      value: () => _move(b),
                      child: const Text('Move to another table')),
                if (_runs(widget.session))
                  PopupMenuItem(
                      value: () => _cancel(b),
                      child: const Text('Cancel the bill')),
              ],
            ),
          ]),
          for (final items in rounds.values) ...[
            Row(children: [
              Expanded(
                  child: Text('Round ${items.first['round']}',
                      style: const TextStyle(color: RuchiTokens.inkMuted))),
              if (items.first['ticketState'] == 'ready')
                FilledButton.tonal(
                    onPressed: busy
                        ? null
                        : () => run(() => tool('table_ticket_served',
                            {'ticketId': items.first['ticketId']})),
                    child: const Text('Served'))
              else
                StatusChip(items.first.text('ticketState', 'accepted')),
            ]),
            for (final i in items)
              ListTile(
                contentPadding: EdgeInsets.zero,
                dense: true,
                title: Text('${i['qty']} × ${i['name']}'
                    '${i['variantName'] == null ? '' : ' (${i['variantName']})'}'
                    '${i.list('addons').isEmpty ? '' : ' + ${i.list('addons').map((a) => a['name']).join(', ')}'}'),
                subtitle: i['note'] == null ? null : Text('Note: ${i['note']}'),
                trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                  Text(formatPaise(i.whole('unitPricePaise') * i.whole('qty'))),
                  if (!billed)
                    IconButton(
                        tooltip: 'Take off ${i['name']}',
                        onPressed: busy ? null : () => _takeOff(b, i),
                        icon: const Icon(Icons.close)),
                ]),
              ),
          ],
          for (final v in b.list('voids'))
            Text('Taken off: ${v['qty']} × ${v['name']} (${v['reason']})',
                style: const TextStyle(color: RuchiTokens.inkMuted)),
          const Divider(),
          if (billed && b['quote'] is Map)
            QuoteLines(b.object('quote'))
          else
            Pair('Total so far', formatPaise(b.whole('totalPaise')), bold: true),
          for (final p in b.list('payments'))
            Pair('Paid by ${p['method'] == 'upi' ? 'UPI' : p['method']}',
                formatPaise(p.whole('amountPaise'))),
          if (b.list('payments').isNotEmpty)
            Pair('Left to pay', formatPaise(b.whole('collectAmountPaise')),
                bold: true),
          const SizedBox(height: 8),
          if (!billed)
            Row(children: [
              Expanded(
                  child: FilledButton(
                      onPressed: busy ? null : () => _order(bill: b),
                      child: const Text('Add dishes'))),
              const SizedBox(width: 8),
              Expanded(
                  child: OutlinedButton(
                      style: OutlinedButton.styleFrom(
                          minimumSize: const Size(0, kTarget)),
                      onPressed: busy ? null : () => _makeBill(b),
                      child: const Text('Make the bill'))),
            ])
          else ...[
            FilledButton(
                style: FilledButton.styleFrom(
                    minimumSize: const Size.fromHeight(kTarget)),
                onPressed: busy ? null : () => _pay(b),
                child: Text(
                    'Take ${formatPaise(b.whole('collectAmountPaise'))}')),
            Row(children: [
              Expanded(
                  child: TextButton(
                      onPressed: busy ? null : () => _pay(b, part: true),
                      child: const Text('Take a part'))),
              Expanded(
                  child: TextButton(
                      onPressed: () => printBill(
                          context, widget.session, QueueOrder.fromJson(b)),
                      child: const Text('Print bill'))),
            ]),
          ],
        ]),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => LiveView<Json>(
        key: view,
        tick: widget.session.tick,
        load: _load,
        builder: (context, data) {
          final table = data.object('table'), bills = data.list('bills');
          return ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.all(12),
            children: [
              for (final r in table.list('requests')) _request(r, bills),
              for (final b in bills) _bill(b),
              if (bills.isEmpty)
                const Padding(
                    padding: EdgeInsets.all(24),
                    child: Text('Nobody has ordered here yet.',
                        textAlign: TextAlign.center)),
              if (widget.tableId != null && table.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: bills.isEmpty
                      ? FilledButton(
                          onPressed: busy ? null : _order,
                          child: const Text('Take an order'))
                      : OutlinedButton(
                          onPressed:
                              busy ? null : () => _order(newBill: true),
                          child: const Text('New bill at this table')),
                ),
              if (table.isNotEmpty)
                TextButton.icon(
                    onPressed: () =>
                        showTableCode(context, widget.session, table),
                    icon: const Icon(Icons.qr_code_2),
                    label: const Text('QR code of this table')),
            ],
          );
        },
      );
}

class _SplitDialog extends StatefulWidget {
  const _SplitDialog(this.bill);
  final Json bill;
  @override
  State<_SplitDialog> createState() => _SplitDialogState();
}

class _SplitDialogState extends State<_SplitDialog> {
  final Map<String, int> _take = {};

  @override
  Widget build(BuildContext context) {
    final items = widget.bill.list('items');
    final all = items
        .every((i) => _take[i['orderItemId']] == i.whole('qty'));
    final none = _take.values.every((n) => n == 0);
    return AlertDialog(
      title: const Text('Which dishes go on a new bill?'),
      content: SingleChildScrollView(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          for (final i in items)
            Row(children: [
              Expanded(child: Text('${i['name']} (${i['qty']})')),
              IconButton(
                  tooltip: 'One less ${i['name']}',
                  onPressed: (_take[i['orderItemId']] ?? 0) == 0
                      ? null
                      : () => setState(() => _take[i.text('orderItemId')] =
                          _take[i['orderItemId']]! - 1),
                  icon: const Icon(Icons.remove_circle_outline)),
              Text('${_take[i['orderItemId']] ?? 0}'),
              IconButton(
                  tooltip: 'One more ${i['name']}',
                  onPressed: (_take[i['orderItemId']] ?? 0) >= i.whole('qty')
                      ? null
                      : () => setState(() => _take[i.text('orderItemId')] =
                          (_take[i['orderItemId']] ?? 0) + 1),
                  icon: const Icon(Icons.add_circle_outline)),
            ]),
          if (all)
            const Text('Leave at least one dish on the first bill.',
                style: TextStyle(color: RuchiTokens.danger)),
        ]),
      ),
      actions: [
        TextButton(
            onPressed: () => Navigator.pop(context), child: const Text('Back')),
        FilledButton(
            onPressed: all || none
                ? null
                : () => Navigator.pop(context, [
                      for (final e in _take.entries)
                        if (e.value > 0) {'orderItemId': e.key, 'qty': e.value},
                    ]),
            child: const Text('Split')),
      ],
    );
  }
}

/// Dishes for a table; they go to the kitchen as one round.
class TableOrderScreen extends StatefulWidget {
  const TableOrderScreen(
      {super.key,
      required this.session,
      required this.tableId,
      this.orderId,
      this.newBill = false});
  final AppSession session;
  final String tableId;
  final String? orderId;
  final bool newBill;
  @override
  State<TableOrderScreen> createState() => _TableOrderScreenState();
}

class _TableOrderScreenState extends State<TableOrderScreen> {
  final _basket = Basket();
  final _note = TextEditingController(), _guests = TextEditingController();
  final _key = newUuid(); // Sending twice must not cook twice.
  List<MenuItem> _items = const [];
  String _find = '';
  bool _busy = false;

  @override
  void dispose() {
    _note.dispose();
    _guests.dispose();
    super.dispose();
  }

  Future<List<MenuItem>> _load() async => _items =
      (await widget.session.api.menuItems()).where((i) => i.isAvailable).toList();

  Future<void> _send() async {
    setState(() => _busy = true);
    try {
      final guests = int.tryParse(_guests.text);
      await widget.session.api.tool('table_order', {
        'tableId': widget.tableId,
        'lines': _basket.payload(_items),
        'idempotencyKey': _key,
        if (widget.orderId != null) 'orderId': widget.orderId,
        if (widget.newBill) 'newBill': true,
        if (guests != null) 'guests': guests,
        if (_note.text.trim().isNotEmpty) 'note': _note.text.trim(),
      });
      if (mounted) Navigator.pop(context, true);
    } catch (e) {
      if (mounted) {
        showError(context, e);
        setState(() => _busy = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final n = _basket.dishes, missing = _basket.missing(_items);
    return Column(children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
        child: TextField(
            decoration: const InputDecoration(
                labelText: 'Find a dish', prefixIcon: Icon(Icons.search)),
            onChanged: (v) => setState(() => _find = v.trim().toLowerCase())),
      ),
      Expanded(
        child: LiveView<List<MenuItem>>(
          load: _load,
          builder: (context, items) => ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.all(12),
            children: [
              for (final i in items)
                if (_find.isEmpty ||
                    i.name.toLowerCase().contains(_find) ||
                    i.category.toLowerCase().contains(_find))
                  DishCard(i, _basket, () => setState(() {})),
              TextField(
                  controller: _note,
                  decoration: const InputDecoration(
                      labelText: 'Note for kitchen (optional)')),
              if (widget.orderId == null)
                TextField(
                    controller: _guests,
                    keyboardType: TextInputType.number,
                    decoration: const InputDecoration(
                        labelText: 'How many guests (optional)')),
            ],
          ),
        ),
      ),
      if (missing != null)
        Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text(missing,
                style: const TextStyle(color: RuchiTokens.danger))),
      Padding(
        padding: const EdgeInsets.all(12),
        child: SizedBox(
          width: double.infinity,
          child: FilledButton(
              onPressed: _busy || n == 0 || missing != null ? null : _send,
              child: Text(n == 0
                  ? 'Choose dishes'
                  : 'Send $n ${n == 1 ? 'dish' : 'dishes'} to the kitchen')),
        ),
      ),
    ]);
  }
}

/// The last look at a bill, with what comes off it. Making it gives it its
/// invoice number; after that no dish can be added.
class TableBillScreen extends StatefulWidget {
  const TableBillScreen({super.key, required this.session, required this.bill});
  final AppSession session;
  final Json bill;
  @override
  State<TableBillScreen> createState() => _TableBillScreenState();
}

class _TableBillScreenState extends State<TableBillScreen> {
  final _extras = Extras();
  final _phone = TextEditingController(), _name = TextEditingController();
  Json? _answer;
  Object? _error;
  int _asked = 0;
  bool _busy = false;
  Timer? _typing;

  @override
  void initState() {
    super.initState();
    _preview();
  }

  @override
  void dispose() {
    _typing?.cancel();
    _phone.dispose();
    _name.dispose();
    super.dispose();
  }

  Json get _input => {
        'orderId': widget.bill['orderId'],
        ..._extras.toJson(),
        if (_phone.text.trim().length >= 10) ...{
          'customerPhone': _phone.text.trim(),
          if (_name.text.trim().isNotEmpty) 'customerName': _name.text.trim(),
        },
      };

  Future<void> _preview() async {
    final mine = ++_asked;
    try {
      final a = await widget.session.api
          .tool('table_bill', {..._input, 'preview': true});
      if (!mounted || mine != _asked) return;
      setState(() {
        _answer = a;
        _error = null;
      });
    } on ApiException catch (e) {
      if (!mounted || mine != _asked) return;
      if (e.code == 'COUPON_INVALID' && _extras.coupon != null) {
        _extras.coupon = null;
        showError(context, e);
        return _preview();
      }
      setState(() => _error = e);
    }
  }

  Future<void> _make({bool anyway = false}) async {
    setState(() => _busy = true);
    try {
      final made = await widget.session.api.tool('table_bill', {
        ..._input,
        'expectedTotalPaise': _answer!.object('quote')['grand_total_paise'],
        if (anyway) 'ignoreRequests': true,
      });
      if (mounted) Navigator.pop(context, made);
      return;
    } on ApiException catch (e) {
      if (!mounted) return;
      if (e.code == 'STATE_CONFLICT' && !anyway &&
          e.message.contains('asked for more food')) {
        final go = await showDialog<bool>(
          context: context,
          builder: (c) => AlertDialog(
            title: const Text('Guests here asked for more food'),
            content: const Text('Answer that first, unless it belongs to '
                'another bill.'),
            actions: [
              TextButton(
                  onPressed: () => Navigator.pop(c, true),
                  child: const Text('Make the bill anyway')),
              FilledButton(
                  onPressed: () => Navigator.pop(c, false),
                  child: const Text('Back')),
            ],
          ),
        );
        if (go == true) return _make(anyway: true);
      } else {
        showError(context, e);
        if (e.code == 'PRICE_CHANGED') await _preview();
      }
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final answer = _answer;
    if (answer == null) {
      return Center(
          child: _error == null
              ? const CircularProgressIndicator()
              : Column(mainAxisSize: MainAxisSize.min, children: [
                  Text(errorText(_error!)),
                  FilledButton(onPressed: _preview, child: const Text('Retry')),
                ]));
    }
    final code = _extras.discount?['approvalCode'] != null;
    final blocked = answer.flag('approvalNeeded') && !code;
    return ListView(padding: const EdgeInsets.all(16), children: [
      if (Extras.any(widget.session)) ...[
        TextField(
            controller: _phone,
            keyboardType: TextInputType.phone,
            decoration: const InputDecoration(
                labelText: 'Customer phone (optional, for points and coupons)'),
            onChanged: (_) {
              _typing?.cancel();
              _typing = Timer(const Duration(milliseconds: 600), _preview);
            }),
        TextField(
            controller: _name,
            decoration:
                const InputDecoration(labelText: 'Customer name (optional)')),
        ExtrasBox(
            session: widget.session,
            extras: _extras,
            answer: answer,
            onChanged: () {
              setState(() {});
              _preview();
            }),
        const Divider(),
      ],
      QuoteLines(answer.object('quote')),
      if (_error != null)
        Text(errorText(_error!),
            style: const TextStyle(color: RuchiTokens.danger)),
      const SizedBox(height: 16),
      FilledButton(
          onPressed: _busy || blocked || _error != null ? null : _make,
          child: const Text('Make the bill')),
      const Padding(
          padding: EdgeInsets.only(top: 8),
          child: Text('After this no dish can be added to this bill.',
              textAlign: TextAlign.center)),
    ]);
  }
}

/// Shows and prints the code that stands on a table.
Future<void> showTableCode(
    BuildContext context, AppSession session, Json table) async {
  Json? code;
  try {
    code = await session.api.tool('table_code', {'tableId': table['id']});
  } catch (e) {
    if (context.mounted) showError(context, e);
    return;
  }
  if (!context.mounted) return;
  final url = code.maybe('url');
  if (url == null) {
    return showInfo(context,
        'The owner first fills in the web shop address under Add-ons.');
  }
  final paper = TableCodeDocument(session.tenantName, code.text('tableName'), url,
      orders: code.flag('guestOrders'));
  await showDialog<void>(
    context: context,
    builder: (c) => AlertDialog(
      title: Text('Table ${table['name']}'),
      content: SingleChildScrollView(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          QrView(url, label: 'QR code of table ${table['name']}'),
          const SizedBox(height: 8),
          Text(paper.orders
              ? 'Guests scan this, see the menu and ask for dishes. '
                  'You accept them before the kitchen cooks.'
              : 'Guests scan this and see the menu. Ordering by guests is '
                  'switched off under Add-ons.'),
          if (_runs(session))
            TextButton(
                onPressed: () async {
                  Navigator.pop(c);
                  try {
                    await session.api.tool('table_code',
                        {'tableId': table['id'], 'renew': true});
                  } catch (e) {
                    if (context.mounted) showError(context, e);
                    return;
                  }
                  if (context.mounted) {
                    await showTableCode(context, session, table);
                  }
                },
                child: const Text('Make a new code (the old one stops)')),
        ]),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(c), child: const Text('Close')),
        FilledButton(
            onPressed: () => printOrPreview(c,
                session: session,
                title: 'Table code',
                previewText: paper.toText(),
                print: () => session.printer.printBytes(paper.toBytes(),
                    address: session.settings.printerAddress)),
            child: const Text('Print')),
      ],
    ),
  );
}
