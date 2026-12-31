// Small Android helpers behind platform channels (MainActivity.kt). All of
// them do nothing where the Android side is absent, such as in tests.
import 'package:flutter/services.dart';

/// One encrypted text value kept across restarts (Android Keystore).
abstract interface class SecureStore {
  Future<String?> read();
  Future<void> write(String value);
}

class MemorySecureStore implements SecureStore {
  MemorySecureStore([this.value]);
  String? value;
  @override
  Future<String?> read() async => value;
  @override
  Future<void> write(String v) async => value = v;
}

class KeystoreSecureStore implements SecureStore {
  KeystoreSecureStore([this.name = 'session']);

  /// 'session' (login and settings) or 'offline' (orders that still wait).
  final String name;
  static const _channel = MethodChannel('plotfarms/secure_store');
  @override
  Future<String?> read() =>
      _quiet(() => _channel.invokeMethod<String>('read', {'name': name}));
  @override
  Future<void> write(String value) {
    Future<void> run() =>
        _channel.invokeMethod<void>('write', {'name': name, 'value': value});
    // A login that was not saved means logging in again. An order that was
    // not saved is a lost sale, so that failure must be seen.
    return name == 'offline' ? run() : _quiet(run);
  }
}

abstract final class Device {
  static const _channel = MethodChannel('plotfarms/device');

  /// Opens the dialler; the person presses call.
  static Future<bool> dial(String phone) =>
      _open(Uri(scheme: 'tel', path: phone));
  static Future<bool> map(String address) =>
      _open(Uri.parse('geo:0,0?q=${Uri.encodeComponent(address)}'));
  static Future<void> keepScreenOn(bool on) =>
      _quiet(() => _channel.invokeMethod<void>('keepScreenOn', {'on': on}));
  static Future<void> chime() =>
      _quiet(() => _channel.invokeMethod<void>('chime'));

  /// Puts a text file in the phone's Downloads. False before Android 10.
  static Future<bool> saveDownload(
          String filename, String mimeType, String content) async =>
      await _quiet(() => _channel.invokeMethod<bool>('saveDownload',
          {'filename': filename, 'mimeType': mimeType, 'content': content})) ??
      false;

  static Future<bool> _open(Uri uri) async =>
      await _quiet(() =>
          _channel.invokeMethod<bool>('open', {'uri': uri.toString()})) ??
      false;
}

Future<T?> _quiet<T>(Future<T?> Function() call) async {
  try {
    return await call();
  } on MissingPluginException {
    return null;
  } on PlatformException {
    return null; // e.g. a damaged Keystore: the person just logs in again.
  }
}
