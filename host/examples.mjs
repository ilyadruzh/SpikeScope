// SPDX-License-Identifier: Apache-2.0
// Hand-authored 28 x 28 strokes, shared by the CLI, test vectors and React.
export const strokes = {
  2: [
    [6, 9],
    [7, 7],
    [10, 5],
    [14, 4],
    [18, 4],
    [20, 6],
    [20, 9],
    [18, 12],
    [14, 15],
    [9, 19],
    [6, 22],
    [11, 22],
    [16, 22],
    [21, 22],
  ],
  7: [
    [5, 6],
    [12, 6],
    [22, 6],
    [19, 10],
    [16, 15],
    [13, 20],
    [11, 24],
  ],
  1: [
    [11, 8],
    [15, 4],
    [15, 10],
    [14, 15],
    [13, 20],
    [13, 23],
  ],
  0: [
    [13, 4],
    [17, 4],
    [20, 7],
    [20, 13],
    [18, 18],
    [15, 22],
    [11, 23],
    [8, 21],
    [7, 17],
    [8, 11],
    [10, 6],
    [13, 4],
  ],
};
export function ink(pixels, from, to, radius = 1.38) {
  const [x, y] = from,
    dx = to[0] - x,
    dy = to[1] - y;
  const count = Math.ceil(Math.hypot(dx, dy) * 2) || 1;
  for (let n = 0; n <= count; n++) {
    const a = x + (dx * n) / count,
      b = y + (dy * n) / count;
    for (let j = Math.max(0, Math.floor(b - 2)); j <= Math.min(27, Math.ceil(b + 2)); j++)
      for (let i = Math.max(0, Math.floor(a - 2)); i <= Math.min(27, Math.ceil(a + 2)); i++) {
        const strength = Math.max(0, Math.min(1, radius + 0.5 - Math.hypot(a - i, b - j)));
        pixels[j * 28 + i] = Math.max(pixels[j * 28 + i], Math.round(255 * strength));
      }
  }
  return pixels;
}
export function example(digit) {
  if (!Object.hasOwn(strokes, digit)) throw Error('Select example 0, 1, 2 or 7');
  const pixels = new Uint8Array(784);
  strokes[digit].forEach((pt, i, line) => ink(pixels, line[i - 1] ?? pt, pt));
  return pixels;
}
