import 'dart:async';

import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../offline/money.dart';
import '../offline/offline_desk.dart';
import '../state/app_session.dart';
import '../theme/ruchi_theme.dart';
import '../printer/receipts.dart';
import '../widgets/common.dart';
import '../widgets/dishes.dart';
import '../widgets/extras.dart';
import '../widgets/ops.dart';
import '../widgets/qr_view.dart';
import 'offline_screen.dart';

/// Manual phone/walk-in order entry (owner/manager/cashier only — the tab
/// does not exist for chef/delivery and the backend tool refuses them).
/// Same server price/GST/slot pipeline as customer web + PA: this screen
/// sends item/variant/add-on ids + qty only, shows the server cart_quote
/// bill, and submits order_manual_create with one idempotency key per
/// entry form (double-tap/retry cannot duplicate; collected payment is
/// atomic server-side). Confirming is the acceptance (FR-MAN-07): ASAP ->
/// accepted + KOT immediately, scheduled -> scheduled. Walk-in takeaway
/// name/phone optional (anonymous counter order); owner picks the branch,
/// manager/cashier stay on their assigned branch. Selling prices only —
/// bought price/margin never appear in order entry.
class ManualOrderScreen extends StatefulWidget {
  const ManualOrderScreen({super.key, required this.session});
  final AppSession session;
  @override
  State<ManualOrderScreen> createState() => _ManualOrderScreenState();
}

class _ManualOrderScreenState extends State<ManualOrderScreen> {
  final _name = TextEditingController();
  final _phone = TextEditingController();
  final _line1 = TextEditingController();
  final _area = TextEditingController();
  final _pincode = TextEditingController();
  final _note = TextEditingController();

  String _entry = 'phone';
  String _orderType = 'delivery';
  String _paymentChoice = 'cash';
  bool _collected = false;
  String? _slotId;
  String? _branchId;
  List<MenuItem> _items = const [];
  List<SlotOption> _slots = const [];
  final _basket = Basket();
  final _add = Extras();
  int? _quoteTotalPaise;

  /// The server's last answer: the quote, points and what is not allowed.
  Json _answer = const {};
  int _asked = 0;
  Timer? _typing;
  bool _loading = true;

