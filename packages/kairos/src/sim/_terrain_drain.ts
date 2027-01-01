// Internal deterministic Priority-Flood drainage solver + Talus 4.1 river-line rasterizer (0 deps, 100% deterministic Bun === Node!).

export interface TalusRiverLine {
  readonly order: number;
  readonly cells: ReadonlyArray<readonly [row: number, col: number]>;
}

export interface DrainageResult {
  /** Depression-filled drainage level per cell (monotonically non-increasing downstream: rivers never climb!). */
  readonly level: Float32Array;
  /** Normalized river strength in [0, 1] per cell (0 below threshold). */
  readonly rivers: Float32Array;
  /** Directed downstream receiver cell index (-1 for outlets/sea). */
  readonly receiver: Int32Array;
}

interface DrainHeap {
  readonly cells: Int32Array;
  readonly levels: Float32Array;
  readonly seqs: Int32Array;
  size: number;
  nextSeq: number;
}

function heapLess(h: DrainHeap, a: number, b: number): boolean {
  const la = h.levels[a] ?? 0;
  const lb = h.levels[b] ?? 0;
  return la !== lb ? la < lb : (h.seqs[a] ?? 0) < (h.seqs[b] ?? 0);
}

function heapSwap(h: DrainHeap, a: number, b: number): void {
  const tc = h.cells[a] ?? 0; h.cells[a] = h.cells[b] ?? 0; h.cells[b] = tc;
  const tl = h.levels[a] ?? 0; h.levels[a] = h.levels[b] ?? 0; h.levels[b] = tl;
  const ts = h.seqs[a] ?? 0; h.seqs[a] = h.seqs[b] ?? 0; h.seqs[b] = ts;
}

function heapPush(h: DrainHeap, cell: number, level: number): void {
  const pos = { i: h.size };
  h.cells[pos.i] = cell;
  h.levels[pos.i] = level;
  h.seqs[pos.i] = h.nextSeq;
  h.size += 1;
  h.nextSeq += 1;
  while (pos.i > 0) {
    const parent = (pos.i - 1) >>> 1;
    if (!heapLess(h, pos.i, parent)) break;
    heapSwap(h, pos.i, parent);
    pos.i = parent;
  }
}

function heapPop(h: DrainHeap): number {
  const top = h.cells[0] ?? 0;
  h.size -= 1;
  if (h.size === 0) return top;
  h.cells[0] = h.cells[h.size] ?? 0;
  h.levels[0] = h.levels[h.size] ?? 0;
  h.seqs[0] = h.seqs[h.size] ?? 0;
  const pos = { i: 0 };
  while (pos.i * 2 + 1 < h.size) {
    const left = pos.i * 2 + 1;
    const right = left + 1;
    const best = right < h.size && heapLess(h, right, left) ? right : left;
    if (!heapLess(h, best, pos.i)) break;
    heapSwap(h, pos.i, best);
    pos.i = best;
  }
  return top;
}

function seedBoundaryOutlets(
  heights: Float32Array,
  cols: number,
  rows: number,
  seaLevel: number,
  st: { readonly heap: DrainHeap; readonly seen: Uint8Array; readonly level: Float32Array },
): void {
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const idx = r * cols + c;
      const h = heights[idx] ?? 0;
      const isBorder = r === 0 || c === 0 || r === rows - 1 || c === cols - 1;
      if (isBorder || h <= seaLevel) {
        st.seen[idx] = 1;
        st.level[idx] = h;
        heapPush(st.heap, idx, h);
      }
    }
  }
}

function normalizeRiverAreas(area: Float32Array, heights: Float32Array, seaLevel: number): Float32Array {
  const n = heights.length;
  const peak = { max: 0 };
  for (let i = 0; i < n; i += 1) {
    const a = area[i] ?? 0;
    if ((heights[i] ?? 0) > seaLevel && a > peak.max) peak.max = a;
  }
  const rivers = new Float32Array(n);
  const minArea = Math.max(4, Math.sqrt(n) * 0.45);
  if (peak.max <= minArea) return rivers;
  const span = peak.max - minArea;
  for (let i = 0; i < n; i += 1) {
    const a = area[i] ?? 0;
    if ((heights[i] ?? 0) > seaLevel && a >= minArea) {
      rivers[i] = Math.min(1, Math.sqrt((a - minArea) / span));
    }
  }
  return rivers;
}

function accumulateFlow(popOrder: Int32Array, poppedCount: number, receiver: Int32Array, heights: Float32Array, seaLevel: number): Float32Array {
  const area = new Float32Array(heights.length);
  area.fill(1);
  for (let k = poppedCount - 1; k >= 0; k -= 1) {
    const cell = popOrder[k] ?? 0;
    const recv = receiver[cell] ?? -1;
    if (recv >= 0) area[recv] = (area[recv] ?? 0) + (area[cell] ?? 0);
  }
  return normalizeRiverAreas(area, heights, seaLevel);
}

