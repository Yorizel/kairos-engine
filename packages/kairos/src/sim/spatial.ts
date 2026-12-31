// kairos/sim/spatial — Flat f64 SpatialIndex reading directly from ECS Transform (zero hierarchy bloat, zero per-entity alloc, 4-slot nested query ring + stale-view guard).

import { entityId, type EntityId, type SocketId } from "../protocol/ids.ts";
import { detCos, detHypot3, detSin } from "../protocol/math.ts";
import { PHASE_ALL, phaseMaskIntersects, type PhaseMask } from "../protocol/phase.ts";
import { fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";
import {
  isValidVolume,
  isValidVolumeShape,
  prepareVolumeContext,
  shapeContainsPoint,
  type SpatialVolume,
  type Vec3,
  type VolumeAnchor,
  type VolumeShape,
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

export interface TransformAccess {
  readonly entityCount: number;
  entityAtSlot(slot: number): EntityId;
  slotOfEntity(entity: EntityId): number | undefined;
  readX(slot: number): number;
  readY(slot: number): number;
  readZ(slot: number): number;
  readYaw(slot: number): number;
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
  epoch: number;
  ox: number;
  oy: number;
  oz: number;
  targets: Uint32Array<ArrayBuffer>;
  px: Float64Array<ArrayBuffer>;
  py: Float64Array<ArrayBuffer>;
  pz: Float64Array<ArrayBuffer>;
  nx: Float64Array<ArrayBuffer>;
  ny: Float64Array<ArrayBuffer>;
  nz: Float64Array<ArrayBuffer>;
}

const compareStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function makeContactArena(): ContactArena {
  const cap = 128;
  return {
    cap,
    top: 0,
    epoch: 0,
    ox: 0,
    oy: 0,
    oz: 0,
    targets: new Uint32Array(cap),
    px: new Float64Array(cap),
    py: new Float64Array(cap),
    pz: new Float64Array(cap),
    nx: new Float64Array(cap),
    ny: new Float64Array(cap),
    nz: new Float64Array(cap),
  };
}

function makeGuardedContactView(arena: ContactArena, start: number, count: number, expectedEpoch: number): ContactView {
  const check = (i: number): number => {
    if (arena.epoch !== expectedEpoch) throw new RangeError("Stale ContactView accessed after world.step()");
    if (!Number.isInteger(i) || i < 0 || i >= count) {
      throw new RangeError(`ContactView index out of bounds: ${String(i)} (count ${String(count)})`);
    }
    return start + i;
  };
  return {
    get count(): number {
      if (arena.epoch !== expectedEpoch) throw new RangeError("Stale ContactView accessed after world.step()");
      return count;
    },
    targetAt: (i) => entityId(arena.targets[check(i)] ?? 0),
    pointX: (i) => arena.px[check(i)] ?? 0,
    pointY: (i) => arena.py[check(i)] ?? 0,
    pointZ: (i) => arena.pz[check(i)] ?? 0,
    normalX: (i) => arena.nx[check(i)] ?? 0,
    normalY: (i) => arena.ny[check(i)] ?? 1,
    normalZ: (i) => arena.nz[check(i)] ?? 0,
  };
}

function pushContact(c: ContactArena, target: EntityId, px: number, py: number, pz: number): void {
  if (c.top >= c.cap) {
    c.cap *= 2;
    c.targets = growU32(c.targets, c.cap);
    c.px = growF64(c.px, c.cap);
    c.py = growF64(c.py, c.cap);
    c.pz = growF64(c.pz, c.cap);
    c.nx = growF64(c.nx, c.cap);
    c.ny = growF64(c.ny, c.cap);
    c.nz = growF64(c.nz, c.cap);
  }
  const dx = px - c.ox;
  const dy = py - c.oy;
  const dz = pz - c.oz;
  const dist = detHypot3(dx, dy, dz);
  const k = c.top;
  c.targets[k] = target;
  c.px[k] = Object.is(px, -0) ? 0 : px;
  c.py[k] = Object.is(py, -0) ? 0 : py;
  c.pz[k] = Object.is(pz, -0) ? 0 : pz;
  if (Number.isFinite(dist) && dist > 1e-9) {
    const inv = 1 / dist;
    c.nx[k] = Object.is(dx * inv, -0) ? 0 : dx * inv;
    c.ny[k] = Object.is(dy * inv, -0) ? 0 : dy * inv;
    c.nz[k] = Object.is(dz * inv, -0) ? 0 : dz * inv;
  } else {
    c.nx[k] = 0;
    c.ny[k] = 1;
    c.nz[k] = 0;
  }
  c.top += 1;
}

function matchesFilter(target: EntityId, filter: ContactFilter | undefined, tags: RefTagSet | undefined): boolean {
  if (filter?.requiredTags !== undefined && tags !== undefined && !tags.matches(target, filter.requiredTags)) return false;
  return filter?.include === undefined || filter.include(target);
}

interface SpatialState {
  readonly tx: TransformAccess;
  readonly phases: Map<number, PhaseMask>;
  readonly sockets: Map<number, Map<string, Vec3>>;
  readonly arena: ContactArena;
}

function requireSlot(tx: TransformAccess, entity: EntityId): number {
  const slot = tx.slotOfEntity(entity);
  if (slot === undefined) throw new RangeError(`Unknown spatial entity: ${String(entity)}`);
  return slot;
}

function resolveSocketPos(st: SpatialState, entity: EntityId, socket: SocketId, out: Float64Array): void {
  const slot = requireSlot(st.tx, entity);
  const off = st.sockets.get(entity)?.get(socket);
  if (off === undefined) throw new RangeError(`Unknown SocketId "${socket}" on entity ${String(entity)}`);
  const yaw = st.tx.readYaw(slot);
  const c = detCos(yaw);
  const sn = detSin(yaw);
  out[0] = st.tx.readX(slot) + off.x * c + off.z * sn;
  out[1] = st.tx.readY(slot) + off.y;
  out[2] = st.tx.readZ(slot) - off.x * sn + off.z * c;
}

function resolveAnchorPos(st: SpatialState, anchor: VolumeAnchor, out: Float64Array): void {
  switch (anchor.kind) {
    case "world":
      out[0] = anchor.x;
      out[1] = anchor.y;
      out[2] = anchor.z;
      return;
    case "entity": {
      const slot = requireSlot(st.tx, anchor.entity);
      out[0] = st.tx.readX(slot) + anchor.offsetX;
      out[1] = st.tx.readY(slot) + anchor.offsetY;
      out[2] = st.tx.readZ(slot) + anchor.offsetZ;
      return;
    }
    case "socket":
      resolveSocketPos(st, anchor.entity, anchor.socket, out);
      return;
  }
}

interface ScanSpec {
  readonly shape: VolumeShape;
  readonly ox: number;
  readonly oy: number;
  readonly oz: number;
  readonly yaw: number;
  readonly mask: PhaseMask;
  readonly filter?: ContactFilter;
  readonly tags?: RefTagSet;
}

function scanShapeContacts(st: SpatialState, q: ScanSpec): ContactView {
  if (q.filter?.requiredTags !== undefined && q.tags === undefined) {
    throw new RangeError("queryContacts with requiredTags requires a RefTagSet");
  }
  const start = st.arena.top;
  const epoch = st.arena.epoch;
  if (!isValidVolumeShape(q.shape) || !Number.isFinite(q.yaw)) return makeGuardedContactView(st.arena, start, 0, epoch);
  st.arena.ox = q.ox;
  st.arena.oy = q.oy;
  st.arena.oz = q.oz;
  const ctx = prepareVolumeContext(q.shape, { x: q.ox, y: q.oy, z: q.oz }, q.yaw);
  for (let slot = 0; slot < st.tx.entityCount; slot += 1) {
    const target = st.tx.entityAtSlot(slot);
    if (target === q.filter?.excludeSource) continue;
    if (!phaseMaskIntersects(st.phases.get(target) ?? PHASE_ALL, q.mask)) continue;
    const px = st.tx.readX(slot);
    const py = st.tx.readY(slot);
    const pz = st.tx.readZ(slot);
    if (shapeContainsPoint(q.shape, ctx, px, py, pz) && matchesFilter(target, q.filter, q.tags)) {
      pushContact(st.arena, target, px, py, pz);
    }
  }
  return makeGuardedContactView(st.arena, start, st.arena.top - start, epoch);
}

function hashSpatialEntries(st: SpatialState, h: number, scratch: DataView): number {
  let acc = fnvMixU32(h, st.tx.entityCount);
  for (let slot = 0; slot < st.tx.entityCount; slot += 1) {
    const id = st.tx.entityAtSlot(slot);
    acc = fnvMixU32(acc, st.phases.get(id) ?? PHASE_ALL);
    const sMap = st.sockets.get(id);
    if (sMap === undefined || sMap.size === 0) {
      acc = fnvMixU32(acc, 0);
      continue;
    }
    const names = Array.from(sMap.keys()).toSorted(compareStr);
    acc = fnvMixU32(acc, names.length);
    for (const name of names) {
      const off = sMap.get(name);
      if (off === undefined) continue;
      acc = fnvMixF64(fnvMixF64(fnvMixF64(fnvMixString(acc, name), off.x, scratch), off.y, scratch), off.z, scratch);
    }
  }
  return acc;
}

export function makeSpatialIndex(tx: TransformAccess): SpatialIndex {
  const anchorBuf = new Float64Array(3);
  const st: SpatialState = {
    tx,
    phases: new Map<number, PhaseMask>(),
    sockets: new Map<number, Map<string, Vec3>>(),
    arena: makeContactArena(),
  };

  return {
    setSocket(entity, socket, offset): void {
      requireSlot(tx, entity);
      if (!Number.isFinite(offset.x) || !Number.isFinite(offset.y) || !Number.isFinite(offset.z)) {
        throw new RangeError("Socket offset must be finite");
      }
      let map = st.sockets.get(entity);
      if (map === undefined) {
        map = new Map<string, Vec3>();
        st.sockets.set(entity, map);
      }
      // Copy defensively so caller mutation cannot corrupt simulation state
      map.set(socket, { x: offset.x, y: offset.y, z: offset.z });
    },
    worldPosition(entity, out): void {
      if (out.length < 3) throw new RangeError("worldPosition output must have length >= 3");
      const slot = requireSlot(tx, entity);
      out[0] = tx.readX(slot);
      out[1] = tx.readY(slot);
      out[2] = tx.readZ(slot);
    },
    socketPosition(entity, socket, out): void {
      if (out.length < 3) throw new RangeError("socketPosition output must have length >= 3");
      resolveSocketPos(st, entity, socket, out);
    },
    setPhase(entity, mask): void {
      requireSlot(tx, entity);
      st.phases.set(entity, mask >>> 0);
    },
    phaseOf(entity): PhaseMask {
      requireSlot(tx, entity);
      return st.phases.get(entity) ?? PHASE_ALL;
    },
    remove(entity): void {
      st.phases.delete(entity);
      st.sockets.delete(entity);
    },
    resetContacts(): void {
      st.arena.top = 0;
      st.arena.epoch = (st.arena.epoch + 1) >>> 0;
    },
    queryContacts(volume, phaseMask, filter, tags): ContactView {
      if (!isValidVolume(volume)) {
        if (filter?.requiredTags !== undefined && tags === undefined) {
          throw new RangeError("queryContacts with requiredTags requires a RefTagSet");
        }
        return makeGuardedContactView(st.arena, st.arena.top, 0, st.arena.epoch);
      }
      resolveAnchorPos(st, volume.anchor, anchorBuf);
      return scanShapeContacts(st, {
        shape: volume.shape,
        ox: anchorBuf[0] ?? 0,
        oy: anchorBuf[1] ?? 0,
        oz: anchorBuf[2] ?? 0,
        yaw: volume.yaw,
        mask: phaseMask,
        ...(filter === undefined ? {} : { filter }),
        ...(tags === undefined ? {} : { tags }),
      });
    },
    queryEntityContacts(originEntity, shape, phaseMask, filter, tags): ContactView {
      const slot = requireSlot(tx, originEntity);
      return scanShapeContacts(st, {
        shape,
        ox: tx.readX(slot),
        oy: tx.readY(slot),
        oz: tx.readZ(slot),
        yaw: tx.readYaw(slot),
        mask: phaseMask,
        ...(filter === undefined ? {} : { filter }),
        ...(tags === undefined ? {} : { tags }),
      });
    },
    hashState: (h, scratch) => hashSpatialEntries(st, h, scratch),
  };
}
