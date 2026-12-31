import 'package:flutter/material.dart';

import '../api/models.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import '../widgets/ops.dart';

String _name(Json j) => j.text('name', prettyState(j.text('role', 'staff')));

/// "2 Jan, 9:00 AM to 5:00 PM"
String _span(String? from, String? to) {
  final start = formatWhen(from), end = formatWhen(to);
  final day = start.split(',').first;
  return '$start to ${end.startsWith('$day,') ? end.substring(day.length + 2) : end}';
}

/// One's own day: clock in and out, shifts and tasks. For every job.
class WorkScreen extends LivePage {
  const WorkScreen({super.key, required super.session});
  @override
  State<WorkScreen> createState() => _WorkScreenState();
}

class _WorkScreenState extends LivePageState<WorkScreen> {
  Future<void> _clock(bool atWork) async {
    if (atWork && !await sure('Finish work now?', 'Clock out')) return;
    await run(() => tool('attendance_clock', {'action': atWork ? 'out' : 'in'}),
        done: atWork ? 'Clocked out.' : 'Clocked in.');
  }

  @override
  Widget build(BuildContext context) => LiveView<Json>(
        key: view,
        tick: widget.session.tick,
        load: () => tool('my_work'),
        builder: (context, w) {
          final atWork = w.flag('atWork');
          return ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.all(12),
            children: [
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Text(
                            atWork
                                ? 'At work since ${formatWhen(w.maybe('since'))}'
                                : 'Not at work',
                            style: const TextStyle(
                                fontSize: 20, fontWeight: FontWeight.w700)),
                        Text('${hours(w.whole('weekMinutes'))} in the last 7 days'),
                        const SizedBox(height: 12),
                        FilledButton(
                            onPressed: busy ? null : () => _clock(atWork),
                            child: Text(atWork ? 'Clock out' : 'Clock in')),
                      ]),
                ),
              ),
              Card(
                child: Column(children: [
                  if (w.list('tasks').isEmpty)
                    const ListTile(title: Text('No tasks for you.')),
                  for (final t in w.list('tasks'))
                    CheckboxListTile(
                      title: Text(t.text('title')),
                      subtitle: t['dueAt'] == null
                          ? null
                          : Text('By ${formatWhen(t.maybe('dueAt'))}',
                              style: t.flag('late')
                                  ? const TextStyle(color: RuchiTokens.danger)
                                  : null),
                      value: false,
                      onChanged: busy
                          ? null
                          : (_) => run(
                              () => tool('task_update',
                                  {'taskId': t['id'], 'state': 'done'}),
                              done: 'Done: ${t['title']}'),
                    ),
                ]),
              ),
              Card(
                child: Column(children: [
                  if (w.list('shifts').isEmpty)
                    const ListTile(title: Text('No shifts planned.')),
                  for (final s in w.list('shifts'))
                    ListTile(
                        leading: const Icon(Icons.event),
                        title: Text(_span(s.maybe('startsAt'), s.maybe('endsAt'))),
                        subtitle:
                            s['note'] == null ? null : Text(s.text('note'))),
                ]),
              ),
              Card(
                child: ExpansionTile(
                    title: const Text('My last 7 days'),
                    children: [
                      for (final d in w.list('days'))
                        ListTile(
                            dense: true,
                            title: Text(d['clockOutAt'] == null
                                ? formatWhen(d.maybe('clockInAt'))
                                : _span(d.maybe('clockInAt'), d.maybe('clockOutAt'))),
                            subtitle: d['correction'] == null
                                ? null
                                : Text('Corrected: ${d['correction']}'),
                            trailing: Text(hours(d.whole('minutes')))),
                    ]),
              ),
            ],
          );
        },
      );
}

/// Attendance, shifts and tasks of everybody, for the owner and manager.
class TeamScreen extends StatelessWidget {
  const TeamScreen({super.key, required this.page});
  final LivePage Function(String part) page;
  @override
  Widget build(BuildContext context) => DefaultTabController(
        length: 3,
        child: Column(children: [
          const TabBar(tabs: [
            Tab(text: 'Attendance'), Tab(text: 'Shifts'), Tab(text: 'Tasks'),
          ]),
          Expanded(
            child: TabBarView(children: [
              page('attendance'), page('shifts'), page('tasks'),
            ]),
          ),
        ]),
      );
}

class TeamPart extends LivePage {
  const TeamPart(this.part, {super.key, required super.session});
  final String part;
  @override
  State<TeamPart> createState() => _TeamPartState();
}

class _TeamPartState extends LivePageState<TeamPart> {
  late DateTime _from, _to;

  @override
  void initState() {
    super.initState();
    final now = DateTime.now();
    _from = _to = DateTime(now.year, now.month, now.day);
    if (widget.part == 'shifts') _to = _from.add(const Duration(days: 6));
  }

  Future<Map<String, String>> _people() async => {
        for (final m in await widget.session.api.staffList())
          if (m.isActive)
            m.membershipId: '${m.label}, ${prettyState(m.role.name).toLowerCase()}',
      };

  Future<void> _ask(String title, List<Ask> Function(Map<String, String>) fields,
      Future<Json> Function(Json) save) async {
    final Map<String, String> people;
    try {
      people = await _people();
    } catch (e) {
      if (mounted) showError(context, e);
      return;
    }
    if (!mounted) return;
    final done = await askForm<Json>(context,
        title: title, confirm: 'Save', fields: fields(people), save: save);
    if (done != null) await reload();
  }