/** Deterministic Priority-Flood D8 drainage solver (zero pit dead-ends, monotonically non-climbing `level`, zero `Math.log`). */
export function computeTerrainDrainage(heights: Float32Array, cols: number, rows: number, seaLevel = 0): DrainageResult {
  const n = cols * rows;
  const d8Dr = [-1, -1, -1, 0, 0, 1, 1, 1];
  const d8Dc = [-1, 0, 1, -1, 1, -1, 0, 1];
  const heap: DrainHeap = {
    cells: new Int32Array(n),
    levels: new Float32Array(n),
    seqs: new Int32Array(n),
    size: 0,
    nextSeq: 0,
  };
  const seen = new Uint8Array(n);
  const level = new Float32Array(n);
  const receiver = new Int32Array(n).fill(-1);
  const popOrder = new Int32Array(n);
  seedBoundaryOutlets(heights, cols, rows, seaLevel, { heap, seen, level });

  const popped = { n: 0 };
  while (heap.size > 0) {
    const cell = heapPop(heap);
    popOrder[popped.n] = cell;
    popped.n += 1;
    const r = Math.floor(cell / cols);
    const c = cell - r * cols;
    const curLvl = level[cell] ?? 0;
    for (let d = 0; d < 8; d += 1) {
      const nr = r + (d8Dr[d] ?? 0);
      const nc = c + (d8Dc[d] ?? 0);
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
      const nIdx = nr * cols + nc;
      if (seen[nIdx] !== 0) continue;
      seen[nIdx] = 1;
      receiver[nIdx] = cell;
      const nextLvl = Math.max(heights[nIdx] ?? 0, curLvl);
      level[nIdx] = nextLvl;
      heapPush(heap, nIdx, nextLvl);
    }
  }
  return { level, rivers: accumulateFlow(popOrder, popped.n, receiver, heights, seaLevel), receiver };
}

function forceDiagonalLink(
  nwSe: Uint8Array,
  dims: { readonly cols: number; readonly rows: number },
  a: readonly [number, number],
  b: readonly [number, number],
): void {
  const dr = b[0] - a[0];
  const dc = b[1] - a[1];
  if (Math.abs(dr) !== 1 || Math.abs(dc) !== 1) return;
  const qr = Math.min(a[0], b[0]);
  const qc = Math.min(a[1], b[1]);
  if (qr >= 0 && qr < dims.rows - 1 && qc >= 0 && qc < dims.cols - 1) {
    nwSe[qr * (dims.cols - 1) + qc] = dr === dc ? 1 : 0;
  }
}

function stampRiverLine(
  rivers: Float32Array,
  nwSe: Uint8Array,
  dims: { readonly cols: number; readonly rows: number },
  line: TalusRiverLine,
  strength: number,
): void {
  for (let i = 0; i < line.cells.length; i += 1) {
    const cur = line.cells[i];
    if (cur === undefined) continue;
    const [r, c] = cur;
    if (r >= 0 && r < dims.rows && c >= 0 && c < dims.cols) {
      const idx = r * dims.cols + c;
      if (strength > (rivers[idx] ?? 0)) rivers[idx] = strength;
    }
    const next = line.cells[i + 1];
    if (next !== undefined) forceDiagonalLink(nwSe, dims, cur, next);
  }
}

/** Rasterizes Talus 4.1 `heightmap_rivers.json` `lines` directly into a normalized `[0, 1]` river mask & forces quad diagonals on diagonal links! */
export function rasterizeTalusRivers(
  cols: number,
  rows: number,
  lines: ReadonlyArray<TalusRiverLine>,
  nwSe: Uint8Array,
  maxOrderOverride?: number,
): Float32Array {
  const rivers = new Float32Array(cols * rows);
  const maxOrder = Math.max(1, maxOrderOverride ?? lines.reduce((m, ln) => Math.max(m, ln.order), 1));
  const dims = { cols, rows };
  for (const line of lines) {
    const strength = Math.max(0.25, Math.min(1, Math.sqrt(Math.max(1, line.order) / maxOrder)));
    stampRiverLine(rivers, nwSe, dims, line, strength);
  }
  return rivers;
}

/** Builds Talus-compatible per-quad `nwSe` diagonals (`|NW-SE| <= |SW-NE|`), then overrides diagonals along D8 river receivers. */
export function buildQuadDiagonals(heights: Float32Array, cols: number, rows: number, receiver?: Int32Array): Uint8Array {
  const qCols = cols - 1;
  const qRows = rows - 1;
  const nwSe = new Uint8Array(qCols * qRows);
  for (let r = 0; r < qRows; r += 1) {
    for (let c = 0; c < qCols; c += 1) {
      const nw = heights[r * cols + c] ?? 0;
      const ne = heights[r * cols + c + 1] ?? 0;
      const sw = heights[(r + 1) * cols + c] ?? 0;
      const se = heights[(r + 1) * cols + c + 1] ?? 0;
      nwSe[r * qCols + c] = Math.abs(nw - se) <= Math.abs(sw - ne) ? 1 : 0;
    }
  }
  if (receiver !== undefined) {
    const dims = { cols, rows };
    for (let i = 0; i < receiver.length; i += 1) {
      const recv = receiver[i] ?? -1;
      if (recv < 0) continue;
      const r0 = Math.floor(i / cols);
      const r1 = Math.floor(recv / cols);
      forceDiagonalLink(nwSe, dims, [r0, i - r0 * cols], [r1, recv - r1 * cols]);
    }
  }
  return nwSe;
}
