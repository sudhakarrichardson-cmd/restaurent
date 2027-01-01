// A small QR code encoder (ISO/IEC 18004): byte mode, error correction M,
// versions 1 to 20 (up to 666 bytes). Written here because the app takes no
// packages from outside. test/qr_test.dart checks it against known codes.
import 'dart:convert';

class QrCode {
  QrCode._(this.size)
      : _dark = List.generate(size, (_) => List.filled(size, false)),
        _fixed = List.generate(size, (_) => List.filled(size, false));

  final int size;
  final List<List<bool>> _dark, _fixed;
  bool isDark(int row, int col) => _dark[row][col];

  // For error correction M, by version.
  static const _eccPerBlock = [
    0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, //
    30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
  ];
  static const _blocks = [
    0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, //
    5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
  ];

  /// All codewords, data and error correction together.
  static int _codewords(int version) {
    var bits = (16 * version + 128) * version + 64;
    if (version >= 2) {
      final align = version ~/ 7 + 2;
      bits -= (25 * align - 10) * align - 55;
      if (version >= 7) bits -= 36;
    }
    return bits ~/ 8;
  }

  static int _dataCodewords(int v) =>
      _codewords(v) - _eccPerBlock[v] * _blocks[v];

  factory QrCode(String text) {
    final data = utf8.encode(text);
    var version = 1;
    while (4 + (version < 10 ? 8 : 16) + data.length * 8 >
        _dataCodewords(version) * 8) {
      if (++version == _blocks.length) {
        throw ArgumentError('too long for a QR code');
      }
    }
    final bits = <int>[];
    void put(int value, int length) {
      for (var i = length - 1; i >= 0; i--) {
        bits.add(value >> i & 1);
      }
    }

    put(4, 4); // byte mode
    put(data.length, version < 10 ? 8 : 16);
    for (final b in data) {
      put(b, 8);
    }
    final room = _dataCodewords(version) * 8;
    put(0, room - bits.length < 4 ? room - bits.length : 4);
    while (bits.length % 8 != 0) {
      bits.add(0);
    }
    for (var pad = 0xEC; bits.length < room; pad ^= 0xEC ^ 0x11) {
      put(pad, 8);
    }
    final bytes = [
      for (var i = 0; i < bits.length; i += 8)
        bits.sublist(i, i + 8).fold(0, (a, b) => a << 1 | b),
    ];

    final qr = QrCode._(version * 4 + 17).._drawFixed(version);
    qr._place(_withCorrection(bytes, version));
    var best = 0, lowest = -1;
    for (var mask = 0; mask < 8; mask++) {
      qr
        .._mask(mask)
        .._format(mask);
      final p = qr._penalty();
      if (lowest < 0 || p < lowest) (best, lowest) = (mask, p);
      qr._mask(mask); // takes it off again
    }
    return qr
      .._mask(best)
      .._format(best);
  }

  // ------------------------------------------------------ error correction --
  static int _times(int a, int b) {
    var z = 0;
    for (var i = 7; i >= 0; i--) {
      z = z << 1 ^ (z >> 7) * 0x11D;
      z ^= (b >> i & 1) * a;
    }
    return z;
  }

  static List<int> _withCorrection(List<int> data, int version) {
    final blocks = _blocks[version], ecc = _eccPerBlock[version];
    final all = _codewords(version);
    final short = blocks - all % blocks, shortLength = all ~/ blocks;
    final divisor = List.filled(ecc, 0)..[ecc - 1] = 1;
    for (var i = 0, root = 1; i < ecc; i++, root = _times(root, 2)) {
      for (var j = 0; j < ecc; j++) {
        divisor[j] =
            _times(divisor[j], root) ^ (j + 1 < ecc ? divisor[j + 1] : 0);
      }
    }
    final parts = <List<int>>[], fixes = <List<int>>[];
    for (var i = 0, at = 0; i < blocks; i++) {
      final n = shortLength - ecc + (i < short ? 0 : 1);
      final part = data.sublist(at, at += n);
      final rest = List.filled(ecc, 0, growable: true);
      for (final b in part) {
        final factor = b ^ rest.removeAt(0);
        rest.add(0);
        for (var j = 0; j < ecc; j++) {
          rest[j] ^= _times(divisor[j], factor);
        }
      }
      parts.add(part);
      fixes.add(rest);
    }
    return [
      for (var i = 0; i <= shortLength - ecc; i++)
        for (final p in parts)
          if (i < p.length) p[i],
      for (var i = 0; i < ecc; i++)
        for (final f in fixes) f[i],
    ];
  }

  // --------------------------------------------------------------- drawing --
  void _set(int row, int col, bool dark) {
    _dark[row][col] = dark;
    _fixed[row][col] = true;
  }

