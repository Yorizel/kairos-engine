// kairos/sim/spatial — Flat SoA SpatialFrame: 512 m sectors (0-alloc inline), right-handed hierarchy, PhaseMask contacts with internal scratch.

import { entityId, type EntityId, type SocketId } from "../protocol/ids.ts";
import { detCos, detHypot3, detSin } from "../protocol/math.ts";
import { PHASE_ALL_64, phaseMaskIntersects, type PhaseMask } from "../protocol/phase.ts";
import {
  isValidVolume,
  isValidVolumeShape,
  prepareVolumeTrig,
  volumeContainsPointPrecomputed,
  type SpatialVolume,
  type VolumeAnchor,
  type VolumeShape,
} from "../protocol/volume.ts";
import {
  growSpatialStorage,
  hashSpatialStorage,
  makeSpatialStorage,
  resolveSpatialWorld,
  SECTOR_SIZE,
  validateParentChain,
  type SocketEntry,
  type SpatialStorage,
} from "./_spatial_hash.ts";
import { growF64, growU32 } from "./_storage.ts";
import type { RefTagSet, TagQuery } from "./tags.ts";

export { SECTOR_SIZE };

export interface SectorCoord {
  readonly sx: number;
  readonly sz: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export function normalizeSector(sx: number, sz: number, x: number, y: number, z: number): SectorCoord {
  if (!Number.isInteger(sx) || !Number.isInteger(sz) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new RangeError("SectorCoord components must be finite (sx/sz integers)");
  }
  const shiftX = Math.floor(x / SECTOR_SIZE);
  const shiftZ = Math.floor(z / SECTOR_SIZE);
  const nx = x - shiftX * SECTOR_SIZE;
  const nz = z - shiftZ * SECTOR_SIZE;
  return { sx: sx + shiftX, sz: sz + shiftZ, x: Object.is(nx, -0) ? 0 : nx, y: Object.is(y, -0) ? 0 : y, z: Object.is(nz, -0) ? 0 : nz };
}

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

export interface SpatialFrame {
  ensure(entity: EntityId): void;
  remove(entity: EntityId): void;
  setLocal(entity: EntityId, x: number, y: number, z: number, yaw: number): void;
  setSector(entity: EntityId, coord: SectorCoord): void;
  sectorOf(entity: EntityId): SectorCoord;
  setParent(entity: EntityId, parent: EntityId | 0): void;
  parentOf(entity: EntityId): EntityId | 0;
  setSocket(entity: EntityId, socket: SocketId, x: number, y: number, z: number): void;
  worldPosition(entity: EntityId, out: Float64Array): void;
  socketPosition(entity: EntityId, socket: SocketId, out: Float64Array): void;
  setPhase(entity: EntityId, mask: PhaseMask): void;
  phaseOf(entity: EntityId): PhaseMask;
  queryContacts(volume: SpatialVolume, phaseMask: PhaseMask, filter?: ContactFilter, tags?: RefTagSet): ContactView;
  queryShapeContacts(
    shape: VolumeShape,
    originEntity: EntityId,
    yaw: number,
    phaseMask: PhaseMask,
    filter?: ContactFilter,
    tags?: RefTagSet,
  ): ContactView;
  hashState(h: number, entities: Uint32Array, entityCount: number, scratch: DataView): number;
}

interface ContactScratch {
  cap: number;
  count: number;
  targets: Uint32Array<ArrayBuffer>;
  px: Float64Array<ArrayBuffer>;
  py: Float64Array<ArrayBuffer>;
  pz: Float64Array<ArrayBuffer>;
  nx: Float64Array<ArrayBuffer>;
  ny: Float64Array<ArrayBuffer>;
  nz: Float64Array<ArrayBuffer>;
}

function makeContactScratch(cap = 32): { readonly scratch: ContactScratch; readonly view: ContactView } {
  const scratch: ContactScratch = {
    cap,
    count: 0,
    targets: new Uint32Array(cap),
    px: new Float64Array(cap),
    py: new Float64Array(cap),
    pz: new Float64Array(cap),
    nx: new Float64Array(cap),
    ny: new Float64Array(cap),
    nz: new Float64Array(cap),
  };
  const idx = (i: number): number => {
    if (!Number.isInteger(i) || i < 0 || i >= scratch.count) {
      throw new RangeError(`ContactView index out of bounds: ${String(i)} (count ${String(scratch.count)})`);
    }
    return i;
  };
  const view: ContactView = {
    get count(): number {
      return scratch.count;
    },
    targetAt: (i) => entityId(scratch.targets[idx(i)] ?? 0),
    pointX: (i) => scratch.px[idx(i)] ?? 0,
    pointY: (i) => scratch.py[idx(i)] ?? 0,
    pointZ: (i) => scratch.pz[idx(i)] ?? 0,
    normalX: (i) => scratch.nx[idx(i)] ?? 0,
    normalY: (i) => scratch.ny[idx(i)] ?? 1,
    normalZ: (i) => scratch.nz[idx(i)] ?? 0,
  };
  return { scratch, view };
}

function pushContact(c: ContactScratch, rawTarget: number, px: number, py: number, pz: number, ox: number, oy: number, oz: number): void {
  if (c.count >= c.cap) {
    c.cap *= 2;
    c.targets = growU32(c.targets, c.cap);
    c.px = growF64(c.px, c.cap);
    c.py = growF64(c.py, c.cap);
    c.pz = growF64(c.pz, c.cap);
    c.nx = growF64(c.nx, c.cap);
    c.ny = growF64(c.ny, c.cap);
    c.nz = growF64(c.nz, c.cap);
  }
  const dx = px - ox;
  const dy = py - oy;
  const dz = pz - oz;
  const dist = detHypot3(dx, dy, dz);
  const k = c.count;
  c.targets[k] = rawTarget;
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
  c.count += 1;
}

function requireSlot(s: SpatialStorage, entity: EntityId): number {
  const slot = s.slotByEntity.get(entity);
  if (slot === undefined) throw new RangeError(`Unknown spatial entity: ${String(entity)}`);
  return slot;
}

function writeNormalized(s: SpatialStorage, slot: number, baseSx: number, baseSz: number, x: number, y: number, z: number): void {
  const shiftX = Math.floor(x / SECTOR_SIZE);
  const shiftZ = Math.floor(z / SECTOR_SIZE);
  const nx = x - shiftX * SECTOR_SIZE;
  const nz = z - shiftZ * SECTOR_SIZE;
  s.sxArr[slot] = baseSx + shiftX;
  s.szArr[slot] = baseSz + shiftZ;
  s.xArr[slot] = Object.is(nx, -0) ? 0 : nx;
  s.yArr[slot] = Object.is(y, -0) ? 0 : y;
  s.zArr[slot] = Object.is(nz, -0) ? 0 : nz;
}

function resolveSocket(s: SpatialStorage, entity: EntityId, socket: SocketId, out: Float64Array): void {
  const slot = requireSlot(s, entity);
  const worldYaw = resolveSpatialWorld(s, slot, out);
  const offset = s.socketsArr[slot]?.get(socket);
  if (offset === undefined) throw new RangeError(`Unknown SocketId "${socket}" on entity ${String(entity)}`);
  const c = detCos(worldYaw);
  const sn = detSin(worldYaw);
  out[0] = (out[0] ?? 0) + offset.x * c + offset.z * sn;
  out[1] = (out[1] ?? 0) + offset.y;
  out[2] = (out[2] ?? 0) - offset.x * sn + offset.z * c;
}

function resolveAnchor(s: SpatialStorage, anchor: VolumeAnchor, out: Float64Array): void {
  switch (anchor.kind) {
    case "world":
      out[0] = anchor.x;
      out[1] = anchor.y;
      out[2] = anchor.z;
      break;
    case "entity":
      resolveSpatialWorld(s, requireSlot(s, anchor.entity), out);
      out[0] = (out[0] ?? 0) + anchor.offsetX;
      out[1] = (out[1] ?? 0) + anchor.offsetY;
      out[2] = (out[2] ?? 0) + anchor.offsetZ;
      break;
    case "socket":
      resolveSocket(s, anchor.entity, anchor.socket, out);
      break;
  }
}

function matchesContactFilter(target: EntityId, filter: ContactFilter | undefined, tags: RefTagSet | undefined): boolean {
  if (filter?.requiredTags !== undefined && tags !== undefined && !tags.matches(target, filter.requiredTags)) {
    return false;
  }
  return filter?.include === undefined || filter.include(target);
}

function tryCollectSlot(
  s: SpatialStorage,
  c: ContactScratch,
  qScratch: Float64Array,
  slot: number,
  shape: VolumeShape,
  ox: number,
  oy: number,
  oz: number,
  trig: ReturnType<typeof prepareVolumeTrig>,
  phaseMask: PhaseMask,
  filter: ContactFilter | undefined,
  tags: RefTagSet | undefined,
): void {
  const raw = s.entityIds[slot] ?? 0;
  if (raw === 0 || raw === filter?.excludeSource) return;
  if (!phaseMaskIntersects(s.phases[slot] ?? PHASE_ALL_64, phaseMask)) return;
  resolveSpatialWorld(s, slot, qScratch);
  const px = qScratch[0] ?? 0;
  const py = qScratch[1] ?? 0;
  const pz = qScratch[2] ?? 0;
  if (!volumeContainsPointPrecomputed(shape, ox, oy, oz, trig, px, py, pz)) return;
  if (!matchesContactFilter(entityId(raw), filter, tags)) return;
  pushContact(c, raw, px, py, pz, ox, oy, oz);
}

function scanContacts(
  s: SpatialStorage,
  c: ContactScratch,
  qScratch: Float64Array,
  shape: VolumeShape,
  ox: number,
  oy: number,
  oz: number,
  yaw: number,
  phaseMask: PhaseMask,
  filter: ContactFilter | undefined,
  tags: RefTagSet | undefined,
): void {
  if (filter?.requiredTags !== undefined && tags === undefined) {
    throw new RangeError("queryContacts with requiredTags requires a RefTagSet");
  }
  c.count = 0;
  if (!isValidVolumeShape(shape) || !Number.isFinite(yaw)) return;
  const trig = prepareVolumeTrig(shape, yaw);
  for (let slot = 0; slot < s.count; slot += 1) {
    tryCollectSlot(s, c, qScratch, slot, shape, ox, oy, oz, trig, phaseMask, filter, tags);
  }
}

function removeBody(s: SpatialStorage, entity: EntityId): void {
  const slot = s.slotByEntity.get(entity);
  if (slot === undefined) return;
  for (let i = 0; i < s.count; i += 1) {
    if (s.parentArr[i] === entity) s.parentArr[i] = 0;
  }
  const last = s.count - 1;
  if (slot !== last) {
    const moved = s.entityIds[last] ?? 0;
    s.entityIds[slot] = moved;
    s.sxArr[slot] = s.sxArr[last] ?? 0;
    s.szArr[slot] = s.szArr[last] ?? 0;
    s.xArr[slot] = s.xArr[last] ?? 0;
    s.yArr[slot] = s.yArr[last] ?? 0;
    s.zArr[slot] = s.zArr[last] ?? 0;
    s.yawArr[slot] = s.yawArr[last] ?? 0;
    s.parentArr[slot] = s.parentArr[last] ?? 0;
    s.phases[slot] = s.phases[last] ?? PHASE_ALL_64;
    s.socketsArr[slot] = s.socketsArr[last];
    s.slotByEntity.set(moved, slot);
  }
  s.entityIds[last] = 0;
  s.parentArr[last] = 0;
  s.phases[last] = PHASE_ALL_64;
  s.socketsArr[last] = undefined;
  s.slotByEntity.delete(entity);
  s.count -= 1;
}

function trimPhaseMask(mask: PhaseMask): PhaseMask {
  const raw = mask.overflow;
  let len = raw?.length ?? 0;
  while (len > 0 && ((raw?.[len - 1] ?? 0) >>> 0) === 0) len -= 1;
  if (len === 0) return { lo: mask.lo >>> 0, hi: mask.hi >>> 0 };
  const overflow = new Array<number>(len).fill(0);
  for (let i = 0; i < len; i += 1) overflow[i] = (raw?.[i] ?? 0) >>> 0;
  return { lo: mask.lo >>> 0, hi: mask.hi >>> 0, overflow };
}

function ensureBody(s: SpatialStorage, entity: EntityId): void {
  if (s.slotByEntity.has(entity)) return;
  if (s.count >= s.capacity) growSpatialStorage(s);
  const slot = s.count;
  s.entityIds[slot] = entity;
  s.sxArr[slot] = 0;
  s.szArr[slot] = 0;
  s.xArr[slot] = 0;
  s.yArr[slot] = 0;
  s.zArr[slot] = 0;
  s.yawArr[slot] = 0;
  s.parentArr[slot] = 0;
  s.phases[slot] = PHASE_ALL_64;
  s.socketsArr[slot] = undefined;
  s.slotByEntity.set(entity, slot);
  s.count += 1;
}

export function makeSpatialFrame(initialCapacity = 64): SpatialFrame {
  const s = makeSpatialStorage(initialCapacity);
  const anchorScratch = new Float64Array(3);
  const queryScratch = new Float64Array(3);
  const { scratch: cScratch, view: cView } = makeContactScratch(32);

  return {
    ensure(entity): void {
      ensureBody(s, entity);
    },
    remove(entity): void {
      removeBody(s, entity);
    },
    setLocal(entity, x, y, z, yaw): void {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(yaw)) {
        throw new RangeError("Local transform must be finite");
      }
      const slot = requireSlot(s, entity);
      writeNormalized(s, slot, 0, 0, x, y, z);
      s.yawArr[slot] = Object.is(yaw, -0) ? 0 : yaw;
    },
    setSector(entity, coord): void {
      if (!Number.isInteger(coord.sx) || !Number.isInteger(coord.sz) || !Number.isFinite(coord.x) || !Number.isFinite(coord.y) || !Number.isFinite(coord.z)) {
        throw new RangeError("SectorCoord components must be finite");
      }
      writeNormalized(s, requireSlot(s, entity), coord.sx, coord.sz, coord.x, coord.y, coord.z);
    },
    sectorOf(entity): SectorCoord {
      const slot = requireSlot(s, entity);
      return { sx: s.sxArr[slot] ?? 0, sz: s.szArr[slot] ?? 0, x: s.xArr[slot] ?? 0, y: s.yArr[slot] ?? 0, z: s.zArr[slot] ?? 0 };
    },
    setParent(entity, parent): void {
      const slot = requireSlot(s, entity);
      if (parent !== 0) validateParentChain(s, entity, parent);
      s.parentArr[slot] = parent;
    },
    parentOf(entity): EntityId | 0 {
      const parent = s.parentArr[requireSlot(s, entity)] ?? 0;
      return parent === 0 ? 0 : entityId(parent);
    },
    setSocket(entity, socket, x, y, z): void {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new RangeError("Socket offset must be finite");
      }
      const slot = requireSlot(s, entity);
      let map = s.socketsArr[slot];
      if (map === undefined) {
        map = new Map<string, SocketEntry>();
        s.socketsArr[slot] = map;
      }
      map.set(socket, { x, y, z });
    },
    worldPosition(entity, out): void {
      if (out.length < 3) throw new RangeError("worldPosition output must have length >= 3");
      resolveSpatialWorld(s, requireSlot(s, entity), out);
    },
    socketPosition(entity, socket, out): void {
      if (out.length < 3) throw new RangeError("socketPosition output must have length >= 3");
      resolveSocket(s, entity, socket, out);
    },
    setPhase: (entity, mask) => {
      s.phases[requireSlot(s, entity)] = trimPhaseMask(mask);
    },
    phaseOf(entity): PhaseMask {
      const mask = s.phases[requireSlot(s, entity)] ?? PHASE_ALL_64;
      return mask.overflow === undefined ? { lo: mask.lo, hi: mask.hi } : { lo: mask.lo, hi: mask.hi, overflow: mask.overflow.slice() };
    },
    queryContacts(volume, phaseMask, filter, tags): ContactView {
      if (!isValidVolume(volume)) {
        if (filter?.requiredTags !== undefined && tags === undefined) {
          throw new RangeError("queryContacts with requiredTags requires a RefTagSet");
        }
        cScratch.count = 0;
        return cView;
      }
      resolveAnchor(s, volume.anchor, anchorScratch);
      const yaw = "yaw" in volume ? volume.yaw : 0;
      scanContacts(s, cScratch, queryScratch, volume, anchorScratch[0] ?? 0, anchorScratch[1] ?? 0, anchorScratch[2] ?? 0, yaw, phaseMask, filter, tags);
      return cView;
    },
    queryShapeContacts(shape, originEntity, yaw, phaseMask, filter, tags): ContactView {
      resolveSpatialWorld(s, requireSlot(s, originEntity), anchorScratch);
      scanContacts(s, cScratch, queryScratch, shape, anchorScratch[0] ?? 0, anchorScratch[1] ?? 0, anchorScratch[2] ?? 0, yaw, phaseMask, filter, tags);
      return cView;
    },
    hashState: (h, entities, entityCount, scratch) => hashSpatialStorage(s, h, entities, entityCount, scratch),
  };
}
