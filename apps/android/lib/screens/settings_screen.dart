import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../state/app_session.dart';
import '../widgets/common.dart';

/// Server base URL + restaurant slug + printer Bluetooth address +
/// session actions.
/// In-memory only in this slice (no persistence plugin) — re-enter after
/// app restart until secure storage lands; documented in README.
class SettingsScreen extends StatefulWidget {
  const SettingsScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  late final TextEditingController _baseUrl;
  late final TextEditingController _slug;
  late final TextEditingController _printer;

  @override
  void initState() {
    super.initState();
    _baseUrl = TextEditingController(text: widget.session.settings.baseUrl);
    _slug = TextEditingController(text: widget.session.settings.tenantSlug);
    _printer =
        TextEditingController(text: widget.session.settings.printerAddress);
  }

  @override
  void dispose() {
    _baseUrl.dispose();
    _slug.dispose();
    _printer.dispose();
    super.dispose();
  }

  void _save() {
    widget.session.settings.baseUrl = _baseUrl.text.trim();
    widget.session.settings.tenantSlug = _slug.text.trim().toLowerCase();
    widget.session.settings.printerAddress = _printer.text.trim();
    showInfo(context, 'Settings saved for this session.');
  }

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
                      'http://<PC LAN IP>:8787 (same Wi-Fi).',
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
              TextField(
                controller: _printer,
                autocorrect: false,
                textCapitalization: TextCapitalization.characters,
                decoration: const InputDecoration(
                  labelText: 'Printer Bluetooth address (80mm)',
                  hintText: '00:11:22:33:44:55',
                  helperText:
                      'Pair printer in Android Bluetooth settings first. '
                      'Empty = print preview only.',
                ),
              ),
              const SizedBox(height: 20),
              FilledButton(onPressed: _save, child: const Text('Save')),
              const SizedBox(height: 32),
              if (session.isLoggedIn) ...[
                OutlinedButton.icon(
                  onPressed: () {
                    session.logout();
                    Navigator.of(context).popUntil((r) => r.isFirst);
                  },
                  icon: const Icon(Icons.logout),
                  label: const Text('Log out'),
                ),
                const SizedBox(height: 12),
              ],
              OutlinedButton.icon(
                onPressed: () {
                  session.resetActivation();
                  Navigator.of(context).popUntil((r) => r.isFirst);
                },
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
