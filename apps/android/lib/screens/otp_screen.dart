import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../state/app_session.dart';
import '../widgets/common.dart';

/// Returning owner/staff login (no activation code):
/// POST /api/auth/otp/request {phone, tenantSlug} then
/// POST /api/auth/otp/verify {phone, tenantSlug, code}.
/// The backend also logs customers in this way; the api client rejects
/// non-staff roles so customers never reach staff screens.
class OtpScreen extends StatefulWidget {
  const OtpScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<OtpScreen> createState() => _OtpScreenState();
}

class _OtpScreenState extends State<OtpScreen> {
  late final TextEditingController _slug;
  final _phone = TextEditingController(text: '+91');
  final _otp = TextEditingController();
  final _email = TextEditingController();
  bool _askEmail = false;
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
    _otp.dispose();
    _email.dispose();
    super.dispose();
  }

  String get _tenantSlug => _slug.text.trim().toLowerCase();
  String get _phoneNumber => _phone.text.trim();

  Future<void> _request() async {
    if (_tenantSlug.isEmpty) {
      showInfo(context, 'Enter the restaurant slug (e.g. demo-dosa-house).');
      return;
    }
    if (_phoneNumber.length < 10) {
      showInfo(context, 'Enter your mobile number with country code.');
      return;
    }
    setState(() => _busy = true);
    try {
      final result = await widget.session.api.requestOtp(
        phone: _phoneNumber,
        tenantSlug: _tenantSlug,
        email: _email.text.trim(),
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
              : codeSentText(_email.text.trim(), result.expiresInMinutes));
    } catch (e) {
      if (mounted && isEmailNeeded(e)) setState(() => _askEmail = true);
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _verify() async {
    setState(() => _busy = true);
    try {
      final auth = await widget.session.api.verifyOtp(
        phone: _phoneNumber,
        tenantSlug: _tenantSlug,
        code: _otp.text.trim(),
      );
      widget.session.login(auth, tenantSlug: _tenantSlug);
      await widget.session.loadTenantConfig();
      if (mounted) Navigator.of(context).popUntil((r) => r.isFirst);
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('OTP login')),
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text('Owner / staff login',
                  style: Theme.of(context).textTheme.headlineSmall),
              const SizedBox(height: 8),
              const Text(
                  'Use the mobile number registered for your restaurant.'),
              const SizedBox(height: 24),
              TextField(
                controller: _slug,
                autocorrect: false,
                textCapitalization: TextCapitalization.none,
                decoration: const InputDecoration(
                  labelText: 'Restaurant slug',
                  hintText: 'demo-dosa-house',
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
              if (_askEmail) LoginEmailField(_email),
              if (!_otpSent)
                FilledButton(
                  onPressed: _busy ? null : _request,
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
                  onPressed: _busy ? null : _verify,
                  child: Text(_busy ? 'Verifying…' : 'Verify & login'),
                ),
                TextButton(
                  onPressed: _busy ? null : _request,
                  child: const Text('Resend OTP'),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
