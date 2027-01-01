// Internal CLI-only pure 16-bit grayscale PNG decoder (multi-IDAT concat, Paeth/Sub/Up/Average 2-byte stride BEFORE big-endian swap, 0 external deps!).

import { inflateSync } from "node:zlib";

export interface DecodedPng16 {
  readonly width: number;
  readonly height: number;
  /** Little-endian 16-bit unsigned height samples (`width * height * 2` bytes) ready for `loadTalusHeightfield` / `decodeHeights16`! */
  readonly rawLe16: Uint8Array;
}

const PNG_SIG: ReadonlyArray<number> = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilterAvg(cur: Uint8Array, prev: Uint8Array, rowBytes: number): void {
  for (let x = 0; x < rowBytes; x += 1) {
    const a = x >= 2 ? (cur[x - 2] ?? 0) : 0;
    cur[x] = ((cur[x] ?? 0) + ((a + (prev[x] ?? 0)) >>> 1)) & 0xff;
  }
}

function unfilterPaeth(cur: Uint8Array, prev: Uint8Array, rowBytes: number): void {
  for (let x = 0; x < rowBytes; x += 1) {
    const a = x >= 2 ? (cur[x - 2] ?? 0) : 0;
    const c = x >= 2 ? (prev[x - 2] ?? 0) : 0;
    cur[x] = ((cur[x] ?? 0) + paeth(a, prev[x] ?? 0, c)) & 0xff;
  }
}

function unfilterRow(filter: number, cur: Uint8Array, prev: Uint8Array, rowBytes: number): void {
  if (filter === 0) return;
  if (filter === 1) {
    for (let x = 2; x < rowBytes; x += 1) cur[x] = ((cur[x] ?? 0) + (cur[x - 2] ?? 0)) & 0xff;
    return;
  }
  if (filter === 2) {
    for (let x = 0; x < rowBytes; x += 1) cur[x] = ((cur[x] ?? 0) + (prev[x] ?? 0)) & 0xff;
    return;
  }
  if (filter === 3) { unfilterAvg(cur, prev, rowBytes); return; }
  if (filter === 4) { unfilterPaeth(cur, prev, rowBytes); return; }
  throw new RangeError(`Unsupported PNG scanline filter type: ${String(filter)}`);
}

interface ParsedPngChunks {
  readonly width: number;
  readonly height: number;
  readonly idat: Uint8Array;
}

function readIhdr(bytes: Uint8Array, dv: DataView, dataStart: number): { readonly width: number; readonly height: number } {
  const width = dv.getUint32(dataStart, false);
  const height = dv.getUint32(dataStart + 4, false);
  const bitDepth = bytes[dataStart + 8] ?? 0;
  const colorType = bytes[dataStart + 9] ?? 0;
  const interlace = bytes[dataStart + 12] ?? 0;
  if (bitDepth !== 16 || colorType !== 0) {
    throw new RangeError(`Expected 16-bit grayscale PNG (bitDepth=16, colorType=0), got bitDepth=${String(bitDepth)}, colorType=${String(colorType)}`);
  }
  if (interlace !== 0) throw new RangeError("Interlaced 16-bit PNGs are not supported");
  return { width, height };
}

function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  const pos = { o: 0 };
  for (const part of parts) { out.set(part, pos.o); pos.o += part.byteLength; }
  return out;
}

function parsePng16Chunks(bytes: Uint8Array): ParsedPngChunks {
  if (bytes.byteLength < 33 || PNG_SIG.some((b, i) => bytes[i] !== b)) {
    throw new RangeError("Invalid PNG header signature");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ihdr: { dims: { readonly width: number; readonly height: number } | undefined } = { dims: undefined };
  const idatParts: Uint8Array[] = [];
  const cursor = { off: 8 };
  while (cursor.off + 12 <= bytes.byteLength) {
    const len = dv.getUint32(cursor.off, false);
    const type = String.fromCharCode(bytes[cursor.off + 4] ?? 0, bytes[cursor.off + 5] ?? 0, bytes[cursor.off + 6] ?? 0, bytes[cursor.off + 7] ?? 0);
    const dataStart = cursor.off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.byteLength) throw new RangeError(`Truncated PNG chunk "${type}"`);
    if (type === "IHDR") ihdr.dims = readIhdr(bytes, dv, dataStart);
    else if (type === "IDAT") idatParts.push(bytes.subarray(dataStart, dataEnd));
    else if (type === "IEND") break;
    cursor.off = dataEnd + 4;
  }
  if (ihdr.dims === undefined || ihdr.dims.width < 2 || ihdr.dims.height < 2) {
    throw new RangeError("Missing or invalid PNG IHDR");
  }
  return { width: ihdr.dims.width, height: ihdr.dims.height, idat: concatBytes(idatParts) };
}

/** Decodes a Talus 4.1 16-bit grayscale PNG (`heightmap_16bit.png`) into little-endian R16 bytes without losing precision! */
export function decodePng16(bytes: Uint8Array): DecodedPng16 {
  const { width, height, idat } = parsePng16Chunks(bytes);
  const inflated = inflateSync(idat);
  const rowBytes = width * 2;
  const expected = height * (1 + rowBytes);
  if (inflated.byteLength < expected) {
    throw new RangeError(`Truncated PNG IDAT stream (${String(inflated.byteLength)} < ${String(expected)} bytes)`);
  }
  const rawLe16 = new Uint8Array(width * height * 2);
  const prev = new Uint8Array(rowBytes);
  const cur = new Uint8Array(rowBytes);
  for (let r = 0; r < height; r += 1) {
    const srcOff = r * (1 + rowBytes);
    cur.set(inflated.subarray(srcOff + 1, srcOff + 1 + rowBytes));
    // Unfilter on raw big-endian PNG bytes BEFORE swapping to little-endian!
    unfilterRow(inflated[srcOff] ?? 0, cur, prev, rowBytes);
    const dstOff = r * rowBytes;
    for (let x = 0; x < rowBytes; x += 2) {
      rawLe16[dstOff + x] = cur[x + 1] ?? 0;
      rawLe16[dstOff + x + 1] = cur[x] ?? 0;
    }
    prev.set(cur);
  }
  return { width, height, rawLe16 };
}
