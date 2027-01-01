// Small building blocks shared by the stock, staff, booking, report, refund
// and waiting list screens.
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../api/models.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import 'common.dart';

/// Reads a server answer without crashing on a missing field.
extension JsonRead on Json {
  String text(String key, [String fallback = '']) =>
      this[key] == null ? fallback : '${this[key]}';
  String? maybe(String key) => this[key] == null ? null : '${this[key]}';
  int whole(String key) => (this[key] as num?)?.round() ?? 0;
  num number(String key) => this[key] as num? ?? 0;
  bool flag(String key) => this[key] == true;
  List<Json> list(String key) => (this[key] as List? ?? const [])
      .whereType<Map>()
      .map((e) => e.cast<String, dynamic>())
      .toList();
  Json object(String key) => (this[key] as Map?)?.cast() ?? const {};
}

/// 2.5 -> "2.5", 3.0 -> "3"
String qtyText(num n) =>
    n.toStringAsFixed(3).replaceFirst(RegExp(r'\.?0+$'), '');

String hours(int minutes) => minutes < 60
    ? '$minutes min'
    : '${minutes ~/ 60} h${minutes % 60 == 0 ? '' : ' ${minutes % 60} min'}';

String dayKey(DateTime d) =>
    '${d.year}-${'${d.month}'.padLeft(2, '0')}-${'${d.day}'.padLeft(2, '0')}';

/// "2026-12-31" -> "31 Dec"
String dayLabel(String key) => formatWhen('${key}T12:00:00').split(',').first;

Future<T?> openPage<T>(BuildContext context, String title, Widget body) =>
    Navigator.of(context).push(MaterialPageRoute<T>(
        builder: (_) => Scaffold(
            appBar: AppBar(title: Text(title)), body: SafeArea(child: body))));

Widget sectionTitle(BuildContext context, String text) => Padding(
    padding: const EdgeInsets.fromLTRB(4, 20, 4, 6),
    child: Text(text, style: Theme.of(context).textTheme.titleMedium));

/// A line with its value at the right edge.
class Pair extends StatelessWidget {
  const Pair(this.label, this.value, {super.key, this.bold = false});
  final String label, value;
  final bool bold;
  @override
  Widget build(BuildContext context) {
    final style = TextStyle(fontWeight: bold ? FontWeight.w700 : null);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Expanded(child: Text(label, style: style)),
        const SizedBox(width: 12),
        Text(value, style: style),
      ]),
    );
  }
}

/// Base for a screen that shows one [LiveView] and changes things.
abstract class LivePage extends StatefulWidget {
  const LivePage({super.key, required this.session});
  final AppSession session;
}

abstract class LivePageState<W extends LivePage> extends State<W> {
  final view = GlobalKey<LiveViewState<Json>>();
  bool busy = false;

  Future<Json> tool(String name, [Json args = const {}]) =>
      widget.session.api.tool(name, args);
  Future<void> reload() async => view.currentState?.refresh();

  /// Runs one change, says how it went and loads the list again.
  Future<bool> run(Future<void> Function() work, {String? done}) async {
    if (busy) return false;
    setState(() => busy = true);
    var ok = false;
    try {
      await work();
      ok = true;
      if (done != null && mounted) showInfo(context, done);
    } catch (e) {
      if (mounted) showError(context, e);
    }
    await reload();
    if (mounted) setState(() => busy = false);
    return ok;
  }

  Future<bool> sure(String question, String confirm, {String? detail}) async =>
      await showDialog<bool>(
        context: context,
        builder: (c) => AlertDialog(
          title: Text(question),
          content: detail == null ? null : Text(detail),
          actions: [
            TextButton(
                onPressed: () => Navigator.pop(c, false),
                child: const Text('Back')),
            FilledButton(
                onPressed: () => Navigator.pop(c, true), child: Text(confirm)),
          ],
        ),
      ) ??
      false;
}

enum _Kind { text, qty, whole, money, choice, when, toggle, many, clock }

/// One input of [askForm]. The value it gives: text, num, int, paise, the
/// chosen key, a UTC time as text, a bool, a list of chosen keys, or "18:30". Empty optional ones are absent.
class Ask {
  const Ask.text(this.key, this.label,
      {this.initial, this.optional = false, this.hint})
      : kind = _Kind.text, options = const {};
  const Ask.qty(this.key, this.label,
      {this.initial, this.optional = false, this.hint})
      : kind = _Kind.qty, options = const {};
  const Ask.whole(this.key, this.label,
      {this.initial, this.optional = false, this.hint})
      : kind = _Kind.whole, options = const {};
  const Ask.money(this.key, this.label,
      {this.initial, this.optional = false, this.hint})
      : kind = _Kind.money, options = const {};
  const Ask.choice(this.key, this.label, this.options,
      {this.initial, this.optional = false})
      : kind = _Kind.choice, hint = null;
  const Ask.when(this.key, this.label, {this.initial, this.optional = false})
      : kind = _Kind.when, options = const {}, hint = null;
  const Ask.toggle(this.key, this.label, {this.initial = false})
      : kind = _Kind.toggle, options = const {}, hint = null, optional = true;

