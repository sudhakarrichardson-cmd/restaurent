import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/theme/ruchi_theme.dart';
import 'package:restaurent/widgets/common.dart';

void main() {
  testWidgets('the empty message can be read on the dark kitchen screen',
      (tester) async {
    // As in the app: a light Scaffold outside, the kitchen theme inside.
    await tester.pumpWidget(MaterialApp(
      theme: ruchiLightTheme(),
      home: Scaffold(
        body: Theme(
          data: ruchiKitchenTheme(),
          child: liveList<int>(const [], (_, __) => const SizedBox(),
              empty: 'Kitchen is clear.'),
        ),
      ),
    ));
    final text = tester.renderObject<RenderParagraph>(
        find.text('Kitchen is clear.', findRichText: true));
    expect(text.text.style?.color, RuchiTokens.kitchenInk);
  });
}