  /// Shown from the copy on this phone, because the server is not reachable.
  bool _offline = false;
  bool _placing = false;
  String? _error;
  String _idempotencyKey = newUuid();

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _typing?.cancel();
    for (final c in [_name, _phone, _line1, _area, _pincode, _note]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      List<MenuItem> items;
      var offline = false;
      try {
        items = await widget.session.api.menuItems();
      } on ApiException catch (e) {
        if (!e.isConnection || !widget.session.offline.ready) rethrow;
        items = widget.session.offline.menu;
        offline = true;
      }
      _branchId ??= widget.session.branchId ??
          widget.session.tenantConfig?.branchId;
      List<SlotOption> slots = const [];
      try {
        if (!offline) {
          slots = await widget.session.api
              .availableSlots(branchId: _effectiveBranchId);
        }
      } catch (_) {
        // ASAP entry still works without the slot list.
      }
      if (!mounted) return;
      setState(() {
        _offline = offline;
        _items = items.where((i) => i.isAvailable).toList();
        _slots = slots;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = errorText(e);
      });
    }
  }

  bool get _isOwner => widget.session.role == StaffRole.owner;
  String? get _effectiveBranchId =>
      _isOwner ? _branchId : widget.session.branchId;
  bool get _customerRequired =>
      !(_entry == 'walk_in' && _orderType == 'takeaway');
  List<BranchOption> get _branches =>
      (widget.session.tenantConfig?.branches ?? const [])
          .where((b) => b.isActive)
          .toList();

  Future<void> _reloadSlots() async {
    try {
      final slots = await widget.session.api
          .availableSlots(branchId: _effectiveBranchId);
      if (mounted) {
        setState(() {
          _slots = slots;
          _slotId = null;
        });
      }
    } catch (_) {
      // ASAP entry still works without the slot list.
    }
  }

  List<Json> _payloadLines() => _basket.payload(_items);

  /// The phone number decides points and limits on a coupon.
  Json get _extras => _offline
      ? const {}
      : {..._add.toJson(), if (_phoneOk) 'customerPhone': _phone.text.trim()};
  bool get _phoneOk => _phone.text.trim().length >= 10;

  Future<void> _refreshQuote() async {
    final lines = _payloadLines();
    final mine = ++_asked;
    if (lines.isEmpty || _basket.missing(_items) != null) {
      setState(() {
        _quoteTotalPaise = null;
        _answer = const {};
      });
      return;
    }
    try {
      final answer = await widget.session.api.cartQuote(
          lines: lines,
          orderType: _orderType,
          branchId: _effectiveBranchId,
          extras: _extras);
      // A slower, older answer must not replace a newer one.
      if (!mounted || mine != _asked) return;
      setState(() {
        _answer = answer;
        _quoteTotalPaise = answer.object('quote').whole('grand_total_paise');
        _offline = false;
      });
      final problem = answer.maybe('couponError');
      if (problem != null) {
        setState(() => _add.coupon = null);
        showError(context, problem);
      }
    } on ApiException catch (e) {
      final desk = widget.session.offline;
      if (e.isConnection && desk.ready) {
        try {
          final q = desk.quote(lines, _orderType);
          if (mounted) {
            setState(() {
              _quoteTotalPaise = q['grand_total_paise'] as int;
              _answer = const {};
              _offline = true;
              _slotId = null;
            });
          }
        } on MoneyException catch (e) {
          if (mounted) showError(context, e);
        }
        return;
      }
      if (mounted) showError(context, e);
    }
  }

  /// Shown while the customer pays at the counter.
  String? get _upi => !_collected || _paymentChoice != 'upi' || _offline
      ? null
      : upiLink(widget.session.tenantConfig, _quoteTotalPaise ?? 0,
          widget.session.tenantName);

  String get _paymentMethod => _orderType == 'delivery'
      ? (_paymentChoice == 'upi' ? 'upi_on_delivery' : 'cash_on_delivery')
      : 'pay_at_counter';

  Future<void> _submit() async {
    if (_placing) return;
    final lines = _payloadLines();
    if (_customerRequired &&
        (_name.text.trim().isEmpty || _phone.text.trim().length < 10)) {
      showError(context,
          'Enter customer name and a valid phone number (optional only for walk-in takeaway).');
      return;
    }
    if (lines.isEmpty) {
      showError(context, 'Add at least one item.');
      return;
    }
    final missing = _basket.missing(_items);
    if (missing != null) {
      showError(context, missing);
      return;
    }
    if (_orderType == 'delivery' && _line1.text.trim().isEmpty) {
      showError(context, 'Enter the delivery address (house/street).');
      return;
    }
    setState(() => _placing = true);
    final address = _orderType == 'delivery'
        ? {
            'line1': _line1.text.trim(),
            'area': _area.text.trim().isEmpty ? null : _area.text.trim(),
            'city': _area.text.trim().isEmpty ? null : _area.text.trim(),
            'pincode':
                _pincode.text.trim().isEmpty ? null : _pincode.text.trim(),
          }
        : null;
    try {
      final result = await widget.session.api.manualOrderCreate(
        entry: _entry,
        branchId: _effectiveBranchId,
        customerName: _name.text.trim(),
        customerPhone: _phone.text.trim(),
        lines: lines,
        orderType: _orderType,
        paymentMethod: _paymentMethod,
        // The key it keeps if it has to wait on this phone, so an order whose
        // answer got lost never becomes two.
        idempotencyKey: 'offline:$_idempotencyKey',
        address: address,
        slotId: _slotId,
        paymentCollectedMethod: _collected ? _paymentChoice : null,
        note: _note.text.trim(),
        extras: _add.toJson(),
      );
      if (!mounted) return;
      showInfo(context,
          'Manual order ${result.orderNumber} ${result.state} · ${formatPaise(result.totalPaise)}');
      widget.session.tick.value++;
      unawaited(widget.session.kotPrinter.poll());
      _fresh();
    } on ApiException catch (e) {
      final desk = widget.session.offline;
      if (!e.isConnection || !desk.ready) {
        if (mounted) showError(context, e);
        return;
      }
      if (_slotId != null) {
        if (mounted) {
          showInfo(context, 'No internet. An order for later needs the '
              'internet; choose ASAP or try again.');
        }
        return;
      }
      if (!_add.isEmpty) {
        if (mounted) {
          showInfo(context, 'No internet. Discounts, coupons and points need '
              'the internet; remove them or try again.');
        }
        return;
      }
      await _keep(desk, lines, address);
    } catch (e) {
      // Keep _idempotencyKey: retrying this entry must not duplicate.
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _placing = false);
    }
  }

  /// Fresh form + fresh idempotency key for the next entry.
  void _fresh() => setState(() {
        _idempotencyKey = newUuid();
        _basket.clear();
        _add.clear();
        _answer = const {};
        _quoteTotalPaise = null;
        _collected = false;
        _slotId = null;
        for (final c in [_name, _phone, _line1, _area, _pincode, _note]) {
          c.clear();
        }
      });

  /// No internet: the order waits on this phone. The kitchen screen cannot
  /// show it now, so the person gives the ticket to the kitchen.
  Future<void> _keep(OfflineDesk desk, List<Json> lines, Json? address) async {
    final OfflineOrder kept;
    try {
      kept = await desk.capture(_idempotencyKey, {
        'entry': _entry,
        if (_effectiveBranchId != null) 'branchId': _effectiveBranchId,
        'customer': {
          if (_name.text.trim().isNotEmpty) 'name': _name.text.trim(),
          if (_phone.text.trim().isNotEmpty) 'phone': _phone.text.trim(),
        },
        'lines': lines,
        'orderType': _orderType,
        'paymentMethod': _paymentMethod,
        if (address != null) 'address': address,
        if (_collected) 'paymentCollected': {'method': _paymentChoice},
        if (_note.text.trim().isNotEmpty) 'note': _note.text.trim(),
      });
    } catch (e) {
      if (mounted) showError(context, e);
      return;
    }
    if (!mounted) return;
    _fresh();
    await showDialog<void>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Saved on this phone'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            const Text('No internet, so the kitchen screen does not show this '
                'order. Print the KOT or tell the kitchen. It is sent by '
                'itself when the internet is back.'),
            const SizedBox(height: 12),
            ListenableBuilder(
                listenable: desk,
                builder: (c, w) => OfflineOrderCard(widget.session, kept)),
          ]),
        ),
        actions: [
          FilledButton(
              onPressed: () => Navigator.pop(c), child: const Text('Done')),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_error != null) {
      return Center(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Text(_error!),
          const SizedBox(height: 12),
          FilledButton(onPressed: _load, child: const Text('Retry')),
        ]),
      );
    }
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        SegmentedButton<String>(
          segments: const [
            ButtonSegment(value: 'phone', label: Text('Phone')),
            ButtonSegment(value: 'walk_in', label: Text('Walk-in')),
          ],
          selected: {_entry},
          onSelectionChanged: (s) => setState(() => _entry = s.first),
        ),
        if (_isOwner && _branches.isNotEmpty) ...[
          const SizedBox(height: 12),
          DropdownButtonFormField<String>(
            isExpanded: true,
            initialValue: _branches.any((b) => b.id == _branchId)
                ? _branchId
                : _branches.first.id,
            decoration: const InputDecoration(labelText: 'Branch (owner)'),
            items: [
              for (final b in _branches)
                DropdownMenuItem(value: b.id, child: Text(b.name)),
            ],
            onChanged: (v) {
              setState(() => _branchId = v);
              _reloadSlots();
              _refreshQuote();
            },
          ),
        ],
        const SizedBox(height: 12),
        TextField(
          controller: _name,
          decoration: InputDecoration(
              labelText: _customerRequired
                  ? 'Customer name'
                  : 'Customer name / token (optional)'),
        ),
        TextField(
          controller: _phone,
          keyboardType: TextInputType.phone,
          onChanged: !Extras.any(widget.session)
              ? null
              : (_) {
                  _typing?.cancel();
                  _typing = Timer(const Duration(milliseconds: 600), () {
                    if (_basket.dishes > 0) _refreshQuote();
                  });
                },
          decoration: InputDecoration(
              labelText: _customerRequired
                  ? 'Customer phone'
                  : 'Customer phone (optional)'),
        ),
        const SizedBox(height: 12),
        SegmentedButton<String>(
          segments: const [
            ButtonSegment(value: 'delivery', label: Text('Delivery')),
            ButtonSegment(value: 'takeaway', label: Text('Takeaway')),
          ],
          selected: {_orderType},
          onSelectionChanged: (s) {
            setState(() => _orderType = s.first);
            _refreshQuote();
          },
        ),
        if (_orderType == 'delivery') ...[
          TextField(
            controller: _line1,
            decoration: const InputDecoration(labelText: 'House / street'),
          ),
          TextField(
            controller: _area,
            decoration: const InputDecoration(labelText: 'Area / locality'),
          ),
          TextField(
            controller: _pincode,
            keyboardType: TextInputType.number,
            decoration: const InputDecoration(labelText: 'Pincode'),
          ),
        ],
        const SizedBox(height: 12),
        DropdownButtonFormField<String?>(
          isExpanded: true,
          initialValue: _slotId,
          decoration: const InputDecoration(labelText: 'When'),
          items: [
            const DropdownMenuItem(value: null, child: Text('ASAP')),
            for (final s in _slots)
              DropdownMenuItem(
                value: s.id,
                child: Text(
                    '${formatWhen(s.startsAt)}${s.session != null ? ' · ${s.session}' : ''}'),
              ),
          ],
          onChanged: (v) => setState(() => _slotId = v),
        ),
        const SizedBox(height: 16),
        Text('Items', style: Theme.of(context).textTheme.titleMedium),
        for (final item in _items)
          DishCard(item, _basket, () {
            setState(() {});
            _refreshQuote();
          }),
        const SizedBox(height: 16),
        SegmentedButton<String>(
          segments: const [
            ButtonSegment(value: 'cash', label: Text('Cash')),
            ButtonSegment(value: 'upi', label: Text('UPI')),
          ],
          selected: {_paymentChoice},
          onSelectionChanged: (s) => setState(() => _paymentChoice = s.first),
        ),
        CheckboxListTile(
          contentPadding: EdgeInsets.zero,
          title: const Text('Payment already collected'),
          value: _collected,
          onChanged: (v) => setState(() => _collected = v ?? false),
        ),
        TextField(
          controller: _note,
          decoration:
              const InputDecoration(labelText: 'Note for kitchen (optional)'),
        ),
        if (Extras.any(widget.session) && _basket.dishes > 0)
          ExtrasBox(
              session: widget.session,
              extras: _add,
              answer: _answer,
              onChanged: () {
                setState(() {});
                _refreshQuote();
              }),
        const SizedBox(height: 16),
        if (_basket.missing(_items) case final String missing)
          Text(missing, style: const TextStyle(color: RuchiTokens.danger)),
        if (_answer.object('quote').object('discount').whole('amount_paise') > 0)
          QuoteLines(_answer.object('quote')),
        if (_upi case final String upi)
          Center(
            child: Column(children: [
              QrView(upi, label: 'UPI QR code'),
              const Text('The customer scans this and pays the exact amount.'),
              const SizedBox(height: 12),
            ]),
          ),
        if (_quoteTotalPaise != null)
          Text('Bill (${_offline ? 'no internet' : 'server quote'}): ${formatPaise(_quoteTotalPaise!)}',
              style: Theme.of(context).textTheme.titleMedium),
        const SizedBox(height: 8),
        FilledButton(
          onPressed: _placing ? null : _submit,
          child: Text(_placing ? 'Placing…' : 'Place manual order'),
        ),
      ],
    );
  }
}
