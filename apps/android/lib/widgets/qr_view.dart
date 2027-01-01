import 'package:flutter/material.dart';

import '../printer/qr.dart';

/// A QR code on white, with the quiet border that scanners need.
class QrView extends StatelessWidget {
  const QrView(this.data, {super.key, this.size = 220, required this.label});
  final String data, label;
  final double size;
  @override
  Widget build(BuildContext context) => Semantics(
      label: label,
      image: true,
      child: CustomPaint(size: Size.square(size), painter: _Painter(data)));
}

class _Painter extends CustomPainter {
  _Painter(this.data) : code = QrCode(data);
  final String data;
  final QrCode code;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.drawRect(Offset.zero & size, Paint()..color = Colors.white);
    final dot = size.width / (code.size + 8);
    final ink = Paint()
      ..color = Colors.black
      ..isAntiAlias = false;
    for (var r = 0; r < code.size; r++) {
      for (var c = 0; c < code.size; c++) {
        if (!code.isDark(r, c)) continue;
        canvas.drawRect(
            Rect.fromLTRB((c + 4) * dot, (r + 4) * dot, (c + 5) * dot, (r + 5) * dot),
            ink);
      }
    }
  }

  @override
  bool shouldRepaint(_Painter old) => old.data != data;
}
