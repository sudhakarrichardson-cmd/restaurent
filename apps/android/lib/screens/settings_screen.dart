import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../printer/escpos.dart';
import '../printer/printer_transport.dart';
import '../state/app_session.dart';
import '../widgets/common.dart';

/// This phone: server, restaurant, printer, log out. Saved encrypted.
class SettingsScreen extends StatefulWidget {
  const SettingsScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  late final TextEditingController _baseUrl;
  late final TextEditingController _slug;

  @override
  void initState() {
    super.initState();
    _baseUrl = TextEditingController(text: widget.session.settings.baseUrl);
    _slug = TextEditingController(text: widget.session.settings.tenantSlug);
  }

  @override
  void dispose() {
    _baseUrl.dispose();
    _slug.dispose();
    super.dispose();
  }

  void _save() {
    widget.session
        .updateSettings(baseUrl: _baseUrl.text, tenantSlug: _slug.text);
    showInfo(context, 'Saved.');
  }

  Future<void> _try(Future<void> Function() work) async {
    try {
      await work();
    } catch (e) {
      if (mounted) showError(context, e);
    }
    if (mounted) setState(() {});
  }

  Future<void> _choosePrinter() => _try(() async {
        final found = await MethodChannelPrinterTransport().paired();
        if (!mounted) return;
        if (found.isEmpty) {
          showInfo(context,
              'No paired printer. Pair it in Android Bluetooth settings first.');
          return;
        }
        final chosen = await showDialog<PairedPrinter>(
          context: context,
          builder: (c) => SimpleDialog(
            title: const Text('Choose the printer'),
            children: [
              for (final p in found)
                SimpleDialogOption(
                  onPressed: () => Navigator.pop(c, p),
                  child: ListTile(
                      contentPadding: EdgeInsets.zero,
                      title: Text(p.name.isEmpty ? 'Unnamed device' : p.name),
                      subtitle: Text(p.address)),
                ),
            ],
          ),
        );
        if (chosen != null) widget.session.setPrinter(chosen.address);
      });

  /// Orders that were not sent yet stay on the phone, but nobody sees them
  /// until someone of this restaurant logs in here again.
  Future<void> _leave(VoidCallback go) async {
    final n = widget.session.offline.waiting.length;
    if (n > 0) {
      final sure = await showDialog<bool>(
        context: context,
        builder: (c) => AlertDialog(
          title: Text('$n ${n == 1 ? 'order is' : 'orders are'} not sent yet'),
          content: const Text('They stay on this phone and are sent when '
              'someone of this restaurant logs in here with internet. Do not '
              'uninstall the app before that.'),
          actions: [
            TextButton(
                onPressed: () => Navigator.pop(c, false),
                child: const Text('Back')),
            FilledButton(
                onPressed: () => Navigator.pop(c, true),
                child: const Text('Log out anyway')),
          ],
        ),
      );
      if (sure != true || !mounted) return;
    }
    go();
    Navigator.of(context).popUntil((r) => r.isFirst);
  }

  Future<void> _testPrint() => _try(() async {
        final bytes = EscPosBuilder().init().lines(const [
          ReceiptLine('Printer test',
              align: ReceiptAlign.center, bold: true, big: true),
          ReceiptLine('------------------------------------------------'),
          ReceiptLine('This line of dashes must fit on one row.'),
          ReceiptLine('------------------------------------------------'),
        ]).feed().cut().build();
        await widget.session.printer.printBytes(bytes,
            address: widget.session.settings.printerAddress);
        if (mounted) showInfo(context, 'Sent to the printer.');
      });

  @override
  Widget build(BuildContext context) {
    final session = widget.session;
    return Scaffold(
      appBar: AppBar(title: const Text('Settings')),
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              TextField(
                controller: _baseUrl,
                keyboardType: TextInputType.url,
                autocorrect: false,
                decoration: const InputDecoration(
                  labelText: 'Core server base URL',
                  hintText: ApiSettings.defaultBaseUrl,
                  helperText:
                      'Emulator: http://10.0.2.2:8787. Physical phone: '
                      'http://<PC LAN IP>:8787 (same Wi-Fi, test build).',
                ),
              ),
              const SizedBox(height: 16),
              TextField(
                controller: _slug,
                autocorrect: false,
                textCapitalization: TextCapitalization.none,
                decoration: const InputDecoration(
                  labelText: 'Restaurant slug',
                  hintText: 'demo-dosa-house',
                  helperText:
                      'Required for OTP login/activation (tenantSlug).',
                ),
              ),
              const SizedBox(height: 16),
              const SizedBox(height: 20),
              FilledButton(onPressed: _save, child: const Text('Save')),
              const SizedBox(height: 32),
              Text('Printer (80mm Bluetooth)',
                  style: Theme.of(context).textTheme.titleMedium),
              ListTile(
                contentPadding: EdgeInsets.zero,
                title: Text(session.settings.printerAddress.isEmpty
                    ? 'No printer chosen'
                    : session.settings.printerAddress),
                subtitle: const Text('Pair it in Android Bluetooth settings '
                    'first. Without one, tickets show on screen.'),
                trailing: TextButton(
                    onPressed: _choosePrinter, child: const Text('Choose')),
              ),
              OutlinedButton.icon(
                onPressed: session.settings.printerAddress.isEmpty
                    ? null
                    : _testPrint,
                icon: const Icon(Icons.print),
                label: const Text('Print a test page'),
              ),
              if (session.isLoggedIn && session.role != StaffRole.delivery)
                SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Print KOTs automatically on this phone'),
                  subtitle: const Text('Switch on for one phone only, and '
                      'keep the app open on it.'),
                  value: session.kotPrinter.enabled,
                  onChanged: (v) =>
                      _try(() => session.kotPrinter.setEnabled(v)),
                ),
              const SizedBox(height: 32),
              if (session.isLoggedIn) ...[
                OutlinedButton.icon(
                  onPressed: () => _leave(session.logout),
                  icon: const Icon(Icons.logout),
                  label: const Text('Log out'),
                ),
                const SizedBox(height: 12),
              ],
              OutlinedButton.icon(
                onPressed: () => _leave(session.resetActivation),
                icon: const Icon(Icons.restart_alt),
                label: const Text('Reset activation (new code)'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
