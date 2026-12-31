import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../platform/device.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import '../widgets/ops.dart';

const _units = {
  'kg': 'kg', 'g': 'g', 'l': 'litre', 'ml': 'ml', 'pc': 'piece', 'pack': 'pack',
};

/// Raw materials with what is left. The bought price is in the answer only
/// for the owner; nobody else's phone ever receives it.
class StockScreen extends LivePage {
  const StockScreen({super.key, required super.session});
  @override
  State<StockScreen> createState() => _StockScreenState();
}

class _StockScreenState extends LivePageState<StockScreen> {
  bool get _runs =>
      widget.session.isOwner || widget.session.role == StaffRole.manager;

  Future<void> _add() async {
    final suppliers = (await tool('supplier_list')).list('suppliers');
    if (!mounted) return;
    final made = await askForm<Json>(context,
        title: 'New stock item',
        confirm: 'Save',
        fields: [
          const Ask.text('name', 'Name'),
          const Ask.choice('unit', 'Counted in', _units, initial: 'kg'),
          const Ask.qty('openingQty', 'Quantity now', optional: true),
          const Ask.qty('lowStockLevel', 'Warn when it is down to'),
          const Ask.qty('reorderQty', 'Usual quantity to buy', optional: true),
          if (suppliers.isNotEmpty)
            Ask.choice('supplierId', 'Supplier', {
              for (final s in suppliers) s.text('id'): s.text('name'),
            }, optional: true),
          if (widget.session.isOwner)
            const Ask.money('boughtPricePaise', 'Bought price per unit (Rs.)',
                optional: true),
        ],
        save: (v) => tool('stock_item_save', v));
    if (made != null) await reload();
  }

  Widget _row(BuildContext context, Json i) => Card(
        margin: const EdgeInsets.only(bottom: 8),
        child: ListTile(
          title: Text(i.text('name')),
          subtitle: Text([
            if (i.flag('low'))
              i.number('onOrderQty') > 0
                  ? 'Low, ${qtyText(i.number('onOrderQty'))} ${i.text('unit')} on order'
                  : 'Low'
            else
              'Warn at ${qtyText(i.number('lowStockLevel'))} ${i.text('unit')}',
            if (i['boughtPricePaise'] != null)
              '${formatPaise(i.whole('boughtPricePaise'))} per ${i.text('unit')}',
          ].join(' • '),
              style: i.flag('low')
                  ? const TextStyle(
                      color: RuchiTokens.danger, fontWeight: FontWeight.w600)
                  : null),
          trailing: Text('${qtyText(i.number('qty'))} ${i.text('unit')}',
              style: TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.w700,
                  color: i.flag('low') ? RuchiTokens.danger : null)),
          onTap: () async {
            await openPage<void>(context, i.text('name'),
                StockItemScreen(session: widget.session, item: i));
            await reload();
          },
        ),
      );

  @override
  Widget build(BuildContext context) => Column(children: [
        Expanded(
          child: LiveView<Json>(
            key: view,
            tick: widget.session.tick,
            load: () => tool('stock_list'),
            builder: (context, data) {
              final items = [
                ...data.list('items').where((i) => i.flag('low')),
                ...data.list('items').where((i) => !i.flag('low')),
              ];
              return ListView(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.all(12),
                  children: [
                    if (data['valuePaise'] != null)
                      Pair('Stock at bought price',
                          formatPaise(data.whole('valuePaise')),
                          bold: true),
                    if (items.isEmpty)
                      const Padding(
                          padding: EdgeInsets.all(32),
                          child: Text('No stock items yet.',
                              textAlign: TextAlign.center)),
                    for (final i in items) _row(context, i),
                  ]);
            },
          ),
        ),
        if (_runs)
          Padding(
            padding: const EdgeInsets.all(12),
            child: Row(children: [
              Expanded(
                child: OutlinedButton(
                    onPressed: _add, child: const Text('Add item')),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: FilledButton(
                    onPressed: () => openPage<void>(context, 'Purchase orders',
                        PurchaseScreen(session: widget.session)),
                    child: const Text('Purchase orders')),
              ),
            ]),
          ),
      ]);
}

