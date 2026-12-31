import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../api/models.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../widgets/common.dart';
import 'otp_screen.dart';
import 'settings_screen.dart';

/// 16-character activation code, displayed grouped XXXX-XXXX-XXXX-XXXX.
/// Pure helper (unit-tested): strips separators, uppercases, regroups.
String formatActivationCode(String input) {
  final raw = input.replaceAll(RegExp(r'[^A-Za-z0-9]'), '').toUpperCase();
  final clipped = raw.length > 16 ? raw.substring(0, 16) : raw;
  final parts = <String>[];
  for (var i = 0; i < clipped.length; i += 4) {
    parts.add(clipped.substring(i, i + 4 > clipped.length ? clipped.length : i + 4));
  }
  return parts.join('-');
}

String normalizeActivationCode(String input) =>
    input.replaceAll(RegExp(r'[^A-Za-z0-9]'), '').toUpperCase();

class ActivationCodeFormatter extends TextInputFormatter {
  @override
  TextEditingValue formatEditUpdate(
      TextEditingValue oldValue, TextEditingValue newValue) {
    final formatted = formatActivationCode(newValue.text);
    return TextEditingValue(
      text: formatted,
      selection: TextSelection.collapsed(offset: formatted.length),
    );
  }
}

/// Activation against the actual backend flow:
/// 1. Restaurant slug + phone + activation code on one screen.
/// 2. "Send OTP" -> POST /api/auth/otp/request {phone, tenantSlug}
///    (dev backend returns devOtp, shown + auto-filled).
/// 3. "Activate" -> POST /api/auth/activation/redeem
///    {code, phone, otp, deviceInstallationId}.
///    Owner/staff-invite code: OTP consumed, session token returned.
///    Reusable restaurant/demo code: no token; a login code is sent and
///    the existing member logs in with that.
class ActivationScreen extends StatefulWidget {
  const ActivationScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<ActivationScreen> createState() => _ActivationScreenState();
}

class _ActivationScreenState extends State<ActivationScreen> {
  late final TextEditingController _slug;
  final _phone = TextEditingController(text: '+91');
  final _code = TextEditingController();
  final _otp = TextEditingController();
  final _email = TextEditingController();
  bool _askEmail = false;
  /// The code was a reusable one: a normal login code finishes it.
  ActivationResult? _reusable;
  bool _otpSent = false;
  bool _busy = false;
  String? _devOtp;

  @override
  void initState() {
    super.initState();
    _slug = TextEditingController(text: widget.session.settings.tenantSlug);
  }

  @override
  void dispose() {
    _slug.dispose();
    _phone.dispose();
    _code.dispose();
    _otp.dispose();
    _email.dispose();
    super.dispose();
  }

  String get _tenantSlug => _slug.text.trim().toLowerCase();
  String get _phoneNumber => _phone.text.trim();

  bool _validateBasics({required bool needCode}) {
    if (_tenantSlug.isEmpty) {
      showInfo(context,
          'Enter the restaurant slug (given with your activation code, '
          'e.g. demo-dosa-house).');
      return false;
    }
    if (_phoneNumber.length < 10) {
      showInfo(context, 'Enter your mobile number with country code.');
      return false;
    }
    if (needCode && normalizeActivationCode(_code.text).length != 16) {
      showInfo(context, 'Enter the full 16-character activation code.');
      return false;
    }
    return true;
  }

