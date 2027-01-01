// kairos/cli/terrain — Import Talus 4.1 16-bit RAW/PNG + JSON sidecar (with optional --crop) or generate a deterministic river-basin demo (0 Three.js at import!).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { Predicate } from "effect";
import { hashHeightfield, loadTalusHeightfield, type Heightfield, type TalusMeta, type TalusRiverLine } from "../sim/terrain.ts";
import { decodePng16 } from "./_png16.ts";

export interface TerrainCrop {
  readonly x: number;
  readonly z: number;
  readonly cols: number;
  readonly rows: number;
}

export interface TerrainImportOptions {
  readonly input: string;
  readonly meta?: string;
  readonly outDir: string;
  readonly crop?: TerrainCrop;
  readonly cellSize?: number;
}

export interface TerrainImportResult {
  readonly r16Path: string;
  readonly metaPath: string;
  readonly cols: number;
  readonly rows: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly riverCells: number;
  readonly hash: number;
  readonly summary: string;
}

export function parseCropSpec(raw: string): TerrainCrop {
  const parts = raw.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) {
    throw new RangeError(`Invalid --crop "${raw}" (expected "x,z,cols,rows" integers)`);
  }
  const [x, z, cols, rows] = parts;
  if ((x ?? -1) < 0 || (z ?? -1) < 0 || (cols ?? 0) < 2 || (rows ?? 0) < 2) {
    throw new RangeError(`Invalid --crop bounds "${raw}" (require x>=0, z>=0, cols>=2, rows>=2)`);
  }
  return { x: x ?? 0, z: z ?? 0, cols: cols ?? 2, rows: rows ?? 2 };
}

function parseRiverLines(raw: unknown): ReadonlyArray<TalusRiverLine> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: TalusRiverLine[] = [];
  for (const item of raw) {
    if (!Predicate.isObject(item) || typeof item.order !== "number" || !Array.isArray(item.cells)) continue;
    const cells: Array<readonly [number, number]> = [];
    for (const c of item.cells) {
      if (Array.isArray(c) && typeof c[0] === "number" && typeof c[1] === "number") cells.push([c[0], c[1]]);
    }
    if (cells.length > 0) out.push({ order: item.order, cells });
  }
  return out;
}

const optNum = (raw: Record<string, unknown>, key: string): number | undefined => {
  const v = raw[key];
  return typeof v === "number" ? v : undefined;
};

function parseTalusMetaJson(raw: unknown): TalusMeta {
  if (!Predicate.isObject(raw)) throw new RangeError("Talus metadata JSON must be an object");
  const shape: readonly [number, number] | undefined =
    Array.isArray(raw.shape) && typeof raw.shape[0] === "number" && typeof raw.shape[1] === "number"
      ? [raw.shape[0], raw.shape[1]]
      : undefined;
  const lines = parseRiverLines(raw.lines);
  const pairs: Array<readonly [string, number | undefined]> = [
    ["resolution", optNum(raw, "resolution")], ["width", optNum(raw, "width")], ["length", optNum(raw, "length")],
    ["cell_size_m", optNum(raw, "cell_size_m")], ["cellSize", optNum(raw, "cellSize")],
    ["max_height_m", optNum(raw, "max_height_m")], ["sea_level", optNum(raw, "sea_level")],
    ["minHeight", optNum(raw, "minHeight")], ["maxHeight", optNum(raw, "maxHeight")],
    ["originX", optNum(raw, "originX")], ["originZ", optNum(raw, "originZ")],
    ["maxRiverOrder", optNum(raw, "maxRiverOrder")],
  ];
  const nums: Record<string, number> = {};
  for (const [k, v] of pairs) if (v !== undefined) nums[k] = v;
  return {
    ...nums,
    ...(shape === undefined ? {} : { shape }),
    ...(lines === undefined ? {} : { lines }),
  };
}

