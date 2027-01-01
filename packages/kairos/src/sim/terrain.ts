// kairos/sim/terrain — Deterministic 16-bit Talus 4.1 heightfield & river simulation primitives (0 Three/Pixi/Node deps, Bun === Node bit-exact!).
// Note: intentionally omits Talus `offset_xy` vertex jitter so spatial queries stay O(1) exact against rendered per-quad `nwSe` triangles (<= 1e-12 m error!).

import { stateHash, type StateHash } from "../protocol/ids.ts";
import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixU32 } from "../protocol/snapshot.ts";
import { buildQuadDiagonals, computeTerrainDrainage, rasterizeTalusRivers, type TalusRiverLine } from "./_terrain_drain.ts";

export type { TalusRiverLine };

export interface TalusMeta {
  /** Native Talus 4.1 grid shape `[rows, cols]` (Y south, X east). */
  readonly shape?: readonly [rows: number, cols: number];
  /** Single-tile Talus export square resolution (e.g. `64`). */
  readonly resolution?: number;
  /** Alternative explicit column count (X east) for generic sidecars. */
  readonly width?: number;
  /** Alternative explicit row count (Z south) for generic sidecars. */
  readonly length?: number;
  readonly cell_size_m?: number;
  readonly cellSize?: number;
  readonly max_height_m?: number;
  readonly sea_level?: number;
  readonly minHeight?: number;
  readonly maxHeight?: number;
  readonly originX?: number;
  readonly originZ?: number;
  /** Source world's maximum Strahler river order so cropped tiles keep consistent river strength across borders. */
  readonly maxRiverOrder?: number;
  /** Optional pre-solved Talus 4.1 river network from `heightmap_rivers.json`. */
  readonly lines?: ReadonlyArray<TalusRiverLine>;
}

export interface HeightfieldSpec {
  readonly cols: number;
  readonly rows: number;
  readonly cellSize: number;
  readonly originX?: number;
  readonly originZ?: number;
  readonly seaLevel?: number;
  readonly rivers?: Float32Array;
  readonly waterLevels?: Float32Array;
  readonly nwSe?: Uint8Array;
  /** When `rivers` is omitted, run deterministic Priority-Flood D8 drainage automatically (default `false` in `makeHeightfield`, `true` in `loadTalusHeightfield`). */
  readonly computeRivers?: boolean;
}

export interface Heightfield {
  readonly cols: number;
  readonly rows: number;
  readonly cellSize: number;
  readonly originX: number;
  readonly originZ: number;
  readonly seaLevel: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly worldWidth: number;
  readonly worldLength: number;
  /** Row-major `[row * cols + col]` heights in metres (X increases East, Z increases South). */
  readonly heights: Float32Array;
  /** Row-major `[row * cols + col]` normalized river channel strength in `[0, 1]`. */
  readonly rivers: Float32Array;
  /** Optional depression-filled non-climbing water level per cell from Priority-Flood (keeps rivers flowing downhill!). */
  readonly waterLevels?: Float32Array;
  /** Per-quad diagonal flag `[(rows - 1) * (cols - 1)]`: `1` = NW-SE split, `0` = NE-SW split (matches rendered mesh triangles 1:1!). */
  readonly nwSe: Uint8Array;
}

/** Decodes 16-bit RAW height samples via DataView (safe on odd byteOffsets & explicit endianness) into `[minHeight, maxHeight]`. */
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

function measureMinMax(heights: Float32Array): { readonly min: number; readonly max: number } {
  const first = heights[0] ?? 0;
  const mm = { min: first, max: first };
  for (let i = 0; i < heights.length; i += 1) {
    const h = heights[i] ?? 0;
    if (!Number.isFinite(h)) throw new RangeError(`Non-finite height at index ${String(i)}`);
    if (h < mm.min) mm.min = h;
    if (h > mm.max) mm.max = h;
  }
  return mm;
}

