import 'package:flutter_test/flutter_test.dart';
import 'package:restaurent/printer/qr.dart';

String rows(String text) {
  final q = QrCode(text);
  return [
    for (var r = 0; r < q.size; r++)
      [for (var c = 0; c < q.size; c++) q.isDark(r, c) ? '#' : '.'].join(),
  ].join('\n');
}

void main() {
  // Read back with an independent reader (jsQR), also for the lengths below.
  test('a known code', () {
    expect(rows('HELLO'), '''
#######.##.#..#######
#.....#..##.#.#.....#
#.###.#..####.#.###.#
#.###.#.#..#..#.###.#
#.###.#.#...#.#.###.#
#.....#.#.##..#.....#
#######.#.#.#.#######
........#####........
#...#.######.#####..#
...###..#.###..#.####
#.##..#.#.##..###..#.
###..#...#...##.#....
..#.###..#..###...##.
........###.###..#.##
#######.##..##...#.#.
#.....#....##..#...#.
#.###.#.#..#..###.#.#
#.###.#....##....#.##
#.###.#..###..####...
#.....#..#...##......
#######.#...#####.#.#''');
  });

  test('grows with the text and refuses what does not fit', () {
    expect(QrCode('x' * 14).size, 21);
    expect(QrCode('x' * 15).size, 25);
    expect(QrCode('x' * 213).size, 57);
    expect(QrCode('x' * 666).size, 97);
    expect(() => QrCode('x' * 667), throwsArgumentError);
  });
}