  Future<void> _attendance([Json? r]) => _ask(
      r == null ? 'Add attendance' : 'Correct ${_name(r)}',
      (people) => [
            if (r == null) Ask.choice('membershipId', 'Who', people),
            Ask.when('clockInAt', 'Came', initial: r?['clockInAt']),
            Ask.when('clockOutAt', 'Left', initial: r?['clockOutAt'], optional: true),
            const Ask.text('reason', 'Reason'),
          ],
      (v) => tool('attendance_correct',
          {...v, if (r != null) 'attendanceId': r['id']}));

  Future<void> _shift([Json? s]) => _ask(
      s == null ? 'New shift' : 'Change shift of ${_name(s)}',
      (people) => [
            if (s == null) Ask.choice('membershipId', 'Who', people),
            Ask.when('startsAt', 'Starts', initial: s?['startsAt']),
            Ask.when('endsAt', 'Ends', initial: s?['endsAt']),
            Ask.text('note', 'Note', optional: true, initial: s?['note']),
          ],
      (v) => tool('shift_save', {...v, if (s != null) 'shiftId': s['id']}));

  Future<void> _task() => _ask(
      'New task',
      (people) => [
            const Ask.text('title', 'What must be done'),
            Ask.choice('assignedTo', 'Who (empty: anyone)', people, optional: true),
            const Ask.when('dueAt', 'By when', optional: true),
          ],
      (v) => tool('task_create', v));

  Json get _range => {'from': dayKey(_from), 'to': dayKey(_to)};

  List<Widget> _rows(BuildContext context, Json data) => switch (widget.part) {
        'attendance' => [
            for (final p in data.list('people'))
              ListTile(
                  leading: Icon(Icons.circle, size: 14,
                      color: p.flag('atWork')
                          ? RuchiTokens.success
                          : RuchiTokens.border),
                  title: Text(_name(p)),
                  subtitle: Text(p.flag('atWork') ? 'At work now' : 'Not at work now'),
                  trailing: Text(hours(p.whole('minutes')),
                      style: const TextStyle(fontWeight: FontWeight.w700))),
            if (data.list('records').isNotEmpty) sectionTitle(context, 'Each time'),
            for (final r in data.list('records'))
              ListTile(
                  dense: true,
                  title: Text('${_name(r)}, '
                      '${r['clockOutAt'] == null ? 'since ${formatWhen(r.maybe('clockInAt'))}' : _span(r.maybe('clockInAt'), r.maybe('clockOutAt'))}'),
                  subtitle: r['correction'] == null
                      ? null
                      : Text('Corrected: ${r['correction']}'),
                  trailing: const Icon(Icons.edit),
                  onTap: () => _attendance(r)),
          ],
        'shifts' => [
            for (final s in data.list('shifts'))
              ListTile(
                  title: Text(_name(s)),
                  subtitle: Text(_span(s.maybe('startsAt'), s.maybe('endsAt')) +
                      (s['note'] == null ? '' : '\n${s['note']}')),
                  onTap: () => _shift(s),
                  trailing: IconButton(
                      tooltip: 'Remove shift',
                      icon: const Icon(Icons.delete_outline),
                      onPressed: () async {
                        if (await sure('Remove the shift of ${_name(s)}?', 'Remove')) {
                          await run(() => tool('shift_cancel', {'shiftId': s['id']}));
                        }
                      })),
          ],
        _ => [
            for (final t in data.list('tasks'))
              ListTile(
                  leading: Icon(t['state'] == 'done'
                      ? Icons.check_circle
                      : t['state'] == 'cancelled'
                          ? Icons.cancel_outlined
                          : Icons.radio_button_unchecked),
                  title: Text(t.text('title')),
                  subtitle: Text([
                    t.text('assignedName', 'Anyone'),
                    if (t['state'] == 'open' && t['dueAt'] != null)
                      '${t.flag('late') ? 'late, ' : ''}by ${formatWhen(t.maybe('dueAt'))}',
                    if (t['state'] == 'done')
                      'done by ${t.text('doneBy', 'staff')}, ${formatWhen(t.maybe('doneAt'))}',
                    if (t['state'] == 'cancelled') 'dropped',
                  ].join(' • ')),
                  trailing: t['state'] != 'open'
                      ? null
                      : IconButton(
                          tooltip: 'Drop task',
                          icon: const Icon(Icons.close),
                          onPressed: () => run(() => tool('task_update',
                              {'taskId': t['id'], 'state': 'cancelled'})))),
          ],
      };

  @override
  Widget build(BuildContext context) {
    final (load, label, add) = switch (widget.part) {
      'attendance' => (
          () => tool('attendance_list', _range), 'Add attendance', _attendance),
      'shifts' => (() => tool('shift_list', _range), 'New shift', _shift),
      _ => (() => tool('task_list'), 'New task', _task),
    };
    return Column(children: [
      if (widget.part != 'tasks')
        RangeBar(_from, _to, ahead: widget.part == 'shifts', (from, to) {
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
          load: load,
          builder: (context, data) {
            final rows = _rows(context, data);
            return ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.symmetric(vertical: 8),
                children: rows.isEmpty
                    ? const [
                        Padding(
                            padding: EdgeInsets.all(32),
                            child: Text('Nothing here for these days.',
                                textAlign: TextAlign.center)),
                      ]
                    : rows);
          },
        ),
      ),
      Padding(
        padding: const EdgeInsets.all(12),
        child: SizedBox(
            width: double.infinity,
            child: FilledButton(onPressed: () => add(), child: Text(label))),
      ),
    ]);
  }
}