function validateHeightfieldSpec(heights: Float32Array, spec: HeightfieldSpec): void {
  if (!Number.isInteger(spec.cols) || spec.cols < 2 || !Number.isInteger(spec.rows) || spec.rows < 2) {
    throw new RangeError(`Heightfield requires integer cols/rows >= 2 (got ${String(spec.cols)}x${String(spec.rows)})`);
  }
  if (!Number.isFinite(spec.cellSize) || spec.cellSize <= 0) {
    throw new RangeError(`Invalid Heightfield cellSize: ${String(spec.cellSize)}`);
  }
  if (!Number.isFinite(spec.seaLevel ?? 0) || !Number.isFinite(spec.originX ?? 0) || !Number.isFinite(spec.originZ ?? 0)) {
    throw new RangeError("Heightfield seaLevel, originX, and originZ must be finite");
  }
  const expected = spec.cols * spec.rows;
  if (heights.length !== expected) {
    throw new RangeError(`Heightfield buffer length ${String(heights.length)} !== cols*rows (${String(expected)})`);
  }
}

function resolveDrainageLayers(heights: Float32Array, spec: HeightfieldSpec, seaLevel: number): {
  readonly rivers: Float32Array;
  readonly waterLevels: Float32Array | undefined;
  readonly nwSe: Uint8Array;
} {
  const expected = spec.cols * spec.rows;
  const drain = spec.rivers === undefined && spec.computeRivers === true
    ? computeTerrainDrainage(heights, spec.cols, spec.rows, seaLevel)
    : undefined;
  const rivers = spec.rivers ?? drain?.rivers ?? new Float32Array(expected);
  const waterLevels = spec.waterLevels ?? drain?.level;
  if (rivers.length !== expected) throw new RangeError(`River mask length ${String(rivers.length)} !== ${String(expected)}`);
  if (waterLevels !== undefined && waterLevels.length !== expected) {
    throw new RangeError(`waterLevels length ${String(waterLevels.length)} !== ${String(expected)}`);
  }
  const qCount = (spec.cols - 1) * (spec.rows - 1);
  const nwSe = spec.nwSe ?? buildQuadDiagonals(heights, spec.cols, spec.rows, drain?.receiver);
  if (nwSe.length !== qCount) throw new RangeError(`nwSe diagonal length ${String(nwSe.length)} !== ${String(qCount)}`);
  return { rivers, waterLevels, nwSe };
}

export function makeHeightfield(heights: Float32Array, spec: HeightfieldSpec): Heightfield {
  validateHeightfieldSpec(heights, spec);
  const seaLevel = spec.seaLevel ?? 0;
  const mm = measureMinMax(heights);
  const { rivers, waterLevels, nwSe } = resolveDrainageLayers(heights, spec, seaLevel);

  return {
    cols: spec.cols,
    rows: spec.rows,
    cellSize: spec.cellSize,
    originX: spec.originX ?? 0,
    originZ: spec.originZ ?? 0,
    seaLevel,
    minHeight: mm.min,
    maxHeight: mm.max,
    worldWidth: (spec.cols - 1) * spec.cellSize,
    worldLength: (spec.rows - 1) * spec.cellSize,
    heights,
    rivers,
    ...(waterLevels === undefined ? {} : { waterLevels }),
    nwSe,
  };
}

function resolveTalusDimensions(meta: TalusMeta): { readonly cols: number; readonly rows: number; readonly cellSize: number } {
  const rows = meta.shape?.[0] ?? meta.length ?? meta.resolution ?? 0;
  const cols = meta.shape?.[1] ?? meta.width ?? meta.resolution ?? 0;
  const cellSize = meta.cell_size_m ?? meta.cellSize ?? 64;
  if (!Number.isInteger(cols) || cols < 2 || !Number.isInteger(rows) || rows < 2) {
    throw new RangeError(`TalusMeta requires valid shape/resolution/width+length >= 2 (got ${String(cols)}x${String(rows)})`);
  }
  return { cols, rows, cellSize };
}

function resolveTalusRange(meta: TalusMeta): { readonly minHeight: number; readonly maxHeight: number; readonly seaLevel: number } {
  if (meta.minHeight !== undefined && meta.maxHeight !== undefined) {
    return { minHeight: meta.minHeight, maxHeight: meta.maxHeight, seaLevel: meta.sea_level ?? 0 };
  }
  const maxH = meta.max_height_m ?? 9500;
  const sea = meta.sea_level ?? 0;
  // Talus 4.1 native formula: height = (u16 / 65535 - sea_level) * max_height_m -> sea sits at y = 0 m!
  return { minHeight: -sea * maxH, maxHeight: (1 - sea) * maxH, seaLevel: 0 };
}