function cropRaw16(rawLe16: Uint8Array, srcCols: number, srcRows: number, crop: TerrainCrop): Uint8Array {
  const expectedBytes = srcCols * srcRows * 2;
  if (rawLe16.byteLength !== expectedBytes) {
    throw new RangeError(`Truncated or mismatched 16-bit RAW heightmap: expected ${String(expectedBytes)} bytes for ${String(srcCols)}x${String(srcRows)}, got ${String(rawLe16.byteLength)}`);
  }
  if (crop.x + crop.cols > srcCols || crop.z + crop.rows > srcRows) {
    throw new RangeError(`Crop [${String(crop.x)},${String(crop.z)} ${String(crop.cols)}x${String(crop.rows)}] exceeds ${String(srcCols)}x${String(srcRows)}`);
  }
  const out = new Uint8Array(crop.cols * crop.rows * 2);
  for (let r = 0; r < crop.rows; r += 1) {
    const srcOff = ((crop.z + r) * srcCols + crop.x) * 2;
    out.set(rawLe16.subarray(srcOff, srcOff + crop.cols * 2), r * crop.cols * 2);
  }
  return out;
}

function splitOneRiverLine(ln: TalusRiverLine, crop: TerrainCrop, out: TalusRiverLine[]): void {
  const seg: Array<readonly [number, number]> = [];
  const flush = (): void => {
    if (seg.length > 0) { out.push({ order: ln.order, cells: seg.splice(0) }); }
  };
  for (const [r, c] of ln.cells) {
    const nr = r - crop.z;
    const nc = c - crop.x;
    if (nr >= 0 && nr < crop.rows && nc >= 0 && nc < crop.cols) seg.push([nr, nc]);
    else flush(); // Split on exit so re-entering lines NEVER join exit -> re-entry!
  }
  flush();
}

function cropRiverLines(lines: ReadonlyArray<TalusRiverLine> | undefined, crop: TerrainCrop): ReadonlyArray<TalusRiverLine> | undefined {
  if (lines === undefined) return undefined;
  const out: TalusRiverLine[] = [];
  for (const ln of lines) splitOneRiverLine(ln, crop, out);
  return out;
}

function writeTerrainOutput(outDir: string, rawLe16: Uint8Array, meta: TalusMeta, hf: Heightfield): TerrainImportResult {
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });
  const r16Path = join(absOut, "terrain.r16");
  const metaPath = join(absOut, "terrain.json");
  writeFileSync(r16Path, rawLe16);
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  const riverCells = hf.rivers.reduce((n, v) => n + (v >= 0.45 ? 1 : 0), 0);
  const hash = hashHeightfield(hf);
  const summary =
    `[kairos terrain] ${String(hf.cols)}x${String(hf.rows)} cell=${String(hf.cellSize)}m ` +
    `elev=[${hf.minHeight.toFixed(1)}, ${hf.maxHeight.toFixed(1)}]m riverCells=${String(riverCells)} hash=${String(hash)} out=${absOut}`;
  return { r16Path, metaPath, cols: hf.cols, rows: hf.rows, minHeight: hf.minHeight, maxHeight: hf.maxHeight, riverCells, hash, summary };
}

function resolveSourceDims(decoded: { readonly width: number; readonly height: number } | undefined, meta: TalusMeta): { readonly cols: number; readonly rows: number } {
  const rows = decoded?.height ?? meta.shape?.[0] ?? meta.length ?? meta.resolution ?? 0;
  const cols = decoded?.width ?? meta.shape?.[1] ?? meta.width ?? meta.resolution ?? 0;
  if (cols < 2 || rows < 2) throw new RangeError("Could not determine terrain cols/rows (pass --meta or a 16-bit PNG)");
  return { cols, rows };
}

function loadTerrainSource(options: TerrainImportOptions): { readonly rawLe16: Uint8Array; readonly meta: TalusMeta; readonly cols: number; readonly rows: number } {
  const absIn = resolve(options.input);
  const bytes = new Uint8Array(readFileSync(absIn));
  const decoded = extname(absIn).toLowerCase() === ".png" ? decodePng16(bytes) : undefined;
  const meta: TalusMeta = options.meta === undefined
    ? (decoded === undefined ? {} : { shape: [decoded.height, decoded.width] })
    : parseTalusMetaJson(JSON.parse(readFileSync(resolve(options.meta), "utf8")));
  const { cols, rows } = resolveSourceDims(decoded, meta);
  return { rawLe16: decoded?.rawLe16 ?? bytes, meta, cols, rows };
}

