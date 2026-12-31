// kairos/sim/spatial — Flat f64 SpatialIndex reading directly from ECS Transform (conservative AABB reject, distance, nearest, filtered views).

import { entityId, type EntityId } from "../protocol/ids.ts";
import { PHASE_ALL, phaseMaskIntersects, type PhaseMask } from "../protocol/phase.ts";
import { fnvMixU32 } from "../protocol/snapshot.ts";
import {
  fillVolumeContext,
  isValidVolumeShape,
  makeVolumeContext,
  shapeContainsDelta,
  type VolumeShape,
  type VolumeTestContext,
} from "../protocol/volume.ts";
import { growF64, growU32 } from "./_storage.ts";
import type { RefTagSet, TagQuery } from "./tags.ts";

export interface ContactFilter {
  readonly excludeSource?: EntityId;
  readonly requiredTags?: TagQuery;
  readonly include?: (target: EntityId) => boolean;
}

export interface ContactView {
  readonly count: number;
  targetAt(index: number): EntityId;
  pointX(index: number): number;
  pointY(index: number): number;
  pointZ(index: number): number;
  normalX(index: number): number;
  normalY(index: number): number;
  normalZ(index: number): number;
  distance(index: number): number;
  /** Index of the nearest contact (tie-broken by smallest EntityId), or -1 when empty. */
  nearest(): number;
}

export interface SpatialTransform {
  x: Float64Array<ArrayBuffer>;
  y: Float64Array<ArrayBuffer>;
  z: Float64Array<ArrayBuffer>;
  yaw: Float64Array<ArrayBuffer>;
}

export interface SpatialSource {
  readonly count: number;
  readonly entities: Uint32Array<ArrayBuffer>;
  readonly presenceLo: Uint32Array<ArrayBuffer>;
  readonly slotByEntity: ReadonlyMap<number, number>;
  readonly stepping: boolean;
  readonly transform: SpatialTransform;
}

export interface SpatialIndex {
  worldPosition(entity: EntityId, out: Float64Array): void;
  setPhase(entity: EntityId, mask: PhaseMask): void;
  phaseOf(entity: EntityId): PhaseMask;
  remove(entity: EntityId): void;
  resetContacts(): void;
  emptyContacts(): ContactView;
  queryEntityContacts(
    originEntity: EntityId,
    shape: VolumeShape,
    phaseMask: PhaseMask,
    filter?: ContactFilter,
    tags?: RefTagSet,
  ): ContactView;
  filterView(source: ContactView, accept: (target: EntityId, index: number) => boolean): ContactView;
  hashState(h: number): number;
}

interface ContactArena {
  cap: number;
  top: number;
  targets: Uint32Array<ArrayBuffer>;
  px: Float64Array<ArrayBuffer>;
  py: Float64Array<ArrayBuffer>;
  pz: Float64Array<ArrayBuffer>;
  nx: Float64Array<ArrayBuffer>;
  ny: Float64Array<ArrayBuffer>;
  nz: Float64Array<ArrayBuffer>;
  dist: Float64Array<ArrayBuffer>;
}

interface SpatialState {
  readonly source: SpatialSource;
  readonly phases: Map<number, PhaseMask>;
  readonly arena: ContactArena;
  readonly ctx: VolumeTestContext;
  epoch: number;
}

function makeContactArena(cap: number): ContactArena {
  return {
    cap,
    top: 0,
    targets: new Uint32Array(cap),
    px: new Float64Array(cap),
    py: new Float64Array(cap),
    pz: new Float64Array(cap),
    nx: new Float64Array(cap),
    ny: new Float64Array(cap),
    nz: new Float64Array(cap),
    dist: new Float64Array(cap),
  };
}

function growContactArena(c: ContactArena): void {
  c.cap *= 2;
  c.targets = growU32(c.targets, c.cap);
  c.px = growF64(c.px, c.cap);
  c.py = growF64(c.py, c.cap);
  c.pz = growF64(c.pz, c.cap);
  c.nx = growF64(c.nx, c.cap);
  c.ny = growF64(c.ny, c.cap);
  c.nz = growF64(c.nz, c.cap);
  c.dist = growF64(c.dist, c.cap);
}

class GuardedContactView implements ContactView {
  private readonly st: SpatialState;
  private readonly arena: ContactArena;
  private readonly start: number;
  private readonly len: number;
  private readonly expectedEpoch: number;

  constructor(st: SpatialState, arena: ContactArena, start: number, len: number) {
    this.st = st;
    this.arena = arena;
    this.start = start;
    this.len = len;
    this.expectedEpoch = st.epoch;
  }

  get count(): number {
    if (this.st.epoch !== this.expectedEpoch) {
      throw new RangeError("Stale ContactView accessed after world.step() or despawn()");
    }
    return this.len;
  }