  void _drawFixed(int version) {
    for (var i = 0; i < size; i++) {
      _set(6, i, i.isEven);
      _set(i, 6, i.isEven);
    }
    for (final (r, c) in [(3, 3), (3, size - 4), (size - 4, 3)]) {
      for (var y = -4; y <= 4; y++) {
        for (var x = -4; x <= 4; x++) {
          final far = y.abs() > x.abs() ? y.abs() : x.abs();
          final row = r + y, col = c + x;
          if (row >= 0 && row < size && col >= 0 && col < size) {
            _set(row, col, far != 2 && far != 4);
          }
        }
      }
    }
    final at = _alignment(version);
    for (final r in at) {
      for (final c in at) {
        final corner = r == 6 && (c == 6 || c == at.last) || c == 6 && r == at.last;
        if (corner) continue;
        for (var y = -2; y <= 2; y++) {
          for (var x = -2; x <= 2; x++) {
            _set(r + y, c + x, (y.abs() > x.abs() ? y.abs() : x.abs()) != 1);
          }
        }
      }
    }
    _format(0); // keeps the place free
    if (version >= 7) {
      var rest = version;
      for (var i = 0; i < 12; i++) {
        rest = rest << 1 ^ (rest >> 11) * 0x1F25;
      }
      final bits = version << 12 | rest;
      for (var i = 0; i < 18; i++) {
        final a = size - 11 + i % 3, b = i ~/ 3;
        _set(a, b, bits >> i & 1 == 1);
        _set(b, a, bits >> i & 1 == 1);
      }
    }
  }

  List<int> _alignment(int version) {
    if (version == 1) return const [];
    final n = version ~/ 7 + 2;
    final step = (version * 4 + n * 2 + 1) ~/ (n * 2 - 2) * 2;
    return [6, for (var i = n - 2; i >= 0; i--) size - 7 - i * step];
  }

  void _format(int mask) {
    var rest = mask; // error correction M is 00
    for (var i = 0; i < 10; i++) {
      rest = rest << 1 ^ (rest >> 9) * 0x537;
    }
    final bits = (mask << 10 | rest) ^ 0x5412;
    bool bit(int i) => bits >> i & 1 == 1;
    for (var i = 0; i < 6; i++) {
      _set(i, 8, bit(i));
    }
    _set(7, 8, bit(6));
    _set(8, 8, bit(7));
    _set(8, 7, bit(8));
    for (var i = 9; i < 15; i++) {
      _set(8, 14 - i, bit(i));
    }
    for (var i = 0; i < 8; i++) {
      _set(8, size - 1 - i, bit(i));
    }
    for (var i = 8; i < 15; i++) {
      _set(size - 15 + i, 8, bit(i));
    }
    _set(size - 8, 8, true);
  }

  void _place(List<int> bytes) {
    var i = 0;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right == 6) right = 5;
      final up = (right + 1) & 2 == 0;
      for (var n = 0; n < size; n++) {
        for (var j = 0; j < 2; j++) {
          final row = up ? size - 1 - n : n, col = right - j;
          if (!_fixed[row][col] && i < bytes.length * 8) {
            _dark[row][col] = bytes[i >> 3] >> (7 - (i & 7)) & 1 == 1;
            i++;
          }
        }
      }
    }
  }

  void _mask(int mask) {
    for (var y = 0; y < size; y++) {
      for (var x = 0; x < size; x++) {
        if (_fixed[y][x]) continue;
        final flip = switch (mask) {
          0 => (x + y) % 2,
          1 => y % 2,
          2 => x % 3,
          3 => (x + y) % 3,
          4 => (x ~/ 3 + y ~/ 2) % 2,
          5 => x * y % 2 + x * y % 3,
          6 => (x * y % 2 + x * y % 3) % 2,
          _ => ((x + y) % 2 + x * y % 3) % 2,
        };
        if (flip == 0) _dark[y][x] = !_dark[y][x];
      }
    }
  }

  /// How hard it is to read; the mask with the lowest wins.
  int _penalty() {
    var sum = 0, dark = 0;
    const finder = '1011101', quiet = '0000';
    for (final across in [true, false]) {
      for (var a = 0; a < size; a++) {
        final line = StringBuffer(quiet);
        var run = 0;
        bool? last;
        for (var b = 0; b < size; b++) {
          final d = across ? _dark[a][b] : _dark[b][a];
          line.write(d ? 1 : 0);
          run = d == last ? run + 1 : 1;
          last = d;
          if (run == 5) sum += 3;
          if (run > 5) sum++;
        }
        line.write(quiet);
        final text = '$line';
        for (final p in ['$finder$quiet', '$quiet$finder']) {
          for (var at = text.indexOf(p); at >= 0; at = text.indexOf(p, at + 1)) {
            sum += 40;
          }
        }
      }
    }
    for (var y = 0; y < size; y++) {
      for (var x = 0; x < size; x++) {
        final d = _dark[y][x];
        if (d) dark++;
        if (y > 0 && x > 0 && d == _dark[y - 1][x] && d == _dark[y][x - 1] &&
            d == _dark[y - 1][x - 1]) {
          sum += 3;
        }
      }
    }
    return sum + (dark * 20 - size * size * 10).abs() ~/ (size * size) * 10;
  }
}