  const Ask.many(this.key, this.label, this.options, {this.initial = const <String>[]})
      : kind = _Kind.many, hint = null, optional = true;
  const Ask.clock(this.key, this.label, {this.initial})
      : kind = _Kind.clock, options = const {}, hint = null, optional = false;

  final String key, label;
  final _Kind kind;
  final Object? initial;
  final bool optional;
  final String? hint;
  final Map<String, String> options;
}

/// A small form that stays open, with the reason, when the server refuses.
/// Returns what [save] returned, or null when the person backed out.
Future<T?> askForm<T extends Object>(
  BuildContext context, {
  required String title,
  required List<Ask> fields,
  required String confirm,
  required Future<T> Function(Json values) save,
  String? note,
}) =>
    showDialog<T>(
        context: context,
        builder: (_) => _Form<T>(title, fields, confirm, save, note));

class _Form<T extends Object> extends StatefulWidget {
  const _Form(this.title, this.fields, this.confirm, this.save, this.note);
  final String title, confirm;
  final String? note;
  final List<Ask> fields;
  final Future<T> Function(Json) save;
  @override
  State<_Form<T>> createState() => _FormState<T>();
}

class _FormState<T extends Object> extends State<_Form<T>> {
  final Map<String, TextEditingController> _text = {};
  final Json _picked = {};
  String? _error;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    for (final f in widget.fields) {
      final v = f.initial;
      switch (f.kind) {
        case _Kind.text || _Kind.whole:
          _text[f.key] = TextEditingController(text: v == null ? '' : '$v');
        case _Kind.qty:
          _text[f.key] =
              TextEditingController(text: v is num ? qtyText(v) : '');
        case _Kind.money:
          _text[f.key] = TextEditingController(
              text: v is num
                  ? (v / 100).toStringAsFixed(v % 100 == 0 ? 0 : 2)
                  : '');
        case _Kind.when:
          _picked[f.key] = v is DateTime
              ? v.toLocal()
              : DateTime.tryParse('$v')?.toLocal();
        case _Kind.many:
          _picked[f.key] = [...(v as List).cast<String>()];
        case _Kind.choice || _Kind.toggle || _Kind.clock:
          _picked[f.key] = v;
      }
    }
  }

  @override
  void dispose() {
    for (final c in _text.values) {
      c.dispose();
    }
    super.dispose();
  }

  /// Null when the text is not valid for the field.
  Object? _read(Ask f, String text) => switch (f.kind) {
        _Kind.qty => num.tryParse(text),
        _Kind.whole => int.tryParse(text),
        _Kind.money => parseRupees(text),
        _ => text,
      };

  Future<void> _save() async {
    final out = <String, dynamic>{};
    for (final f in widget.fields) {
      final typed = _text[f.key]?.text.trim();
      var value = typed == null ? _picked[f.key] : null;
      if (typed != null && typed.isNotEmpty) {
        value = _read(f, typed);
        if (value == null) {
          setState(() => _error = '"${f.label}" is not a valid number.');
          return;
        }
      }
      if (value == null) {
        if (f.optional) continue;
        setState(() => _error = 'Fill in "${f.label}".');
        return;
      }
      out[f.key] =
          value is DateTime ? value.toUtc().toIso8601String() : value;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final result = await widget.save(out);
      if (mounted) Navigator.pop(context, result);
    } catch (e) {
      if (mounted) {
        setState(() {
          _busy = false;
          _error = errorText(e);
        });
      }
    }
  }

  Future<void> _pickTime(Ask f) async {
    final now = DateTime.now();
    final start = _picked[f.key] as DateTime? ?? now;
    final day = await showDatePicker(
        context: context,
        initialDate: start,
        firstDate: now.subtract(const Duration(days: 92)),
        lastDate: now.add(const Duration(days: 92)));
    if (day == null || !mounted) return;
    final time = await showTimePicker(
        context: context, initialTime: TimeOfDay.fromDateTime(start));
    if (time == null || !mounted) return;
    setState(() => _picked[f.key] =
        DateTime(day.year, day.month, day.day, time.hour, time.minute));
  }

  Future<void> _pickClock(Ask f) async {
    final now = '${_picked[f.key] ?? '16:00'}'.split(':').map(int.parse).toList();
    final t = await showTimePicker(
        context: context,
        initialTime: TimeOfDay(hour: now[0], minute: now[1]));
    if (t == null || !mounted) return;
    String two(int n) => '$n'.padLeft(2, '0');
    setState(() => _picked[f.key] = '${two(t.hour)}:${two(t.minute)}');
  }

  Widget _input(Ask f) => switch (f.kind) {
        _Kind.many => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(f.label),
            Wrap(spacing: 6, children: [
              for (final e in f.options.entries)
                FilterChip(
                    label: Text(e.value),
                    selected: (_picked[f.key] as List).contains(e.key),
                    onSelected: (on) => setState(() => on
                        ? (_picked[f.key] as List).add(e.key)
                        : (_picked[f.key] as List).remove(e.key))),
            ]),
          ]),
        _Kind.clock => ListTile(
            contentPadding: EdgeInsets.zero,
            title: Text(f.label),
            trailing: Text('${_picked[f.key] ?? 'Not set'}'),
            onTap: () => _pickClock(f)),
        _Kind.choice => DropdownButtonFormField<String>(
            initialValue: _picked[f.key] as String?,
            isExpanded: true,
            decoration: InputDecoration(labelText: f.label),
            items: [
              for (final e in f.options.entries)
                DropdownMenuItem(
                    value: e.key,
                    child: Text(e.value, overflow: TextOverflow.ellipsis)),
            ],
            onChanged: (v) => setState(() => _picked[f.key] = v)),
        _Kind.toggle => SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: Text(f.label),
            value: _picked[f.key] == true,
            onChanged: (v) => setState(() => _picked[f.key] = v)),
        _Kind.when => ListTile(
            contentPadding: EdgeInsets.zero,
            title: Text(f.label),
            subtitle: Text(_picked[f.key] == null
                ? 'Not set'
                : formatWhen(
                    (_picked[f.key] as DateTime).toIso8601String())),
            trailing: const Icon(Icons.schedule),
            onTap: () => _pickTime(f)),
        _ => TextField(
            controller: _text[f.key],
            keyboardType: switch (f.kind) {
              _Kind.qty || _Kind.money =>
                const TextInputType.numberWithOptions(decimal: true),
              _Kind.whole => TextInputType.number,
              _ => null,
            },
            inputFormatters: f.kind == _Kind.whole
                ? [FilteringTextInputFormatter.digitsOnly]
                : null,
            decoration: InputDecoration(
                labelText: f.optional && f.kind != _Kind.whole && f.kind != _Kind.qty
                    ? '${f.label} (optional)'
                    : f.label,
                hintText: f.hint)),
      };

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: Text(widget.title),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            if (widget.note != null)
              Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: Text(widget.note!)),
            for (final f in widget.fields)
              Padding(
                  padding: const EdgeInsets.only(bottom: 12), child: _input(f)),
            if (_error != null)
              Text(_error!, style: const TextStyle(color: RuchiTokens.danger)),
          ]),
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('Back')),
          FilledButton(
              onPressed: _busy ? null : _save, child: Text(widget.confirm)),
        ],
      );
}

