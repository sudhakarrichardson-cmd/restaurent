// Bluetooth printer transport abstraction.
// - FakePrinterTransport: records bytes (tests + on-screen preview mode).
// - MethodChannelPrinterTransport: platform-channel STUB. The Android side
//   (Kotlin Bluetooth SPP/RFCOMM, UUID 00001101-0000-1000-8000-00805F9B34FB)
//   is NOT in this repo yet — no android/ folder exists until
//   `flutter create` runs on the owner machine. Calling it before the
//   Kotlin handler is added throws PrinterUnavailable with instructions;
//   it never silently pretends a print happened. See README for the exact
//   MainActivity handler contract + manifest permissions.
import 'package:flutter/services.dart';

class PrinterUnavailable implements Exception {
  PrinterUnavailable(this.message);
  final String message;
  @override
  String toString() => message;
}

abstract interface class PrinterTransport {
  Future<void> printBytes(List<int> bytes, {required String address});
}

class FakePrinterTransport implements PrinterTransport {
  final List<List<int>> printedJobs = [];
  String? lastAddress;
  @override
  Future<void> printBytes(List<int> bytes, {required String address}) async {
    printedJobs.add(List<int>.of(bytes));
    lastAddress = address;
  }
}

class MethodChannelPrinterTransport implements PrinterTransport {
  static const _channel = MethodChannel('plotfarms/printer');
  @override
  Future<void> printBytes(List<int> bytes, {required String address}) async {
    if (address.trim().isEmpty) {
      throw PrinterUnavailable(
          'No printer Bluetooth address set. Add it in Settings '
          '(pair the 80mm printer in Android Bluetooth settings first).');
    }
    try {
      await _channel.invokeMethod<void>('printBytes', {
        'address': address.trim(),
        'bytes': Uint8List.fromList(bytes),
      });
    } on MissingPluginException {
      throw PrinterUnavailable(
          'Bluetooth printer handler not installed in this build yet '
          '(Kotlin platform channel pending — see apps/android/README.md). '
          'Use Preview to verify the receipt layout.');
    } on PlatformException catch (e) {
      throw PrinterUnavailable('Printer error: ${e.message ?? e.code}');
    }
  }
}
