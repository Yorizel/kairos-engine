// kairos/sim/spatial — Flat f64 SpatialIndex reading directly from ECS Transform (conservative AABB reject, re-entrant include, zero per-query closures).

import { entityId, type EntityId, type SocketId } from "../protocol/ids.ts";
import { detCos, detSin } from "../protocol/math.ts";
import { PHASE_ALL, phaseMaskIntersects, type PhaseMask } from "../protocol/phase.ts";
import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixString, fnvMixU32, mixUnordered } from "../protocol/snapshot.ts";
import {
  fillVolumeContext,
  isValidVolume,
  isValidVolumeShape,
  makeVolumeContext,
  shapeContainsDelta,
  type SpatialVolume,
  type Vec3,
  type VolumeAnchor,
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
  setSocket(entity: EntityId, socket: SocketId, offset: Vec3): void;
  worldPosition(entity: EntityId, out: Float64Array): void;
  socketPosition(entity: EntityId, socket: SocketId, out: Float64Array): void;
  setPhase(entity: EntityId, mask: PhaseMask): void;
  phaseOf(entity: EntityId): PhaseMask;
  remove(entity: EntityId): void;
  resetContacts(): void;
  queryContacts(volume: SpatialVolume, phaseMask: PhaseMask, filter?: ContactFilter, tags?: RefTagSet): ContactView;
  queryEntityContacts(
    originEntity: EntityId,
    shape: VolumeShape,
    phaseMask: PhaseMask,
    filter?: ContactFilter,
    tags?: RefTagSet,
  ): ContactView;
  hashState(h: number, scratch: DataView): number;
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
}

interface SpatialState {
  readonly source: SpatialSource;
  readonly phases: Map<number, PhaseMask>;
  readonly sockets: Map<number, Map<string, Vec3>>;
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

  private idx(i: number): number {
    const count = this.count;
    if ((i >>> 0) !== i || i >= count) {
      throw new RangeError(`ContactView index out of bounds: ${String(i)} (count ${String(count)})`);
    }
    return this.start + i;
  }

  targetAt(i: number): EntityId {
    return entityId(this.arena.targets[this.idx(i)] ?? 0);
  }

  pointX(i: number): number {
    return this.arena.px[this.idx(i)] ?? 0;
  }

  pointY(i: number): number {
    return this.arena.py[this.idx(i)] ?? 0;
  }

  pointZ(i: number): number {
    return this.arena.pz[this.idx(i)] ?? 0;
  }

  normalX(i: number): number {
    return this.arena.nx[this.idx(i)] ?? 0;
  }

  normalY(i: number): number {
    return this.arena.ny[this.idx(i)] ?? 1;
  }

  normalZ(i: number): number {
    return this.arena.nz[this.idx(i)] ?? 0;
  }
}