class StockItemScreen extends LivePage {
  const StockItemScreen({super.key, required super.session, required this.item});
  final Json item;
  @override
  State<StockItemScreen> createState() => _StockItemScreenState();
}

class _StockItemScreenState extends LivePageState<StockItemScreen> {
  bool get _runs =>
      widget.session.isOwner || widget.session.role == StaffRole.manager;
  String get _id => widget.item.text('id');

  static const _moves = {
    'use': ('Used', 'How much was used?'),
    'waste': ('Thrown away', 'How much was thrown away?'),
    'in': ('Came in', 'How much came in?'),
    'count': ('Count', 'How much is there now?'),
  };

  /// Staff who cook or sell see the balance only through stock_list.
  Future<Json> _load() async {
    if (_runs) return tool('stock_item_get', {'stockItemId': _id});
    final items = (await tool('stock_list')).list('items');
    return {
      'item': items.firstWhere((i) => i['id'] == _id, orElse: () => widget.item),
    };
  }

  Future<void> _move(String kind, Json item) async {
    final key = newUuid();
    final done = await askForm<Json>(context,
        title: _moves[kind]!.$2,
        confirm: 'Save',
        fields: [
          Ask.qty('qty', _units[item.text('unit')] ?? item.text('unit')),
          Ask.text('reason', kind == 'waste' ? 'Why' : 'Note',
              optional: kind != 'waste'),
        ],
        save: (v) => tool('stock_move', {
              ...v, 'stockItemId': _id, 'kind': kind, 'idempotencyKey': key,
            }));
    if (done == null) return;
    if (mounted) {
      showInfo(context,
          'Now ${qtyText(done.number('qtyAfter'))} ${item.text('unit')}.');
    }
    await reload();
  }

  Future<void> _edit(Json i) async {
    final suppliers = (await tool('supplier_list')).list('suppliers');
    if (!mounted) return;
    final done = await askForm<Json>(context,
        title: 'Change ${i.text('name')}',
        confirm: 'Save',
        fields: [
          Ask.text('name', 'Name', initial: i['name']),
          Ask.qty('lowStockLevel', 'Warn when it is down to',
              initial: i['lowStockLevel']),
          Ask.qty('reorderQty', 'Usual quantity to buy',
              initial: i['reorderQty']),
          if (suppliers.isNotEmpty)
            Ask.choice('supplierId', 'Supplier', {
              for (final s in suppliers) s.text('id'): s.text('name'),
            },
                initial: suppliers.any((s) => s['id'] == i['supplierId'])
                    ? i['supplierId']
                    : null,
                optional: true),
          if (widget.session.isOwner)
            Ask.money('boughtPricePaise', 'Bought price per ${i.text('unit')} (Rs.)',
                initial: i['boughtPricePaise'], optional: true),
          Ask.toggle('isActive', 'In use', initial: i['isActive'] ?? true),
        ],
        save: (v) => tool('stock_item_save', {...v, 'stockItemId': _id}));
    if (done != null) await reload();
  }

  /// How much of this item one portion of a dish uses.
  Future<void> _use() async {
    final menu = await widget.session.api.menuItems();
    if (!mounted) return;
    final unit = widget.item.text('unit');
    final done = await askForm<Json>(context,
        title: 'Used in a dish',
        note: 'Each time the dish is ordered, this much leaves the stock.',
        confirm: 'Save',
        fields: [
          Ask.choice('dish', 'Dish', {
            for (final m in menu) ...{
              m.id: m.name,
              for (final v in m.variants) '${m.id} ${v.id}': '${m.name} (${v.name})',
            },
          }),
          Ask.qty('qty', '$unit for one, 0 for none'),
        ],
        save: (v) {
          final ids = v.text('dish').split(' ');
          return tool('menu_stock_set', {
            'stockItemId': _id,
            'menuItemId': ids.first,
            if (ids.length > 1) 'variantId': ids.last,
            'qty': v['qty'],
          });
        });
    if (done != null) await reload();
  }