  private idx(index: number): number {
    if ((index >>> 0) !== index || index >= this.count) {
      throw new RangeError(`ContactView index out of bounds: ${String(index)}`);
    }
    return this.start + index;
  }

  targetAt(index: number): EntityId { return entityId(this.arena.targets[this.idx(index)] ?? 0); }
  pointX(index: number): number { return this.arena.px[this.idx(index)] ?? 0; }
  pointY(index: number): number { return this.arena.py[this.idx(index)] ?? 0; }
  pointZ(index: number): number { return this.arena.pz[this.idx(index)] ?? 0; }
  normalX(index: number): number { return this.arena.nx[this.idx(index)] ?? 0; }
  normalY(index: number): number { return this.arena.ny[this.idx(index)] ?? 1; }
  normalZ(index: number): number { return this.arena.nz[this.idx(index)] ?? 0; }
  distance(index: number): number { return this.arena.dist[this.idx(index)] ?? 0; }

  nearest(): number {
    const n = this.count;
    if (n === 0) return -1;
    const base = this.start;
    const best = { idx: 0, d: this.arena.dist[base] ?? 0, id: this.arena.targets[base] ?? 0 };
    for (let i = 1; i < n; i += 1) {
      const d = this.arena.dist[base + i] ?? 0;
      const id = this.arena.targets[base + i] ?? 0;
      if (d < best.d || (d === best.d && id < best.id)) {
        best.idx = i;
        best.d = d;
        best.id = id;
      }
    }
    return best.idx;
  }
}

function appendArenaContact(
  arena: ContactArena,
  tx: SpatialTransform,
  ctx: VolumeTestContext,
  target: number,
  slot: number,
): void {
  if (arena.top >= arena.cap) growContactArena(arena);
  const k = arena.top;
  const { dx, dy, dz } = ctx;
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const hasNormal = dist > 1e-9 && Number.isFinite(dist);
  // `+ 0` turns -0 into +0, keeping values canonical.
  arena.targets[k] = target;
  arena.px[k] = (tx.x[slot] ?? 0) + 0;
  arena.py[k] = (tx.y[slot] ?? 0) + 0;
  arena.pz[k] = (tx.z[slot] ?? 0) + 0;
  arena.nx[k] = hasNormal ? dx / dist + 0 : 0;
  arena.ny[k] = hasNormal ? dy / dist + 0 : 1;
  arena.nz[k] = hasNormal ? dz / dist + 0 : 0;
  arena.dist[k] = (Number.isFinite(dist) ? dist : 0) + 0;
  arena.top = k + 1;
}

function copyArenaEntry(arena: ContactArena, from: number, to: number): void {
  arena.targets[to] = arena.targets[from] ?? 0;
  arena.px[to] = arena.px[from] ?? 0;
  arena.py[to] = arena.py[from] ?? 0;
  arena.pz[to] = arena.pz[from] ?? 0;
  arena.nx[to] = arena.nx[from] ?? 0;
  arena.ny[to] = arena.ny[from] ?? 1;
  arena.nz[to] = arena.nz[from] ?? 0;
  arena.dist[to] = arena.dist[from] ?? 0;
}

function matchesEntityMeta(
  st: SpatialState,
  target: number,
  mask: PhaseMask,
  filter: ContactFilter | undefined,
  tags: RefTagSet | undefined,
): boolean {
  if (target === filter?.excludeSource) return false;
  if (!phaseMaskIntersects(st.phases.get(target) ?? PHASE_ALL, mask)) return false;
  const req = filter?.requiredTags;
  return req === undefined || tags === undefined || tags.matches(entityId(target), req);
}

// `include` may run nested queries: they push above `end` (and may regrow the arrays), so candidates are compacted in place afterwards.
function compactIncluded(st: SpatialState, arena: ContactArena, start: number, include: (target: EntityId) => boolean): number {
  const kept = { count: 0 };
  const end = arena.top;
  const { epoch } = st;
  for (let r = start; r < end; r += 1) {
    const included = include(entityId(arena.targets[r] ?? 0));
    if (st.epoch !== epoch) throw new RangeError("ContactFilter.include must not despawn entities or step the World");
    if (!included) continue;
    if (start + kept.count !== r) copyArenaEntry(arena, r, start + kept.count);
    kept.count += 1;
  }
  if (arena.top === end) arena.top = start + kept.count;
  return kept.count;
}

function wrapContactView(
  st: SpatialState,
  arena: ContactArena,
  start: number,
  include: ((target: EntityId) => boolean) | undefined,
): ContactView {
  const count = include === undefined ? arena.top - start : compactIncluded(st, arena, start, include);
  return new GuardedContactView(st, arena, start, count);
}

