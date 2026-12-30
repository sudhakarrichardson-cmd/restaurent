import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../printer/printer_transport.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';

class StatusChip extends StatelessWidget {
  const StatusChip(this.state, {super.key});
  final String state;
  @override
  Widget build(BuildContext context) {
    final color = RuchiTokens.statusColor(state);
    return Chip(
      label: Text(prettyState(state),
          style: TextStyle(color: color, fontWeight: FontWeight.w600)),
      backgroundColor: color.withOpacity( 0.12),
      side: BorderSide(color: color.withOpacity( 0.4)),
      visualDensity: VisualDensity.compact,
    );
  }
}

/// Connection/demo pill (§19.3 sync pill, online-first slice).
class SyncPill extends StatelessWidget {
  const SyncPill({super.key, required this.session});
  final AppSession session;
  @override
  Widget build(BuildContext context) {
    final label = session.demoMode ? 'DEMO' : 'Online';
    return Chip(
      avatar: Icon(session.demoMode ? Icons.visibility : Icons.cloud_done,
          size: 18),
      label: Text(label),
      visualDensity: VisualDensity.compact,
    );
  }
}

void showError(BuildContext context, Object error) {
  final msg = error is ApiException ? error.toString() : error.toString();
  ScaffoldMessenger.of(context)
      .showSnackBar(SnackBar(content: Text(msg), duration: const Duration(seconds: 5)));
}

void showInfo(BuildContext context, String msg) {
  ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
}

/// Async list body with loading / error+retry / empty states + pull refresh.
class AsyncList<T> extends StatelessWidget {
  const AsyncList({
    super.key,
    required this.future,
    required this.onRefresh,
    required this.itemBuilder,
    this.emptyMessage = 'Nothing here right now.',
  });
  final Future<List<T>> future;
  final Future<void> Function() onRefresh;
  final Widget Function(BuildContext, T) itemBuilder;
  final String emptyMessage;

  @override
  Widget build(BuildContext context) {
    return FutureBuilder<List<T>>(
      future: future,
      builder: (context, snap) {
        if (snap.connectionState == ConnectionState.waiting) {
          return const Center(child: CircularProgressIndicator());
        }
        if (snap.hasError) {
          return Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Column(mainAxisSize: MainAxisSize.min, children: [
                const Icon(Icons.cloud_off, size: 48),
                const SizedBox(height: 12),
                Text(snap.error.toString(), textAlign: TextAlign.center),
                const SizedBox(height: 16),
                FilledButton.icon(
                    onPressed: onRefresh,
                    icon: const Icon(Icons.refresh),
                    label: const Text('Retry')),
              ]),
            ),
          );
        }
        final items = snap.data ?? const [];
        return RefreshIndicator(
          onRefresh: onRefresh,
          child: items.isEmpty
              ? ListView(children: [
                  Padding(
                    padding: const EdgeInsets.all(32),
                    child: Text(emptyMessage, textAlign: TextAlign.center),
                  )
                ])
              : ListView.builder(
                  padding: const EdgeInsets.all(12),
                  itemCount: items.length,
                  itemBuilder: (c, i) => itemBuilder(c, items[i]),
                ),
        );
      },
    );
  }
}

/// Print-or-preview: real Bluetooth when an address is configured, else a
/// preview dialog (fake transport) so layout is verifiable without hardware.
Future<void> printOrPreview(
  BuildContext context, {
  required AppSession session,
  required String title,
  required String previewText,
  required List<int> bytes,
}) async {
  final address = session.settings.printerAddress.trim();
  if (address.isEmpty) {
    await showDialog<void>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text('$title (preview — no printer set)'),
        content: SingleChildScrollView(
          child: Text(previewText,
              style: const TextStyle(fontFamily: 'monospace', fontSize: 12)),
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
    await MethodChannelPrinterTransport()
        .printBytes(bytes, address: address);
    if (context.mounted) showInfo(context, '$title sent to printer.');
  } on PrinterUnavailable catch (e) {
    if (!context.mounted) return;
    await showDialog<void>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text('$title — printer unavailable'),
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