  @override
  Widget build(BuildContext context) => LiveView<Json>(
        key: view,
        load: _load,
        builder: (context, data) {
          final i = data.object('item'), unit = i.text('unit');
          return ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.all(16),
            children: [
              Text('${qtyText(i.number('qty'))} $unit',
                  style: TextStyle(
                      fontSize: 32,
                      fontWeight: FontWeight.w800,
                      color: i.flag('low') ? RuchiTokens.danger : null)),
              Text('Warns at ${qtyText(i.number('lowStockLevel'))} $unit'
                  '${i['supplierName'] == null ? '' : ' • ${i['supplierName']}'}'),
              if (i['boughtPricePaise'] != null)
                Text('Bought at ${formatPaise(i.whole('boughtPricePaise'))} per $unit'),
              const SizedBox(height: 16),
              Wrap(spacing: 8, runSpacing: 8, children: [
                for (final m in _moves.entries)
                  if (_runs || m.key == 'use' || m.key == 'waste')
                    FilledButton.tonal(
                        onPressed: () => _move(m.key, i),
                        child: Text(m.value.$1)),
              ]),
              if (_runs) ...[
                const SizedBox(height: 8),
                Wrap(spacing: 8, children: [
                  TextButton.icon(
                      onPressed: () => _edit(i),
                      icon: const Icon(Icons.edit),
                      label: const Text('Change')),
                  TextButton.icon(
                      onPressed: _use,
                      icon: const Icon(Icons.restaurant),
                      label: const Text('Set dish use')),
                ]),
                sectionTitle(context, 'Used in'),
                if (data.list('usedBy').isEmpty)
                  const Text('No dish yet, so sales do not change this item.'),
                for (final u in data.list('usedBy'))
                  Pair(u.text('name'), '${qtyText(u.number('qty'))} $unit'),
                sectionTitle(context, 'Last changes'),
                for (final m in data.list('movements'))
                  ListTile(
                    dense: true,
                    contentPadding: EdgeInsets.zero,
                    title: Text([
                      const {
                            'in': 'Came in', 'purchase': 'Bought',
                            'sale': 'Sold', 'restore': 'Order cancelled',
                            'use': 'Used', 'waste': 'Thrown away',
                            'count': 'Counted',
                          }[m['kind']] ?? prettyState(m.text('kind')),
                      if (m['orderNumber'] != null) 'order ${m['orderNumber']}',
                      if (m['poNumber'] != null) 'PO ${m['poNumber']}',
                      if (m['reason'] != null) m.text('reason'),
                    ].join(', ')),
                    subtitle: Text('${formatWhen(m.maybe('at'))}'
                        '${m['by'] == null ? '' : ' • ${m['by']}'}'),
                    trailing: Text('${m.number('qty') > 0 ? '+' : ''}'
                        '${qtyText(m.number('qty'))}  =  ${qtyText(m.number('balance'))}'),
                  ),
              ],
            ],
          );
        },
      );
}

/// Drafts by the owner or manager; only the owner confirms and sees prices.
class PurchaseScreen extends LivePage {
  const PurchaseScreen({super.key, required super.session});
  @override
  State<PurchaseScreen> createState() => _PurchaseScreenState();
}

class _PurchaseScreenState extends LivePageState<PurchaseScreen> {
  bool _all = false;
  bool get _owner => widget.session.isOwner;

  Future<void> _draftLow() => run(() async {
        final n = (await tool('purchase_order_draft_low_stock'))
            .list('drafts').length;
        await widget.session.attention.refresh();
        if (mounted) {
          showInfo(context, n == 0
              ? 'Nothing is low, or it is on order already.'
              : '$n ${n == 1 ? 'draft' : 'drafts'} made. The owner confirms.');
        }
      });

