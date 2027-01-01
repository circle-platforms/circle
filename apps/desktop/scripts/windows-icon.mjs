import { Resvg } from '@resvg/resvg-js';

export const WINDOWS_ICON_SIZES = [16, 24, 32, 48, 256];
const PNG_SIZE = 256;
const ICONDIR_BYTES = 6;
const ICONDIRENTRY_BYTES = 16;
const BITMAPINFOHEADER_BYTES = 40;

function encodeDibIconFrame(size, rgba) {
  const expectedPixels = size * size * 4;
  if (rgba.length !== expectedPixels) {
    throw new Error(
      `expected ${expectedPixels} RGBA bytes for ${size}x${size} icon frame, got ${rgba.length}`,
    );
  }
  const pixelBytes = expectedPixels;
  const maskStride = Math.ceil(size / 32) * 4;
  const maskBytes = maskStride * size;
  const frame = Buffer.alloc(BITMAPINFOHEADER_BYTES + pixelBytes + maskBytes);

  // BITMAPINFOHEADER: biHeight is doubled to account for both the XOR image and 1-bpp AND mask.
  frame.writeUInt32LE(BITMAPINFOHEADER_BYTES, 0);
  frame.writeInt32LE(size, 4);
  frame.writeInt32LE(size * 2, 8);
  frame.writeUInt16LE(1, 12); // biPlanes
  frame.writeUInt16LE(32, 14); // biBitCount
  frame.writeUInt32LE(0, 16); // biCompression = BI_RGB
  frame.writeUInt32LE(pixelBytes + maskBytes, 20); // biSizeImage

  const maskStart = BITMAPINFOHEADER_BYTES + pixelBytes;
  for (let y = 0; y < size; y++) {
    const srcY = size - 1 - y;
    const srcRow = srcY * size * 4;
    const dstRow = BITMAPINFOHEADER_BYTES + y * size * 4;
    const maskRow = maskStart + y * maskStride;
    for (let x = 0; x < size; x++) {
      const src = srcRow + x * 4;
      const dst = dstRow + x * 4;
      const alpha = rgba[src + 3];
      frame[dst] = rgba[src + 2]; // B
      frame[dst + 1] = rgba[src + 1]; // G
      frame[dst + 2] = rgba[src]; // R
      frame[dst + 3] = alpha; // A
      if (alpha === 0) {
        frame[maskRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  return frame;
}

/**
 * Builds a standard multi-size Windows .ico buffer from the SVG that `icon` gives for a size in pixels:
 * uncompressed 32-bit BGRA DIB frames for 16/24/32/48 and an embedded PNG frame for 256.
 */
export function buildWindowsIco(icon) {
  const frames = WINDOWS_ICON_SIZES.map((size) => {
    const rendered = new Resvg(icon(size), {
      fitTo: { mode: 'width', value: size },
    }).render();
    if (rendered.width !== size || rendered.height !== size) {
      throw new Error(
        `expected square ${size}x${size} icon render, got ${rendered.width}x${rendered.height}`,
      );
    }
    const payload =
      size === PNG_SIZE
        ? Buffer.from(rendered.asPng())
        : encodeDibIconFrame(size, rendered.pixels);
    return { size, payload };
  });

  const headerBytes = ICONDIR_BYTES + ICONDIRENTRY_BYTES * frames.length;
  const directory = Buffer.alloc(headerBytes);
  directory.writeUInt16LE(0, 0); // idReserved
  directory.writeUInt16LE(1, 2); // idType (1 = icon)
  directory.writeUInt16LE(frames.length, 4); // idCount

  let offset = headerBytes;
  for (let i = 0; i < frames.length; i++) {
    const { size, payload } = frames[i];
    const entry = ICONDIR_BYTES + i * ICONDIRENTRY_BYTES;
    directory.writeUInt8(size >= 256 ? 0 : size, entry); // bWidth
    directory.writeUInt8(size >= 256 ? 0 : size, entry + 1); // bHeight
    directory.writeUInt8(0, entry + 2); // bColorCount
    directory.writeUInt8(0, entry + 3); // bReserved
    directory.writeUInt16LE(1, entry + 4); // wPlanes
    directory.writeUInt16LE(32, entry + 6); // wBitCount
    directory.writeUInt32LE(payload.length, entry + 8); // dwBytesInRes
    directory.writeUInt32LE(offset, entry + 12); // dwImageOffset
    offset += payload.length;
  }

  return Buffer.concat([directory, ...frames.map((frame) => frame.payload)]);
}