function scanContacts(
  st: SpatialState,
  shape: VolumeShape,
  mask: PhaseMask,
  filter: ContactFilter | undefined,
  tags: RefTagSet | undefined,
): ContactView {
  const arena = st.source.stepping ? st.arena : makeContactArena(16);
  const start = arena.top;
  const tx = st.source.transform;
  const { x: xs, y: ys, z: zs } = tx;
  const { entities, presenceLo, count: entityCount } = st.source;
  const { ctx } = st;
  const { ox, oy, oz, halfX, halfY, halfZ } = ctx;

  for (let slot = 0; slot < entityCount; slot += 1) {
    const dx = (xs[slot] ?? 0) - ox;
    if (Math.abs(dx) > halfX) continue;
    const dz = (zs[slot] ?? 0) - oz;
    if (Math.abs(dz) > halfZ) continue;
    const dy = (ys[slot] ?? 0) - oy;
    if (Math.abs(dy) > halfY || ((presenceLo[slot] ?? 0) & 1) === 0) continue;
    ctx.dx = dx;
    ctx.dy = dy;
    ctx.dz = dz;
    if (!shapeContainsDelta(shape, ctx)) continue;
    const target = entities[slot] ?? 0;
    if (matchesEntityMeta(st, target, mask, filter, tags)) appendArenaContact(arena, tx, ctx, target, slot);
  }

  return wrapContactView(st, arena, start, filter?.include);
}

function requireTagsFor(filter: ContactFilter | undefined, tags: RefTagSet | undefined): void {
  if (filter?.requiredTags !== undefined && tags === undefined) {
    throw new RangeError("queryEntityContacts with requiredTags requires a RefTagSet");
  }
}

function requireSlot(source: SpatialSource, entity: EntityId): number {
  const slot = source.slotByEntity.get(entity);
  if (slot === undefined) throw new RangeError(`Unknown spatial entity: ${String(entity)}`);
  return slot;
}

function requireTransformSlot(source: SpatialSource, entity: EntityId): number {
  const slot = requireSlot(source, entity);
  if (((source.presenceLo[slot] ?? 0) & 1) === 0) {
    throw new RangeError(`Entity ${String(entity)} has no Transform component`);
  }
  return slot;
}

function hashSpatialEntries(st: SpatialState, h: number): number {
  const { count, entities } = st.source;
  for (let slot = 0, acc = fnvMixU32(h, count); ; slot += 1) {
    if (slot === count) return acc;
    const id = entities[slot] ?? 0;
    acc = fnvMixU32(acc, st.phases.get(id) ?? PHASE_ALL);
  }
}

export function makeSpatialIndex(source: SpatialSource): SpatialIndex {
  const st: SpatialState = {
    source,
    phases: new Map<number, PhaseMask>(),
    arena: makeContactArena(128),
    ctx: makeVolumeContext(),
    epoch: 0,
  };

  return {
    worldPosition(entity, out): void {
      if (out.length < 3) throw new RangeError("worldPosition output must have length >= 3");
      const slot = requireTransformSlot(source, entity);
      const tx = source.transform;
      out[0] = tx.x[slot] ?? 0;
      out[1] = tx.y[slot] ?? 0;
      out[2] = tx.z[slot] ?? 0;
    },
    setPhase(entity, mask): void {
      requireSlot(source, entity);
      st.phases.set(entity, mask);
    },
    phaseOf: (entity) => st.phases.get(entity) ?? PHASE_ALL,
    remove(entity): void {
      st.phases.delete(entity);
      st.epoch = (st.epoch + 1) >>> 0;
    },
    resetContacts(): void {
      st.arena.top = 0;
      st.epoch = (st.epoch + 1) >>> 0;
    },
    emptyContacts(): ContactView {
      const arena = source.stepping ? st.arena : makeContactArena(0);
      return new GuardedContactView(st, arena, arena.top, 0);
    },
    queryEntityContacts(originEntity, shape, phaseMask, filter, tags): ContactView {
      if (!isValidVolumeShape(shape)) throw new RangeError(`Invalid VolumeShape: "${shape.shape}"`);
      requireTagsFor(filter, tags);
      const slot = requireTransformSlot(source, originEntity);
      const tx = source.transform;
      const yaw = tx.yaw[slot] ?? 0;
      st.ctx.ox = tx.x[slot] ?? 0;
      st.ctx.oy = tx.y[slot] ?? 0;
      st.ctx.oz = tx.z[slot] ?? 0;
      fillVolumeContext(st.ctx, shape, yaw);
      return scanContacts(st, shape, phaseMask, filter, tags);
    },
    filterView(src, accept): ContactView {
      const n = src.count;
      const keptIndices: number[] = [];
      const epoch = st.epoch;
      for (let i = 0; i < n; i += 1) {
        const target = src.targetAt(i);
        const keep = accept(target, i);
        if (st.epoch !== epoch) throw new RangeError("Contact filter must not despawn entities or step the World");
        if (keep) keptIndices.push(i);
      }
      const arena = source.stepping ? st.arena : makeContactArena(Math.max(4, keptIndices.length));
      const start = arena.top;
      for (const i of keptIndices) {
        if (arena.top >= arena.cap) growContactArena(arena);
        const k = arena.top;
        arena.targets[k] = src.targetAt(i);
        arena.px[k] = src.pointX(i);
        arena.py[k] = src.pointY(i);
        arena.pz[k] = src.pointZ(i);
        arena.nx[k] = src.normalX(i);
        arena.ny[k] = src.normalY(i);
        arena.nz[k] = src.normalZ(i);
        arena.dist[k] = src.distance(i);
        arena.top = k + 1;
      }
      return new GuardedContactView(st, arena, start, arena.top - start);
    },
    hashState: (h) => hashSpatialEntries(st, h),
  };
}