  /// One quantity box for each item; empty means not on this order.
  Future<void> _edit([Json? po]) async {
    final items = (await tool('stock_list')).list('items');
    final suppliers = (await tool('supplier_list')).list('suppliers');
    if (!mounted) return;
    final before = {
      for (final l in po?.list('lines') ?? const <Json>[])
        l.text('stockItemId'): l,
    };
    final done = await askForm<Json>(context,
        title: po == null ? 'New purchase order' : 'Change PO ${po['poNumber']}',
        note: 'Fill in only what you want to buy.',
        confirm: 'Save draft',
        fields: [
          if (suppliers.isNotEmpty)
            Ask.choice('supplierId', 'Supplier', {
              for (final s in suppliers) s.text('id'): s.text('name'),
            },
                initial: suppliers.any((s) => s['id'] == po?['supplierId'])
                    ? po!['supplierId']
                    : null,
                optional: true),
          for (final i in items)
            Ask.qty('q ${i['id']}', '${i.text('name')}, ${i.text('unit')}',
                optional: true, initial: before[i['id']]?['qty']),
          Ask.text('note', 'Note', optional: true, initial: po?['note']),
        ],
        save: (v) => tool('purchase_order_save', {
              if (po != null) 'purchaseOrderId': po['id'],
              if (v['supplierId'] != null) 'supplierId': v['supplierId'],
              if (v['note'] != null) 'note': v['note'],
              'lines': [
                for (final i in items)
                  if (v['q ${i['id']}'] != null && v['q ${i['id']}'] != 0)
                    {
                      'stockItemId': i['id'],
                      'qty': v['q ${i['id']}'],
                      if (_owner && before[i['id']]?['boughtPricePaise'] != null)
                        'boughtPricePaise': before[i['id']]!['boughtPricePaise'],
                    },
              ],
            }));
    if (done != null) await reload();
  }

  Future<void> _confirm(Json po) async {
    final done = await askForm<Json>(context,
        title: 'Confirm PO ${po['poNumber']}?',
        note: 'Check the price you pay for each item. Only you see it.',
        confirm: 'Confirm order',
        fields: [
          for (final l in po.list('lines'))
            Ask.money(
                l.text('id'),
                '${l.text('name')}, ${qtyText(l.number('qty'))} '
                    '${l.text('unit')}: Rs. per ${l.text('unit')}',
                optional: true,
                initial: l['boughtPricePaise'] ?? l['lastBoughtPricePaise']),
        ],
        save: (v) => tool('purchase_order_confirm', {
              'purchaseOrderId': po['id'],
              'prices': [
                for (final e in v.entries)
                  {'lineId': e.key, 'boughtPricePaise': e.value},
              ],
            }));
    if (done == null) return;
    if (mounted) showInfo(context, 'PO ${po['poNumber']} is ordered. Tell the supplier.');
    await reload();
  }

  Future<void> _receive(Json po) async {
    final key = newUuid();
    num left(Json l) => l.number('qty') - l.number('receivedQty');
    final open = po.list('lines').where((l) => left(l) > 0).toList();
    final done = await askForm<Json>(context,
        title: 'What came in?',
        confirm: 'Add to stock',
        fields: [
          for (final l in open)
            Ask.qty(l.text('id'), '${l.text('name')}, ${l.text('unit')}',
                optional: true, initial: left(l)),
          const Ask.toggle('close', 'Nothing more is coming'),
        ],
        save: (v) {
          final close = v.remove('close') == true;
          return tool('purchase_order_receive', {
            'purchaseOrderId': po['id'],
            'close': close,
            'idempotencyKey': key,
            'lines': [
              for (final e in v.entries)
                if (e.value != 0) {'lineId': e.key, 'qty': e.value},
            ],
          });
        });
    if (done == null) return;
    await widget.session.attention.refresh();
    await reload();
  }