/// Today, 7 days, this month, or any days up to 92. [ahead] for plans.
class RangeBar extends StatelessWidget {
  const RangeBar(this.from, this.to, this.onChanged,
      {super.key, this.ahead = false});
  final bool ahead;
  final DateTime from, to;
  final void Function(DateTime from, DateTime to) onChanged;

  @override
  Widget build(BuildContext context) {
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day);
    final options = {
      'Today': (today, today),
      if (ahead)
        'Next 7 days': (today, today.add(const Duration(days: 6)))
      else
        'Last 7 days': (today.subtract(const Duration(days: 6)), today),
      'This month': (
        DateTime(now.year, now.month),
        ahead ? DateTime(now.year, now.month + 1, 0) : today,
      ),
    };
    final known = options.entries
        .where((e) =>
            dayKey(e.value.$1) == dayKey(from) && dayKey(e.value.$2) == dayKey(to))
        .firstOrNull;
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
      child: Row(children: [
        for (final e in options.entries)
          Padding(
            padding: const EdgeInsets.only(right: 8),
            child: ChoiceChip(
                label: Text(e.key),
                selected: known?.key == e.key,
                onSelected: (_) => onChanged(e.value.$1, e.value.$2)),
          ),
        ChoiceChip(
          label: Text(known != null
              ? 'Choose days'
              : '${dayLabel(dayKey(from))} to ${dayLabel(dayKey(to))}'),
          selected: known == null,
          onSelected: (_) async {
            final r = await showDateRangePicker(
                context: context,
                firstDate: DateTime(now.year - 2),
                lastDate: today.add(const Duration(days: 60)),
                initialDateRange: DateTimeRange(start: from, end: to));
            if (r != null) onChanged(r.start, r.end);
          },
        ),
      ]),
    );
  }
}