/** Loads a 16-bit Talus 4.1 RAW heightfield + sidecar (`heightmap_rivers.json`, `stitch.json`, or generic meta), preserving Talus river lines when present. */
export function loadTalusHeightfield(
  raw16: Uint8Array,
  meta: TalusMeta,
  opts?: { readonly littleEndian?: boolean; readonly computeRivers?: boolean },
): Heightfield {
  const { cols, rows, cellSize } = resolveTalusDimensions(meta);
  const { minHeight, maxHeight, seaLevel } = resolveTalusRange(meta);
  const heights = decodeHeights16(raw16, minHeight, maxHeight, opts?.littleEndian ?? true);
  if (heights.length !== cols * rows) {
    throw new RangeError(`Talus raw16 sample count ${String(heights.length)} !== ${String(cols)}*${String(rows)}`);
  }
  if (meta.lines !== undefined) {
    const nwSe = buildQuadDiagonals(heights, cols, rows);
    const rivers = rasterizeTalusRivers(cols, rows, meta.lines, nwSe, meta.maxRiverOrder);
    return makeHeightfield(heights, {
      cols, rows, cellSize, seaLevel, rivers, nwSe,
      ...(meta.originX === undefined ? {} : { originX: meta.originX }),
      ...(meta.originZ === undefined ? {} : { originZ: meta.originZ }),
    });
  }
  return makeHeightfield(heights, {
    cols, rows, cellSize, seaLevel,
    computeRivers: opts?.computeRivers ?? true,
    ...(meta.originX === undefined ? {} : { originX: meta.originX }),
    ...(meta.originZ === undefined ? {} : { originZ: meta.originZ }),
  });
}

function locateQuad(hf: Heightfield, x: number, z: number): { readonly cx: number; readonly cz: number; readonly u: number; readonly v: number } {
  if (!Number.isFinite(x) || !Number.isFinite(z)) {
    throw new RangeError(`Terrain sample coordinates must be finite (got x=${String(x)}, z=${String(z)})`);
  }
  const maxX = hf.cols - 1;
  const maxZ = hf.rows - 1;
  const gx = Math.max(0, Math.min(maxX, (x - hf.originX) / hf.cellSize));
  const gz = Math.max(0, Math.min(maxZ, (z - hf.originZ) / hf.cellSize));
  const cx = Math.min(maxX - 1, Math.floor(gx));
  const cz = Math.min(maxZ - 1, Math.floor(gz));
  return { cx, cz, u: gx - cx, v: gz - cz };
}

function sampleQuadScalar(arr: Float32Array, hf: Heightfield, q: { readonly cx: number; readonly cz: number; readonly u: number; readonly v: number }): number {
  const i00 = q.cz * hf.cols + q.cx;
  const nw = arr[i00] ?? 0;
  const ne = arr[i00 + 1] ?? 0;
  const sw = arr[i00 + hf.cols] ?? 0;
  const se = arr[i00 + hf.cols + 1] ?? 0;
  const split = hf.nwSe[q.cz * (hf.cols - 1) + q.cx] === 1;
  const north = split ? q.u >= q.v : q.u + q.v <= 1;
  const du = north ? ne - nw : se - sw;
  const dv = split === north ? se - ne : sw - nw;
  return split || north ? nw + du * q.u + dv * q.v : se - du * (1 - q.u) - dv * (1 - q.v);
}

/** Zero-alloc exact triangle probe writing `[y, dy/dx, dy/dz, river]` into caller-owned `out` (length >= 4), matching rendered `nwSe` mesh to <= 1e-12 m! */
export function sampleTerrain(hf: Heightfield, x: number, z: number, out: Float64Array): void {
  if (out.length < 4) throw new RangeError("sampleTerrain output Float64Array must have length >= 4");
  const q = locateQuad(hf, x, z);
  const i00 = q.cz * hf.cols + q.cx;
  const nw = hf.heights[i00] ?? 0;
  const ne = hf.heights[i00 + 1] ?? 0;
  const sw = hf.heights[i00 + hf.cols] ?? 0;
  const se = hf.heights[i00 + hf.cols + 1] ?? 0;
  const split = hf.nwSe[q.cz * (hf.cols - 1) + q.cx] === 1;
  const north = split ? q.u >= q.v : q.u + q.v <= 1;
  const du = north ? ne - nw : se - sw;
  const dv = split === north ? se - ne : sw - nw;
  out[0] = split || north ? nw + du * q.u + dv * q.v : se - du * (1 - q.u) - dv * (1 - q.v);
  out[1] = du / hf.cellSize;
  out[2] = dv / hf.cellSize;
  out[3] = sampleQuadScalar(hf.rivers, hf, q);
}