  Widget _card(BuildContext context, Json po) {
    final state = po.text('state');
    final draft = state == 'draft';
    final coming = state == 'ordered' || state == 'partially_received';
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            Expanded(
              child: Text('PO ${po['poNumber']}',
                  style: const TextStyle(
                      fontSize: 20, fontWeight: FontWeight.w700)),
            ),
            StatusChip(state),
          ]),
          Text([
            po.text('supplierName', 'No supplier'),
            if (po['createdBy'] != null) 'by ${po['createdBy']}',
            formatWhen(po.maybe('createdAt')),
          ].join(' • ')),
          for (final l in po.list('lines'))
            Pair(
                '${l.text('name')}, ${qtyText(l.number('qty'))} ${l.text('unit')}'
                    '${l.number('receivedQty') > 0 ? ' (${qtyText(l.number('receivedQty'))} came)' : ''}',
                l['boughtPricePaise'] == null
                    ? ''
                    : formatPaise((l.number('qty') * l.whole('boughtPricePaise')).round())),
          if (po['totalPaise'] != null)
            Pair('Total', formatPaise(po.whole('totalPaise')), bold: true),
          if (po['note'] != null) Text('Note: ${po['note']}'),
          const SizedBox(height: 8),
          if (draft && !_owner) const Text('Waiting for the owner to confirm.'),
          Wrap(spacing: 8, runSpacing: 8, children: [
            if (draft && _owner)
              FilledButton(
                  onPressed: busy ? null : () => _confirm(po),
                  child: const Text('Confirm')),
            if (coming)
              FilledButton(
                  onPressed: busy ? null : () => _receive(po),
                  child: const Text('Goods came in')),
            if (coming && po['supplierPhone'] != null)
              OutlinedButton(
                  onPressed: () => Device.dial(po.text('supplierPhone')),
                  child: const Text('Call supplier')),
            if (draft)
              OutlinedButton(
                  onPressed: busy ? null : () => _edit(po),
                  child: const Text('Change')),
            if (draft || state == 'ordered')
              TextButton(
                  onPressed: busy
                      ? null
                      : () async {
                          if (await sure('Cancel PO ${po['poNumber']}?', 'Cancel it')) {
                            await run(() => tool('purchase_order_cancel',
                                {'purchaseOrderId': po['id']}));
                          }
                        },
                  child: const Text('Cancel')),
          ]),
        ]),
      ),
    );
  }

  Future<void> _supplier() async {
    final done = await askForm<Json>(context,
        title: 'New supplier',
        confirm: 'Save',
        fields: const [
          Ask.text('name', 'Name'),
          Ask.text('phone', 'Phone', optional: true),
        ],
        save: (v) => tool('supplier_save', v));
    if (done != null && mounted) showInfo(context, '${done['name']} saved.');
  }

  @override
  Widget build(BuildContext context) => Column(children: [
        SwitchListTile(
            title: const Text('Show finished ones too'),
            value: _all,
            onChanged: (v) {
              setState(() => _all = v);
              reload();
            }),
        Expanded(
          child: LiveView<Json>(
            key: view,
            tick: widget.session.tick,
            load: () => tool('purchase_order_list', {'openOnly': !_all}),
            builder: (context, data) => liveList(
                data.list('purchaseOrders'), _card,
                empty: 'No open purchase orders.'),
          ),
        ),
        Padding(
          padding: const EdgeInsets.all(12),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            FilledButton(
                onPressed: busy ? null : _draftLow,
                child: const Text('Order everything that is low')),
            Row(mainAxisAlignment: MainAxisAlignment.spaceEvenly, children: [
              TextButton(onPressed: _edit, child: const Text('New order')),
              TextButton(onPressed: _supplier, child: const Text('New supplier')),
            ]),
          ]),
        ),
      ]);
}