function resolveMaxRiverOrder(meta: TalusMeta): number | undefined {
  if (meta.maxRiverOrder !== undefined) return meta.maxRiverOrder;
  if (meta.lines === undefined) return undefined;
  return Math.max(1, meta.lines.reduce((m, l) => Math.max(m, l.order), 1));
}

function resolveCroppedOrigin(meta: TalusMeta, crop: TerrainCrop | undefined, cell: number): { readonly originX?: number; readonly originZ?: number } {
  const ox = (meta.originX ?? 0) + (crop === undefined ? 0 : crop.x * cell);
  const oz = (meta.originZ ?? 0) + (crop === undefined ? 0 : crop.z * cell);
  return {
    ...(ox === 0 && meta.originX === undefined ? {} : { originX: ox }),
    ...(oz === 0 && meta.originZ === undefined ? {} : { originZ: oz }),
  };
}

function computeCroppedMeta(src: { readonly meta: TalusMeta; readonly cols: number; readonly rows: number }, options: TerrainImportOptions): TalusMeta {
  const crop = options.crop;
  const cell = options.cellSize ?? src.meta.cell_size_m ?? src.meta.cellSize ?? 64;
  const finalLines = crop === undefined ? src.meta.lines : cropRiverLines(src.meta.lines, crop);
  const maxRiverOrder = resolveMaxRiverOrder(src.meta);
  return {
    ...src.meta,
    ...resolveCroppedOrigin(src.meta, crop, cell),
    shape: [crop?.rows ?? src.rows, crop?.cols ?? src.cols],
    ...(options.cellSize === undefined ? {} : { cell_size_m: options.cellSize }),
    ...(maxRiverOrder === undefined ? {} : { maxRiverOrder }),
    ...(finalLines === undefined ? {} : { lines: finalLines }),
  };
}

/** Imports a Talus 4.1 16-bit PNG or RAW/R16 heightmap + JSON sidecar (with optional `--crop`) into clean browser-ready `.r16` + `.json`! */
export function importTalusTerrain(options: TerrainImportOptions): TerrainImportResult {
  const src = loadTerrainSource(options);
  const finalRaw = options.crop === undefined ? src.rawLe16 : cropRaw16(src.rawLe16, src.cols, src.rows, options.crop);
  const finalMeta = computeCroppedMeta(src, options);
  return writeTerrainOutput(options.outDir, finalRaw, finalMeta, loadTalusHeightfield(finalRaw, finalMeta));
}

/** Generates a deterministic 65x65 alpine river-valley heightfield (`.r16` + `.json`) with a continuous meandering river crossing 4 chunks! */
export function generateDemoTerrain(outDir: string, size = 65, cellSize = 4): TerrainImportResult {
  const n = Math.max(9, Math.min(257, Math.floor(size)));
  const minH = -4;
  const maxH = 44;
  const rawLe16 = new Uint8Array(n * n * 2);
  const dv = new DataView(rawLe16.buffer);
  for (let r = 0; r < n; r += 1) {
    const vz = r / (n - 1);
    const riverCol = (n - 1) * (0.5 + 0.16 * Math.sin(vz * Math.PI * 2.2));
    for (let c = 0; c < n; c += 1) {
      const vx = c / (n - 1);
      const distRiver = Math.abs(c - riverCol) / (n * 0.22);
      const valley = Math.min(1, distRiver * distRiver) * 28;
      const slope = (1 - vz) * 14;
      const ridge = Math.sin(vx * Math.PI * 3) * Math.cos(vz * Math.PI * 2.5) * 4.5 + Math.sin((vx + vz) * 11) * 1.4;
      const coast = vz > 0.86 ? (vz - 0.86) * 45 : 0;
      const h = Math.max(minH, Math.min(maxH, valley + slope + ridge - coast - 1.5));
      const u16 = Math.max(0, Math.min(65535, Math.round(((h - minH) / (maxH - minH)) * 65535)));
      dv.setUint16((r * n + c) * 2, u16, true);
    }
  }
  const meta: TalusMeta = { shape: [n, n], cellSize, minHeight: minH, maxHeight: maxH, sea_level: 0 };
  const hf = loadTalusHeightfield(rawLe16, meta);
  return writeTerrainOutput(outDir, rawLe16, meta, hf);
}
