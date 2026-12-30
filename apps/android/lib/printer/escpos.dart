// Pure-Dart ESC/POS builder for 80mm thermal printers (48 chars/line at
// Font A). No Flutter imports — unit-testable with plain `flutter test`.
// Telugu note: item names are emitted as UTF-8. Many low-cost printers have
// no Telugu glyphs and will garble them; physical-printer verification is
// an owner test step (README). ASCII layout/control bytes are exact.
import 'dart:convert';

enum ReceiptAlign { left, center, right }

class ReceiptLine {
  const ReceiptLine(this.text,
      {this.align = ReceiptAlign.left, this.bold = false, this.big = false});
  final String text;
  final ReceiptAlign align;
  final bool bold;
  final bool big; // double width+height (GS ! 0x11) — halves chars/line
}

class EscPosBuilder {
  EscPosBuilder({this.charsPerLine = 48});
  final int charsPerLine;
  final List<int> _bytes = <int>[];

  static const esc = 0x1B;
  static const gs = 0x1D;

  EscPosBuilder init() {
    _bytes.addAll([esc, 0x40]); // ESC @ initialise
    return this;
  }

  EscPosBuilder line(ReceiptLine l) {
    _bytes.addAll([esc, 0x61, l.align.index]); // ESC a n alignment
    _bytes.addAll([esc, 0x45, l.bold ? 1 : 0]); // ESC E bold
    _bytes.addAll([gs, 0x21, l.big ? 0x11 : 0x00]); // GS ! size
    _bytes.addAll(utf8.encode(l.text));
    _bytes.add(0x0A);
    // Reset size/bold so the next line never inherits them.
    _bytes.addAll([gs, 0x21, 0x00, esc, 0x45, 0]);
    return this;
  }

  EscPosBuilder lines(Iterable<ReceiptLine> ls) {
    for (final l in ls) {
      line(l);
    }
    return this;
  }

  EscPosBuilder rule([String ch = '-']) =>
      line(ReceiptLine(ch * charsPerLine));

  EscPosBuilder feed([int n = 3]) {
    _bytes.addAll([esc, 0x64, n]); // ESC d n
    return this;
  }

  EscPosBuilder cut() {
    _bytes.addAll([gs, 0x56, 66, 0]); // GS V 66 0 partial cut after feed
    return this;
  }

  List<int> build() => List<int>.unmodifiable(_bytes);
}

/// Left label + right value padded to [width]; truncates label, never value.
String twoCol(String left, String right, [int width = 48]) {
  if (right.length >= width) return right;
  final maxLeft = width - right.length - 1;
  final l = left.length > maxLeft ? left.substring(0, maxLeft) : left;
  return l.padRight(width - right.length) + right;
}

/// Word-wrap plain text to [width] (for notes/addresses on receipts).
List<String> wrapText(String text, [int width = 48]) {
  final out = <String>[];
  var current = '';
  for (final word in text.split(RegExp(r'\s+')).where((w) => w.isNotEmpty)) {
    if (current.isEmpty) {
      current = word;
    } else if (current.length + 1 + word.length <= width) {
      current = '$current $word';
    } else {
      out.add(current);
      current = word;
    }
    while (current.length > width) {
      out.add(current.substring(0, width));
      current = current.substring(width);
    }
  }
  if (current.isNotEmpty) out.add(current);
  return out.isEmpty ? [''] : out;
}
