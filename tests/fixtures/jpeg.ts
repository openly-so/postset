import assert from 'node:assert/strict';
import jpeg from 'jpeg-js';

const sample = Uint8Array.from(jpeg.encode({
  width: 2, height: 2, data: Uint8Array.of(
    255, 0, 0, 255, 0, 255, 0, 255,
    0, 0, 255, 255, 255, 255, 255, 255,
  ),
}).data);

export function testJpeg(tag: number, size = sample.length + 5) {
  const result = new Uint8Array(size);
  result.set(sample.subarray(0, 2));
  let offset = 2;
  let remaining = size - sample.length;
  assert.ok(remaining >= 5);
  while (remaining) {
    let segment = Math.min(remaining, 65_537);
    if (remaining > segment && remaining - segment < 4) segment -= 4;
    result.set([255, 254, (segment - 2) >> 8, (segment - 2) & 255], offset);
    if (offset === 2) result[6] = tag;
    offset += segment;
    remaining -= segment;
  }
  result.set(sample.subarray(2), offset);
  return result;
}
