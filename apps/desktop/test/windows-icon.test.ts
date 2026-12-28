import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  WINDOWS_ICON_SIZES,
  buildWindowsIco,
} from '../scripts/windows-icon.mjs';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

test('windows icon builds a standard multi-size ICO with DIB frames and a 256px PNG frame', async () => {
  const svg = await readFile(join(desktop, 'assets/circle.svg'), 'utf8');
  const ico = buildWindowsIco(svg);

  assert.equal(ico.readUInt16LE(0), 0, 'ICONDIR.idReserved');
  assert.equal(ico.readUInt16LE(2), 1, 'ICONDIR.idType is icon');
  assert.equal(ico.readUInt16LE(4), 5, 'ICONDIR.idCount');

  const expectedSizes = [16, 24, 32, 48, 256];
  assert.deepEqual(WINDOWS_ICON_SIZES, expectedSizes);

  const headerEnd = 6 + 16 * expectedSizes.length;
  let nextOffset = headerEnd;
  const sizes: number[] = [];

  for (let i = 0; i < expectedSizes.length; i++) {
    const entry = 6 + i * 16;
    const width = ico.readUInt8(entry);
    const height = ico.readUInt8(entry + 1);
    const size = width === 0 ? 256 : width;
    assert.equal(height === 0 ? 256 : height, size, 'frame is square');
    assert.equal(ico.readUInt8(entry + 2), 0, 'bColorCount');
    assert.equal(ico.readUInt8(entry + 3), 0, 'bReserved');
    assert.equal(ico.readUInt16LE(entry + 4), 1, 'wPlanes');
    assert.equal(ico.readUInt16LE(entry + 6), 32, 'wBitCount');

    const byteLength = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    assert.ok(byteLength > 0, `${size}px payload is non-empty`);
    assert.equal(offset, nextOffset, `${size}px offset is packed tightly`);
    assert.ok(offset + byteLength <= ico.length, `${size}px fits in ICO`);
    nextOffset += byteLength;
    sizes.push(size);

    const payload = ico.subarray(offset, offset + byteLength);
    if (size === 256) {
      assert.deepEqual(
        payload.subarray(0, 8),
        PNG_SIGNATURE,
        '256px frame is a PNG',
      );
      assert.equal(payload.toString('ascii', 12, 16), 'IHDR');
      assert.equal(payload.readUInt32BE(16), 256, 'PNG width');
      assert.equal(payload.readUInt32BE(20), 256, 'PNG height');
      continue;
    }

    const pixelBytes = size * size * 4;
    const maskStride = Math.ceil(size / 32) * 4;
    const maskBytes = maskStride * size;
    assert.equal(
      byteLength,
      40 + pixelBytes + maskBytes,
      `${size}px DIB payload size`,
    );
    assert.equal(payload.readUInt32LE(0), 40, 'biSize');
    assert.equal(payload.readInt32LE(4), size, 'biWidth');
    assert.equal(payload.readInt32LE(8), size * 2, 'biHeight');
    assert.equal(payload.readUInt16LE(12), 1, 'biPlanes');
    assert.equal(payload.readUInt16LE(14), 32, 'biBitCount');
    assert.equal(payload.readUInt32LE(16), 0, 'biCompression = BI_RGB');
    assert.equal(
      payload.readUInt32LE(20),
      pixelBytes + maskBytes,
      'biSizeImage',
    );

    let transparentPixels = 0;
    let coloredPixels = 0;
    const maskStart = 40 + pixelBytes;
    for (let y = 0; y < size; y++) {
      const row = 40 + y * size * 4;
      const maskRow = maskStart + y * maskStride;
      for (let x = 0; x < size; x++) {
        const px = row + x * 4;
        const b = payload[px]!;
        const g = payload[px + 1]!;
        const r = payload[px + 2]!;
        const a = payload[px + 3]!;
        const maskBit = (payload[maskRow + (x >> 3)]! >> (7 - (x & 7))) & 1;
        assert.equal(
          maskBit,
          a === 0 ? 1 : 0,
          `${size}px AND mask bit at (${x}, ${y}) matches alpha === 0`,
        );
        if (a === 0) transparentPixels++;
        if (a > 0 && !(r === g && g === b)) coloredPixels++;
      }
      for (let x = size; x < maskStride * 8; x++) {
        const paddingBit = (payload[maskRow + (x >> 3)]! >> (7 - (x & 7))) & 1;
        assert.equal(paddingBit, 0, `${size}px mask padding bit is zero`);
      }
    }
    assert.ok(transparentPixels > 0, `${size}px frame has transparent pixels`);
    assert.ok(coloredPixels > 0, `${size}px frame has colored pixels`);
  }

  assert.deepEqual(sizes, expectedSizes);
  assert.equal(nextOffset, ico.length, 'no trailing bytes after frames');
});
