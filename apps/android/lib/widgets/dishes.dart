// Choosing dishes, in Take Order and at a table.
import 'package:flutter/material.dart';

import '../api/models.dart';
import '../theme/ruchi_theme.dart';

class DishLine {
  int qty = 0;
  String? variantId;
  final Set<String> addonIds = {};
}

/// What has been chosen so far. A dish can be there more than once, with
/// different sizes or choices.
class Basket {
  final Map<String, List<DishLine>> _lines = {};

  List<DishLine> of(MenuItem item) =>
      _lines.putIfAbsent(item.id, () => [DishLine()]);
  void clear() => _lines.clear();
  int get dishes => _lines.values
      .expand((l) => l)
      .fold(0, (sum, line) => sum + line.qty);

  Iterable<(MenuItem, DishLine)> _chosen(List<MenuItem> items) sync* {
    for (final item in items) {
      for (final line in _lines[item.id] ?? const <DishLine>[]) {
        if (line.qty > 0) yield (item, line);
      }
    }
  }

  List<Json> payload(List<MenuItem> items) => [
        for (final (item, line) in _chosen(items))
          {
            'itemId': item.id,
            'qty': line.qty,
            if (line.variantId != null) 'variantId': line.variantId,
            if (line.addonIds.isNotEmpty) 'addonIds': line.addonIds.toList(),
          },
      ];

  /// "Veg thali: choose 1 (Curry)", or null when every choice is made.
  String? missing(List<MenuItem> items) {
    for (final (item, line) in _chosen(items)) {
      for (final c in item.choices) {
        final n = _picked(item, line, c);
        if (n < c.min || n > c.max) return '${item.name}: ${c.rule} (${c.name})';
      }
    }
    return null;
  }
}

int _picked(MenuItem item, DishLine line, MenuChoice c) => item.addons
    .where((a) => a.choiceId == c.id && line.addonIds.contains(a.id))
    .length;

class DishCard extends StatelessWidget {
  const DishCard(this.item, this.basket, this.onChanged, {super.key});
  final MenuItem item;
  final Basket basket;
  final VoidCallback onChanged;

  @override
  Widget build(BuildContext context) {
    final lines = basket.of(item);
    final differs = item.variants.isNotEmpty || item.addons.isNotEmpty;
    return Card(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          for (final (i, line) in lines.indexed) ...[
            if (i > 0) const Divider(),
            _line(context, line, i),
          ],
          if (differs && lines.last.qty > 0)
            TextButton.icon(
              onPressed: () {
                lines.add(DishLine()..qty = 1);
                onChanged();
              },
              icon: const Icon(Icons.add),
              label: const Text('Another one, different'),
            ),
        ]),
      ),
    );
  }

  Widget _price() => Text.rich(TextSpan(children: [
        TextSpan(text: '${item.name} · ${formatPaise(item.pricePaise)}'),
        if (item.listPricePaise != item.pricePaise)
          TextSpan(
              text: ' ${formatPaise(item.listPricePaise)}',
              style: const TextStyle(
                  color: RuchiTokens.inkMuted,
                  decoration: TextDecoration.lineThrough)),
      ]));

  Widget _line(BuildContext context, DishLine line, int index) =>
      Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Expanded(child: _price()),
          IconButton(
            tooltip: 'One less ${item.name}',
            icon: const Icon(Icons.remove_circle_outline),
            onPressed: line.qty == 0
                ? null
                : () {
                    line.qty--;
                    if (line.qty == 0 && basket.of(item).length > 1) {
                      basket.of(item).removeAt(index);
                    }
                    onChanged();
                  },
          ),
          Text('${line.qty}'),
          IconButton(
            tooltip: 'One more ${item.name}',
            icon: const Icon(Icons.add_circle_outline),
            onPressed: () {
              line.qty++;
              onChanged();
            },
          ),
        ]),
        if (line.qty > 0 && item.variants.isNotEmpty)
          DropdownButtonFormField<String?>(
            key: ObjectKey(line),
            isExpanded: true,
            initialValue: line.variantId,
            decoration: const InputDecoration(labelText: 'Variant'),
            items: [
              const DropdownMenuItem(value: null, child: Text('Regular')),
              for (final v in item.variants.where((v) => v.isAvailable))
                DropdownMenuItem(
                    value: v.id,
                    child: Text('${v.name} · ${formatPaise(v.pricePaise)}')),
            ],
            onChanged: (v) {
              line.variantId = v;
              onChanged();
            },
          ),
        if (line.qty > 0) ...[
          for (final c in item.choices) ...[
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Text('${c.name}: ${c.rule}',
                  style: TextStyle(
                      fontWeight: FontWeight.w600,
                      color: _picked(item, line, c) < c.min
                          ? RuchiTokens.danger
                          : null)),
            ),
            for (final a in item.addons
                .where((a) => a.choiceId == c.id && a.isAvailable))
              _addon(a, line, c),
          ],
          for (final a in item.addons
              .where((a) => a.choiceId == null && a.isAvailable))
            _addon(a, line, null),
        ],
      ]);

  Widget _addon(MenuOption a, DishLine line, MenuChoice? c) {
    final on = line.addonIds.contains(a.id);
    final full = c != null && c.max > 1 && _picked(item, line, c) >= c.max;
    return CheckboxListTile(
      contentPadding: EdgeInsets.zero,
      dense: true,
      title: Text(a.pricePaise == 0
          ? a.name
          : '${a.name} · ${formatPaise(a.pricePaise)}'),
      value: on,
      onChanged: !on && full
          ? null
          : (v) {
              if (v ?? false) {
                // Only one allowed: the new one takes the place of the old.
                if (c != null && c.max == 1) {
                  line.addonIds.removeAll([
                    for (final x in item.addons)
                      if (x.choiceId == c.id) x.id,
                  ]);
                }
                line.addonIds.add(a.id);
              } else {
                line.addonIds.remove(a.id);
              }
              onChanged();
            },
    );
  }
}