/** Exact triangle-interpolated height at world `(x, z)` (0 heap allocations, matches rendered mesh!). */
export function sampleHeight(hf: Heightfield, x: number, z: number): number {
  return sampleQuadScalar(hf.heights, hf, locateQuad(hf, x, z));
}

/** Exact triangle-interpolated river channel strength `[0, 1]` at world `(x, z)` (0 heap allocations). */
export function sampleRiver(hf: Heightfield, x: number, z: number): number {
  return sampleQuadScalar(hf.rivers, hf, locateQuad(hf, x, z));
}

/** Exact terrain slope as rise-over-run `sqrt((dy/dx)^2 + (dy/dz)^2)` at world `(x, z)` (0 heap allocations). */
export function sampleSlope(hf: Heightfield, x: number, z: number): number {
  const q = locateQuad(hf, x, z);
  const i00 = q.cz * hf.cols + q.cx;
  const nw = hf.heights[i00] ?? 0;
  const ne = hf.heights[i00 + 1] ?? 0;
  const sw = hf.heights[i00 + hf.cols] ?? 0;
  const se = hf.heights[i00 + hf.cols + 1] ?? 0;
  const split = hf.nwSe[q.cz * (hf.cols - 1) + q.cx] === 1;
  const north = split ? q.u >= q.v : q.u + q.v <= 1;
  const du = (north ? ne - nw : se - sw) / hf.cellSize;
  const dv = (split === north ? se - ne : sw - nw) / hf.cellSize;
  return Math.sqrt(du * du + dv * dv);
}

/** Exact unit surface normal `[nx, ny, nz]` at world `(x, z)` written into caller-owned `out` (length >= 3, 0 heap allocations). */
export function sampleNormal(hf: Heightfield, x: number, z: number, out: Float64Array): void {
  if (out.length < 3) throw new RangeError("sampleNormal output Float64Array must have length >= 3");
  const q = locateQuad(hf, x, z);
  const i00 = q.cz * hf.cols + q.cx;
  const nw = hf.heights[i00] ?? 0;
  const ne = hf.heights[i00 + 1] ?? 0;
  const sw = hf.heights[i00 + hf.cols] ?? 0;
  const se = hf.heights[i00 + hf.cols + 1] ?? 0;
  const split = hf.nwSe[q.cz * (hf.cols - 1) + q.cx] === 1;
  const north = split ? q.u >= q.v : q.u + q.v <= 1;
  const dx = (north ? ne - nw : se - sw) / hf.cellSize;
  const dz = (split === north ? se - ne : sw - nw) / hf.cellSize;
  const inv = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
  out[0] = -dx * inv;
  out[1] = inv;
  out[2] = -dz * inv;
}

/** Deterministic FNV-1a content hash across dimensions, heights, rivers & quad diagonals (`Bun === Node`). */
export function hashHeightfield(hf: Heightfield): StateHash {
  const scratch = new DataView(new ArrayBuffer(8));
  const acc = { h: FNV_OFFSET_BASIS };
  acc.h = fnvMixU32(acc.h, hf.cols);
  acc.h = fnvMixU32(acc.h, hf.rows);
  acc.h = fnvMixF64(acc.h, hf.cellSize, scratch);
  acc.h = fnvMixF64(acc.h, hf.originX, scratch);
  acc.h = fnvMixF64(acc.h, hf.originZ, scratch);
  acc.h = fnvMixF64(acc.h, hf.seaLevel, scratch);
  for (let i = 0; i < hf.heights.length; i += 1) acc.h = fnvMixF64(acc.h, hf.heights[i] ?? 0, scratch);
  for (let i = 0; i < hf.rivers.length; i += 1) acc.h = fnvMixF64(acc.h, hf.rivers[i] ?? 0, scratch);
  for (let i = 0; i < hf.nwSe.length; i += 1) acc.h = fnvMixU32(acc.h, hf.nwSe[i] ?? 0);
  return stateHash(acc.h);
}