  Future<void> _requestOtp() async {
    if (!_validateBasics(needCode: false)) return;
    setState(() => _busy = true);
    try {
      final result = await widget.session.api.requestOtp(
        phone: _phoneNumber,
        tenantSlug: _tenantSlug,
        email: _email.text.trim(),
        purpose: _reusable == null ? 'activation' : 'login',
      );
      widget.session.settings.tenantSlug = _tenantSlug;
      if (!mounted) return;
      setState(() {
        _otpSent = true;
        _devOtp = result.devOtp;
        _otp.text = result.devOtp ?? '';
      });
      showInfo(
          context,
          result.devOtp != null
              ? 'Dev mode OTP filled in below.'
              : codeSentText(_email.text.trim(), result.expiresInMinutes,
                  activation: _reusable == null));
    } catch (e) {
      if (mounted && isEmailNeeded(e)) setState(() => _askEmail = true);
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _activate() async {
    if (!_validateBasics(needCode: true)) return;
    final otp = _otp.text.trim();
    if (otp.isEmpty) {
      showInfo(context, 'Enter the OTP you received.');
      return;
    }
    setState(() => _busy = true);
    try {
      final api = widget.session.api;
      final reusable = _reusable;
      if (reusable != null) {
        final auth = await api.verifyOtp(
            phone: _phoneNumber, tenantSlug: _tenantSlug, code: otp);
        widget.session
            .login(auth, tenantSlug: _tenantSlug, demo: reusable.isDemo);
        await widget.session.loadTenantConfig();
        return;
      }
      final result = await api.redeemActivationCode(
        code: normalizeActivationCode(_code.text),
        phone: _phoneNumber,
        otp: otp,
      );
      widget.session.deviceCredential = result.deviceCredential;
      final redeemed = result.toAuthSession(tenantSlug: _tenantSlug);
      if (redeemed != null) {
        // Owner/staff-invite code: membership minted, already logged in.
        widget.session.login(redeemed, tenantSlug: _tenantSlug);
      } else {
        // Restaurant/demo code: it opens no account. The person logs in
        // with a normal login code, which goes to their saved address.
        _reusable = result;
        await _requestOtp();
        return;
      }
      await widget.session.loadTenantConfig();
      // main() routing rebuilds to role home once isLoggedIn.
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _qrPlaceholder() {
    showDialog<void>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Scan QR code'),
        content: const Text(
            'Scanning is not available yet. Type the 16-character code '
            'printed under the QR code.'),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(c), child: const Text('OK')),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('PlotFarms-Restaurent'),
        actions: [
          IconButton(
            icon: const Icon(Icons.settings),
            tooltip: 'Server settings',
            onPressed: () async {
              await Navigator.of(context).push(MaterialPageRoute<void>(
                  builder: (_) => SettingsScreen(session: widget.session)));
              // Show the restaurant and server that were just saved.
              if (mounted) {
                setState(() => _slug.text = widget.session.settings.tenantSlug);
              }
            },
          ),
        ],
      ),
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const SizedBox(height: 24),
              const Icon(Icons.storefront,
                  size: 64, color: RuchiTokens.primary),
              const SizedBox(height: 16),
              Text('Activate this device',
                  style: Theme.of(context).textTheme.headlineSmall,
                  textAlign: TextAlign.center),
              const SizedBox(height: 8),
              const Text(
                'Enter your restaurant slug, mobile number and the '
                'activation code given for your restaurant. We send '
                'you a login code (OTP) first; the activation code alone gives no access '
                'to orders or money.',
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 28),
              if (widget.session.signedOutMessage != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 16),
                  child: Text(widget.session.signedOutMessage!,
                      textAlign: TextAlign.center,
                      style: const TextStyle(color: RuchiTokens.danger)),
                ),
              TextField(
                controller: _slug,
                autocorrect: false,
                textCapitalization: TextCapitalization.none,
                decoration: const InputDecoration(
                  labelText: 'Restaurant slug',
                  hintText: 'demo-dosa-house',
                  helperText: 'Given with your activation code.',
                ),
              ),
              const SizedBox(height: 16),
              TextField(
                controller: _phone,
                keyboardType: TextInputType.phone,
                decoration: const InputDecoration(
                    labelText: 'Mobile number', hintText: '+91XXXXXXXXXX'),
              ),
              const SizedBox(height: 16),
              TextField(
                controller: _code,
                textCapitalization: TextCapitalization.characters,
                autocorrect: false,
                inputFormatters: [ActivationCodeFormatter()],
                style: const TextStyle(
                    fontSize: 22, letterSpacing: 2, fontWeight: FontWeight.w600),
                textAlign: TextAlign.center,
                decoration: const InputDecoration(
                  labelText: 'Activation code',
                  hintText: 'XXXX-XXXX-XXXX-XXXX',
                ),
              ),
              const SizedBox(height: 16),
              if (_askEmail) LoginEmailField(_email),
              if (!_otpSent)
                FilledButton(
                  onPressed: _busy ? null : _requestOtp,
                  child: Text(_busy ? 'Sending…' : 'Send OTP'),
                )
              else ...[
                TextField(
                  controller: _otp,
                  keyboardType: TextInputType.number,
                  inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                  style: const TextStyle(fontSize: 24, letterSpacing: 6),
                  textAlign: TextAlign.center,
                  decoration: const InputDecoration(labelText: 'OTP'),
                ),
                if (_devOtp != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text('Dev mode OTP: $_devOtp',
                        textAlign: TextAlign.center),
                  ),
                const SizedBox(height: 16),
                FilledButton(
                  onPressed: _busy ? null : _activate,
                  child: Text(_busy
                      ? 'Please wait…'
                      : _reusable == null ? 'Activate' : 'Log in'),
                ),
                TextButton(
                  onPressed: _busy ? null : _requestOtp,
                  child: const Text('Resend OTP'),
                ),
              ],
              const SizedBox(height: 12),
              OutlinedButton.icon(
                onPressed: _qrPlaceholder,
                icon: const Icon(Icons.qr_code_scanner),
                label: const Text('Scan QR instead'),
              ),
              const SizedBox(height: 8),
              TextButton(
                onPressed: _busy
                    ? null
                    : () => Navigator.of(context).push(MaterialPageRoute<void>(
                        builder: (_) =>
                            OtpScreen(session: widget.session))),
                child: const Text('Already activated? Log in with OTP'),
              ),
              const SizedBox(height: 16),
              Text('Server: ${widget.session.settings.baseUrl}',
                  textAlign: TextAlign.center,
                  style: const TextStyle(color: RuchiTokens.inkMuted)),
            ],
          ),
        ),
      ),
    );
  }
}
