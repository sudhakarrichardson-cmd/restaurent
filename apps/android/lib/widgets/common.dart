import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../printer/printer_transport.dart';
import '../printer/receipts.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import 'qr_view.dart';

class StatusChip extends StatelessWidget {
  const StatusChip(this.state, {super.key});
  final String state;
  @override
  Widget build(BuildContext context) {
    final color = RuchiTokens.statusColor(state);
    return Chip(
      label: Text(prettyState(state),
          style: TextStyle(color: color, fontWeight: FontWeight.w600)),
      backgroundColor: color.withValues(alpha: 0.12),
      side: BorderSide(color: color.withValues(alpha: 0.4)),
      visualDensity: VisualDensity.compact,
    );
  }
}

/// Demo mark (§19.3 sync pill, online-first slice).
class SyncPill extends StatelessWidget {
  const SyncPill({super.key, required this.session});
  final AppSession session;
  @override
  Widget build(BuildContext context) {
    // Nothing in normal use: a lost connection has its own red bar.
    if (!session.demoMode) return const SizedBox.shrink();
    return const Chip(
      avatar: Icon(Icons.visibility, size: 18),
      label: Text('DEMO'),
      visualDensity: VisualDensity.compact,
    );
  }
}

String errorText(Object error) => switch (error) {
      ApiException(:final message, :final code) =>
        message.isEmpty ? code : message[0].toUpperCase() + message.substring(1),
      String() when error.isNotEmpty =>
        error[0].toUpperCase() + error.substring(1),
      _ => error.toString(),
    };

void showError(BuildContext context, Object error) {
  // Replace the message on screen: a queue would show old ones much later.
  ScaffoldMessenger.of(context)
    ..clearSnackBars()
    ..showSnackBar(SnackBar(
        content: Text(errorText(error)), duration: const Duration(seconds: 5)));
}

void showInfo(BuildContext context, String msg) {
  ScaffoldMessenger.of(context)
    ..clearSnackBars()
    ..showSnackBar(SnackBar(content: Text(msg)));
}

/// Loads data, keeps it on screen while reloading, and reloads on every
/// [tick]. When a reload fails the old data stays, with a clear warning.
class LiveView<T> extends StatefulWidget {
  const LiveView({
    super.key,
    required this.load,
    required this.builder,
    this.tick,
    this.onData,
  });
  final Future<T> Function() load;
  final Widget Function(BuildContext, T) builder;
  final Listenable? tick;
  final void Function(T)? onData;

  @override
  State<LiveView<T>> createState() => LiveViewState<T>();
}

class LiveViewState<T> extends State<LiveView<T>> {
  T? _data;
  Object? _error;
  int _latest = 0;

  @override
  void initState() {
    super.initState();
    widget.tick?.addListener(refresh);
    refresh();
  }

  @override
  void dispose() {
    widget.tick?.removeListener(refresh);
    super.dispose();
  }

  Future<void> refresh() async {
    final mine = ++_latest;
    try {
      final data = await widget.load();
      // A slower, older answer must not replace a newer one.
      if (!mounted || mine != _latest) return;
      setState(() {
        _data = data;
        _error = null;
      });
      widget.onData?.call(data);
    } catch (e) {
      if (mounted && mine == _latest) setState(() => _error = e);
    }
  }

  @override
  Widget build(BuildContext context) {
    final data = _data;
    if (data == null) {
      if (_error == null) {
        return const Center(child: CircularProgressIndicator());
      }
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            const Icon(Icons.cloud_off, size: 48),
            const SizedBox(height: 12),
            Text(errorText(_error!),
                textAlign: TextAlign.center,
                style: Theme.of(context).textTheme.bodyLarge),
            const SizedBox(height: 16),
            FilledButton.icon(
                onPressed: refresh,
                icon: const Icon(Icons.refresh),
                label: const Text('Retry')),
          ]),
        ),
      );
    }
    return Column(children: [
      if (_error != null)
        ProblemBar('Not up to date. ${errorText(_error!)}', onRetry: refresh),
      Expanded(
        child: RefreshIndicator(
            onRefresh: refresh, child: widget.builder(context, data)),
      ),
    ]);
  }
}

class ProblemBar extends StatelessWidget {
  const ProblemBar(this.text,
      {super.key,
      required this.onRetry,
      this.action = 'Retry',
      this.color = RuchiTokens.danger});
  final String text, action;
  final Color color;
  final VoidCallback onRetry;
  @override
  Widget build(BuildContext context) => Material(
        color: color,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
          child: Row(children: [
            Expanded(
                child: Text(text, style: const TextStyle(color: Colors.white))),
            TextButton(
                onPressed: onRetry,
                child: Text(action,
                    style: const TextStyle(
                        color: Colors.white, fontWeight: FontWeight.w700))),
          ]),
        ),
      );
}