function appendArenaContact(arena: ContactArena, tx: SpatialTransform, ctx: VolumeTestContext, target: number, slot: number): void {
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
    throw new RangeError("queryContacts with requiredTags requires a RefTagSet");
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

function resolveSocketPos(st: SpatialState, entity: EntityId, socket: SocketId, out: Float64Array): void {
  const slot = requireTransformSlot(st.source, entity);
  const off = st.sockets.get(entity)?.get(socket);
  if (off === undefined) throw new RangeError(`Unknown SocketId "${socket}" on entity ${String(entity)}`);
  const tx = st.source.transform;
  const yaw = tx.yaw[slot] ?? 0;
  const c = detCos(yaw);
  const sn = detSin(yaw);
  out[0] = (tx.x[slot] ?? 0) + off.x * c + off.z * sn;
  out[1] = (tx.y[slot] ?? 0) + off.y;
  out[2] = (tx.z[slot] ?? 0) - off.x * sn + off.z * c;
}

function resolveAnchorPos(st: SpatialState, anchor: VolumeAnchor, out: Float64Array): void {
  switch (anchor.kind) {
    case "world":
      out[0] = anchor.x;
      out[1] = anchor.y;
      out[2] = anchor.z;
      return;
    case "entity": {
      const slot = requireTransformSlot(st.source, anchor.entity);
      const tx = st.source.transform;
      out[0] = (tx.x[slot] ?? 0) + anchor.offsetX;
      out[1] = (tx.y[slot] ?? 0) + anchor.offsetY;
      out[2] = (tx.z[slot] ?? 0) + anchor.offsetZ;
      return;
    }
    case "socket":
      resolveSocketPos(st, anchor.entity, anchor.socket, out);
      return;
  }
}

function hashSockets(h: number, sockets: ReadonlyMap<string, Vec3> | undefined, scratch: DataView): number {
  if (sockets === undefined) return fnvMixU32(h, 0);
  const acc = { sum: 0 };
  for (const [name, off] of sockets) {
    const xy = fnvMixF64(fnvMixF64(fnvMixString(FNV_OFFSET_BASIS, name), off.x, scratch), off.y, scratch);
    acc.sum = mixUnordered(acc.sum, fnvMixF64(xy, off.z, scratch));
  }
  return fnvMixU32(fnvMixU32(h, sockets.size), acc.sum);
}

function hashSpatialEntries(st: SpatialState, h: number, scratch: DataView): number {
  const { count, entities } = st.source;
  for (let slot = 0, acc = fnvMixU32(h, count); ; slot += 1) {
    if (slot === count) return acc;
    const id = entities[slot] ?? 0;
    acc = hashSockets(fnvMixU32(acc, st.phases.get(id) ?? PHASE_ALL), st.sockets.get(id), scratch);
  }
}

export function makeSpatialIndex(source: SpatialSource): SpatialIndex {
  const anchorBuf = new Float64Array(3);
  const st: SpatialState = {
    source,
    phases: new Map<number, PhaseMask>(),
    sockets: new Map<number, Map<string, Vec3>>(),
    arena: makeContactArena(128),
    ctx: makeVolumeContext(),
    epoch: 0,
  };

  return {
    setSocket(entity, socket, offset): void {
      requireSlot(source, entity);
      if (!Number.isFinite(offset.x) || !Number.isFinite(offset.y) || !Number.isFinite(offset.z)) {
        throw new RangeError("Socket offset must be finite");
      }
      const map = st.sockets.get(entity) ?? new Map<string, Vec3>();
      st.sockets.set(entity, map);
      map.set(socket, { x: offset.x, y: offset.y, z: offset.z });
    },
    worldPosition(entity, out): void {
      if (out.length < 3) throw new RangeError("worldPosition output must have length >= 3");
      const slot = requireTransformSlot(source, entity);
      const tx = source.transform;
      out[0] = tx.x[slot] ?? 0;
      out[1] = tx.y[slot] ?? 0;
      out[2] = tx.z[slot] ?? 0;
    },
    socketPosition(entity, socket, out): void {
      if (out.length < 3) throw new RangeError("socketPosition output must have length >= 3");
      resolveSocketPos(st, entity, socket, out);
    },
    setPhase(entity, mask): void {
      requireSlot(source, entity);
      st.phases.set(entity, mask >>> 0);
    },
    phaseOf(entity): PhaseMask {
      requireSlot(source, entity);
      return st.phases.get(entity) ?? PHASE_ALL;
    },
    remove(entity): void {
      st.phases.delete(entity);
      st.sockets.delete(entity);
      st.epoch = (st.epoch + 1) >>> 0;
    },
    resetContacts(): void {
      st.arena.top = 0;
      st.epoch = (st.epoch + 1) >>> 0;
    },
    queryContacts(volume, phaseMask, filter, tags): ContactView {
      requireTagsFor(filter, tags);
      if (!isValidVolume(volume)) return new GuardedContactView(st, st.arena, 0, 0);
      resolveAnchorPos(st, volume.anchor, anchorBuf);
      st.ctx.ox = anchorBuf[0] ?? 0;
      st.ctx.oy = anchorBuf[1] ?? 0;
      st.ctx.oz = anchorBuf[2] ?? 0;
      fillVolumeContext(st.ctx, volume.shape, volume.yaw);
      return scanContacts(st, volume.shape, phaseMask, filter, tags);
    },
    queryEntityContacts(originEntity, shape, phaseMask, filter, tags): ContactView {
      requireTagsFor(filter, tags);
      const slot = requireTransformSlot(source, originEntity);
      if (!isValidVolumeShape(shape)) return new GuardedContactView(st, st.arena, 0, 0);
      const tx = source.transform;
      st.ctx.ox = tx.x[slot] ?? 0;
      st.ctx.oy = tx.y[slot] ?? 0;
      st.ctx.oz = tx.z[slot] ?? 0;
      fillVolumeContext(st.ctx, shape, tx.yaw[slot] ?? 0);
      return scanContacts(st, shape, phaseMask, filter, tags);
    },
    hashState: (h, scratch) => hashSpatialEntries(st, h, scratch),
  };
}