export interface Grid2d {
  readonly cols: number;
  readonly rows: number;
  inBounds(col: number, row: number): boolean;
  get(col: number, row: number): number;
  put(col: number, row: number, value: number): boolean;
  take(col: number, row: number): number;
  canFit(col: number, row: number, w: number, h: number): boolean;
  placeRect(col: number, row: number, w: number, h: number, value: number): boolean;
  clearRect(col: number, row: number, w: number, h: number): void;
  neighbors4(col: number, row: number, out: Uint32Array): number;
  clear(): void;
  hashState(h: number): number;
}

/** Genre-agnostic deterministic 2D cell-occupancy grid (`Uint32Array`, 0 = empty) for grids, boards, factories, and tile logic. */
export function makeGrid2d(cols: number, rows: number): Grid2d {
  if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
    throw new RangeError(`Invalid Grid2d size: ${String(cols)}x${String(rows)}`);
  }
  const cells = new Uint32Array(cols * rows);
  const inBounds = (c: number, r: number): boolean => (c | 0) === c && (r | 0) === r && c >= 0 && c < cols && r >= 0 && r < rows;

  function canFit(col: number, row: number, w: number, h: number): boolean {
    if (w <= 0 || h <= 0 || !inBounds(col, row) || !inBounds(col + w - 1, row + h - 1)) return false;
    for (let dy = 0; dy < h; dy += 1) {
      const base = (row + dy) * cols + col;
      for (let dx = 0; dx < w; dx += 1) {
        if ((cells[base + dx] ?? 0) !== 0) return false;
      }
    }
    return true;
  }

  return {
    cols,
    rows,
    inBounds,
    get: (c, r) => (inBounds(c, r) ? (cells[r * cols + c] ?? 0) : 0),
    put(c, r, value): boolean {
      if (!inBounds(c, r) || (cells[r * cols + c] ?? 0) !== 0) return false;
      cells[r * cols + c] = value >>> 0;
      return true;
    },
    take(c, r): number {
      if (!inBounds(c, r)) return 0;
      const idx = r * cols + c;
      const prev = cells[idx] ?? 0;
      cells[idx] = 0;
      return prev;
    },
    canFit,
    placeRect(col, row, w, h, value): boolean {
      if (!canFit(col, row, w, h)) return false;
      const v = value >>> 0;
      for (let dy = 0; dy < h; dy += 1) {
        const base = (row + dy) * cols + col;
        for (let dx = 0; dx < w; dx += 1) cells[base + dx] = v;
      }
      return true;
    },
    clearRect(col, row, w, h): void {
      if (w <= 0 || h <= 0 || !inBounds(col, row) || !inBounds(col + w - 1, row + h - 1)) return;
      for (let dy = 0; dy < h; dy += 1) {
        const base = (row + dy) * cols + col;
        for (let dx = 0; dx < w; dx += 1) cells[base + dx] = 0;
      }
    },
    neighbors4(c, r, out): number {
      const k = { n: 0 };
      const dirs: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      for (const [dc, dr] of dirs) {
        if (!inBounds(c + dc, r + dr) || k.n >= out.length) continue;
        const v = cells[(r + dr) * cols + (c + dc)] ?? 0;
        if (v !== 0) { out[k.n] = v; k.n += 1; }
      }
      return k.n;
    },
    clear(): void { cells.fill(0); },
    hashState(h): number {
      const acc = { h: fnvMixU32(fnvMixU32(h, cols), rows) };
      for (let i = 0; i < cells.length; i += 1) acc.h = fnvMixU32(acc.h, cells[i] ?? 0);
      return acc.h;
    },
  };
}
