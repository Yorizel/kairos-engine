// kairos/sim/terrain — Pure deterministic Heightfield simulation primitive (0 Three/Pixi/Node deps, Bun === Node bit-exact!).

export interface HeightfieldSpec {
  readonly cols: number;
  readonly rows: number;
  readonly cellSize: number;
  readonly originX?: number;
  readonly originZ?: number;
  /** Optional per-quad diagonal flag `[(rows - 1) * (cols - 1)]`: `1` = NW-SE split, `0` = NE-SW split. */
  readonly nwSe?: Uint8Array;
}

export interface Heightfield {
  readonly cols: number;
  readonly rows: number;
  readonly cellSize: number;
  readonly originX: number;
  readonly originZ: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly worldWidth: number;
  readonly worldLength: number;
  /** Row-major `[row * cols + col]` heights in metres (X increases East, Z increases South). */
  readonly heights: Float32Array;
  /** Per-quad diagonal flag `[(rows - 1) * (cols - 1)]`: `1` = NW-SE split, `0` = NE-SW split (matches rendered mesh triangles 1:1!). */
  readonly nwSe: Uint8Array;
}

/** Decodes 16-bit unsigned height samples via DataView (safe on odd byteOffsets & explicit endianness) into `[minHeight, maxHeight]`. */
export function decodeHeights16(raw: Uint8Array, minHeight: number, maxHeight: number, littleEndian = true): Float32Array {
  if (!Number.isFinite(minHeight) || !Number.isFinite(maxHeight)) {
    throw new RangeError(`Invalid height bounds: [${String(minHeight)}, ${String(maxHeight)}]`);
  }
  if ((raw.byteLength & 1) !== 0) {
    throw new RangeError(`16-bit height buffer length must be even (got ${String(raw.byteLength)} bytes)`);
  }
  const count = raw.byteLength >>> 1;
  const out = new Float32Array(count);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const span = maxHeight - minHeight;
  for (let i = 0; i < count; i += 1) {
    out[i] = minHeight + (dv.getUint16(i * 2, littleEndian) / 65535) * span;
  }
  return out;
}

function buildDefaultDiagonals(heights: Float32Array, cols: number, rows: number): Uint8Array {
  const qCols = cols - 1;
  const out = new Uint8Array(qCols * (rows - 1));
  for (let r = 0; r < rows - 1; r += 1) {
    for (let c = 0; c < qCols; c += 1) {
      const nw = heights[r * cols + c] ?? 0;
      const ne = heights[r * cols + c + 1] ?? 0;
      const sw = heights[(r + 1) * cols + c] ?? 0;
      const se = heights[(r + 1) * cols + c + 1] ?? 0;
      out[r * qCols + c] = Math.abs(nw - se) <= Math.abs(sw - ne) ? 1 : 0;
    }
  }
  return out;
}

function validateHeightfieldSpec(heights: Float32Array, spec: HeightfieldSpec): { readonly originX: number; readonly originZ: number } {
  if (!Number.isInteger(spec.cols) || spec.cols < 2 || !Number.isInteger(spec.rows) || spec.rows < 2) {
    throw new RangeError(`Heightfield requires integer cols/rows >= 2 (got ${String(spec.cols)}x${String(spec.rows)})`);
  }
  if (!Number.isFinite(spec.cellSize) || spec.cellSize <= 0) {
    throw new RangeError(`Invalid Heightfield cellSize: ${String(spec.cellSize)}`);
  }
  const originX = spec.originX ?? 0;
  const originZ = spec.originZ ?? 0;
  if (!Number.isFinite(originX) || !Number.isFinite(originZ)) {
    throw new RangeError("Heightfield originX and originZ must be finite");
  }
  if (heights.length !== spec.cols * spec.rows) {
    throw new RangeError(`Heightfield buffer length ${String(heights.length)} !== cols*rows (${String(spec.cols * spec.rows)})`);
  }
  return { originX, originZ };
}

export function makeHeightfield(heights: Float32Array, spec: HeightfieldSpec): Heightfield {
  const { originX, originZ } = validateHeightfieldSpec(heights, spec);
  let minHeight = heights[0] ?? 0;
  let maxHeight = minHeight;
  for (let i = 0; i < heights.length; i += 1) {
    const h = heights[i] ?? 0;
    if (!Number.isFinite(h)) throw new RangeError(`Non-finite height at index ${String(i)}`);
    if (h < minHeight) minHeight = h;
    if (h > maxHeight) maxHeight = h;
  }
  const qCount = (spec.cols - 1) * (spec.rows - 1);
  const nwSe = spec.nwSe ?? buildDefaultDiagonals(heights, spec.cols, spec.rows);
  if (nwSe.length !== qCount) throw new RangeError(`nwSe diagonal length ${String(nwSe.length)} !== ${String(qCount)}`);

  return {
    cols: spec.cols,
    rows: spec.rows,
    cellSize: spec.cellSize,
    originX,
    originZ,
    minHeight,
    maxHeight,
    worldWidth: (spec.cols - 1) * spec.cellSize,
    worldLength: (spec.rows - 1) * spec.cellSize,
    heights,
    nwSe,
  };
}

/** Exact triangle-interpolated height at world `(x, z)` (0 heap allocations, matches rendered mesh!). */
export function sampleHeight(hf: Heightfield, x: number, z: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(z)) {
    throw new RangeError(`Heightfield sample coordinates must be finite (got x=${String(x)}, z=${String(z)})`);
  }
  const maxX = hf.cols - 1;
  const maxZ = hf.rows - 1;
  const gx = Math.max(0, Math.min(maxX, (x - hf.originX) / hf.cellSize));
  const gz = Math.max(0, Math.min(maxZ, (z - hf.originZ) / hf.cellSize));
  const cx = Math.min(maxX - 1, Math.floor(gx));
  const cz = Math.min(maxZ - 1, Math.floor(gz));
  const u = gx - cx;
  const v = gz - cz;
  const i00 = cz * hf.cols + cx;
  const nw = hf.heights[i00] ?? 0;
  const ne = hf.heights[i00 + 1] ?? 0;
  const sw = hf.heights[i00 + hf.cols] ?? 0;
  const se = hf.heights[i00 + hf.cols + 1] ?? 0;
  const split = hf.nwSe[cz * (hf.cols - 1) + cx] === 1;
  const north = split ? u >= v : u + v <= 1;
  const du = north ? ne - nw : se - sw;
  const dv = split === north ? se - ne : sw - nw;
  return split || north ? nw + du * u + dv * v : se - du * (1 - u) - dv * (1 - v);
}