/// Scrollable list for a [LiveView], with an empty message.
Widget liveList<T>(List<T> items, Widget Function(BuildContext, T) itemBuilder,
        {String empty = 'Nothing here right now.'}) =>
    ListView.builder(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.all(12),
      itemCount: items.isEmpty ? 1 : items.length,
      itemBuilder: (c, i) => items.isEmpty
          ? Padding(
              padding: const EdgeInsets.all(32),
              // The theme's colour: the kitchen screen is dark.
              child: Text(empty,
                  textAlign: TextAlign.center,
                  style: Theme.of(c).textTheme.bodyLarge))
          : itemBuilder(c, items[i]),
    );

/// Asked for only when the server sends login codes by email.
class LoginEmailField extends StatelessWidget {
  const LoginEmailField(this.controller, {super.key});
  final TextEditingController controller;
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 16),
        child: TextField(
          controller: controller,
          keyboardType: TextInputType.emailAddress,
          autocorrect: false,
          decoration:
              const InputDecoration(labelText: 'Email for the login code'),
        ),
      );
}

bool isEmailNeeded(Object e) => e is ApiException && e.code == 'EMAIL_REQUIRED';

String codeSentText(String email, int minutes, {bool activation = false}) =>
    email.isEmpty
        ? 'Code sent. It works for $minutes minutes.'
        : activation
            ? 'Code sent to $email. Check spam too.'
            : 'If $email is saved for this number, the code is on its way. '
                'Check spam too. No email? Ask the owner to check it.';

/// Asks for a reason. Null when the person backed out; never empty.
Future<String?> askText(BuildContext context,
    {required String title,
    required String label,
    required String confirm,
    String? hint,
    String initial = '',
    TextInputType? keyboard}) async {
  final controller = TextEditingController(text: initial);
  return showDialog<String>(
    context: context,
    builder: (c) => StatefulBuilder(
      builder: (c, setState) => AlertDialog(
        title: Text(title),
        content: TextField(
          controller: controller,
          autofocus: true,
          keyboardType: keyboard,
          decoration: InputDecoration(labelText: label, hintText: hint),
          onChanged: (_) => setState(() {}),
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(c), child: const Text('Back')),
          FilledButton(
            onPressed: controller.text.trim().isEmpty
                ? null
                : () => Navigator.pop(c, controller.text.trim()),
            child: Text(confirm),
          ),
        ],
      ),
    ),
  );
}

/// Cash or UPI, for the full amount still due. Null when backed out.
/// With the UPI QR add-on the customer scans the exact amount. No bank tells
/// us that the money came, so a person looks before pressing UPI.
Future<String?> askPaymentMethod(
    BuildContext context, AppSession session, int duePaise, String reference) {
  final upi = upiLink(session.tenantConfig, duePaise, reference);
  return showDialog<String>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text('Collected ${formatPaise(duePaise)}?'),
        content: upi == null
            ? const Text('Choose how the customer paid.')
            : SingleChildScrollView(
                child: Column(mainAxisSize: MainAxisSize.min, children: [
                  QrView(upi, label: 'UPI QR code for ${formatPaise(duePaise)}'),
                  const SizedBox(height: 12),
                  const Text('The customer scans this with any UPI app. Press '
                      'UPI only when you see the money in your own UPI app.'),
                ]),
              ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(c), child: const Text('Back')),
          FilledButton.tonal(
              onPressed: () => Navigator.pop(c, 'upi'), child: const Text('UPI')),
          FilledButton(
              onPressed: () => Navigator.pop(c, 'cash'),
              child: const Text('Cash')),
        ],
      ),
    );
}

/// Print-or-preview: real Bluetooth when an address is configured, else a
/// preview dialog (fake transport) so layout is verifiable without hardware.
Future<void> printOrPreview(
  BuildContext context, {
  required AppSession session,
  required String title,
  required String previewText,
  required Future<void> Function() print,
}) async {
  final address = session.settings.printerAddress.trim();
  if (address.isEmpty) {
    await showDialog<void>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text('$title (preview, no printer chosen)'),
        content: SingleChildScrollView(
          // As wide as the paper: shrink the ticket, never wrap its lines.
          child: FittedBox(
            fit: BoxFit.scaleDown,
            alignment: Alignment.topLeft,
            child: Text(previewText,
                softWrap: false,
                style: const TextStyle(fontFamily: 'monospace', fontSize: 12)),
          ),
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(c), child: const Text('Close')),
        ],
      ),
    );
    return;
  }
  try {
    await print();
    if (context.mounted) showInfo(context, '$title sent to printer.');
  } on PrinterUnavailable catch (e) {
    if (!context.mounted) return;
    await showDialog<void>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text('$title was not printed'),
        content: SingleChildScrollView(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(e.message),
              const SizedBox(height: 12),
              Text(previewText,
                  style:
                      const TextStyle(fontFamily: 'monospace', fontSize: 12)),
            ],
          ),
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(c), child: const Text('Close')),
        ],
      ),
    );
  }
}
