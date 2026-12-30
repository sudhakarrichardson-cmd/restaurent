// Bluetooth printer transport. The Android side is BluetoothPrinter.kt
// (classic Bluetooth serial port, paired printers only). A failed print
// always throws PrinterUnavailable; it never pretends to have printed.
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

class PairedPrinter {
  const PairedPrinter(this.name, this.address);
  final String name, address;
}

class MethodChannelPrinterTransport implements PrinterTransport {
  static const _channel = MethodChannel('plotfarms/printer');

  /// Devices already paired in Android's Bluetooth settings.
  Future<List<PairedPrinter>> paired() => _guard(() async {
        final rows =
            await _channel.invokeListMethod<Map<Object?, Object?>>('pairedPrinters');
        return [
          for (final r in rows ?? const <Map<Object?, Object?>>[])
            PairedPrinter('${r['name'] ?? ''}', '${r['address'] ?? ''}'),
        ];
      });

  Future<T> _guard<T>(Future<T> Function() call) async {
    try {
      return await call();
    } on MissingPluginException {
      throw PrinterUnavailable('Bluetooth printing works in the Android app only.');
    } on PlatformException catch (e) {
      throw PrinterUnavailable(e.message ?? e.code);
    }
  }

  @override
  Future<void> printBytes(List<int> bytes, {required String address}) async {
    if (address.trim().isEmpty) {
      throw PrinterUnavailable('No printer chosen yet. Choose one in Settings.');
    }
    await _guard(() => _channel.invokeMethod<void>('printBytes', {
          'address': address.trim(),
          'bytes': Uint8List.fromList(bytes),
        }));
  }
}
