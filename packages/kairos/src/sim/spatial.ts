// kairos/sim/spatial — Flat SoA SpatialFrame: 512 m sectors (0-alloc inline), right-handed hierarchy, PhaseMask contact queries with internal scratch.

import { entityId, type EntityId, type SocketId } from "../protocol/ids.ts";
import { PHASE_ALL_64, phaseMaskIntersects, type PhaseMask } from "../protocol/phase.ts";
import { fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";
import {
  isValidVolume,
  isValidVolumeShape,
  volumeContainsPointPrecomputed,
  type SpatialVolume,
  type VolumeAnchor,
  type VolumeShape,
} from "../protocol/volume.ts";
import { growF64, growI32, growU32 } from "./_storage.ts";
import type { RefTagSet, TagQuery } from "./tags.ts";

export const SECTOR_SIZE = 512;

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
  return {
    sx: sx + shiftX,
    sz: sz + shiftZ,
    x: Object.is(nx, -0) ? 0 : nx,
    y: Object.is(y, -0) ? 0 : y,
    z: Object.is(nz, -0) ? 0 : nz,
  };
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
  queryContacts(
    volume: SpatialVolume,
    phaseMask: PhaseMask,
    filter?: ContactFilter,
    tags?: RefTagSet,
  ): ContactView;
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

interface SocketEntry {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export function makeSpatialFrame(initialCapacity = 64): SpatialFrame {
  let capacity = Math.max(16, initialCapacity);
  let count = 0;

  let entityIds: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);
  let sxArr: Int32Array<ArrayBuffer> = new Int32Array(capacity);
  let szArr: Int32Array<ArrayBuffer> = new Int32Array(capacity);
  let xArr: Float64Array<ArrayBuffer> = new Float64Array(capacity);
  let yArr: Float64Array<ArrayBuffer> = new Float64Array(capacity);
  let zArr: Float64Array<ArrayBuffer> = new Float64Array(capacity);
  let yawArr: Float64Array<ArrayBuffer> = new Float64Array(capacity);
  let parentArr: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);
  const phases: PhaseMask[] = new Array<PhaseMask>(capacity).fill(PHASE_ALL_64);
  const socketsArr: Array<Map<string, SocketEntry> | undefined> = new Array<Map<string, SocketEntry> | undefined>(
    capacity,
  ).fill(undefined);

  const slotByEntity = new Map<number, number>();
  const chainSlots = new Int32Array(34);
  const anchorScratch = new Float64Array(3);
  const queryScratch = new Float64Array(3);

  // Auto-expanding internal contact scratch — zero allocations in steady state!
  let contactCap = 32;
  let contactCount = 0;
  let cTargets: Uint32Array<ArrayBuffer> = new Uint32Array(contactCap);
  let cPx: Float64Array<ArrayBuffer> = new Float64Array(contactCap);
  let cPy: Float64Array<ArrayBuffer> = new Float64Array(contactCap);
  let cPz: Float64Array<ArrayBuffer> = new Float64Array(contactCap);
  let cNx: Float64Array<ArrayBuffer> = new Float64Array(contactCap);
  let cNy: Float64Array<ArrayBuffer> = new Float64Array(contactCap);
  let cNz: Float64Array<ArrayBuffer> = new Float64Array(contactCap);

  function growBodies(): void {
    const prev = capacity;
    const next = capacity * 2;
    entityIds = growU32(entityIds, next);
    sxArr = growI32(sxArr, next);
    szArr = growI32(szArr, next);
    xArr = growF64(xArr, next);
    yArr = growF64(yArr, next);
    zArr = growF64(zArr, next);
    yawArr = growF64(yawArr, next);
    parentArr = growU32(parentArr, next);
    for (let i = prev; i < next; i += 1) {
      phases.push(PHASE_ALL_64);
      socketsArr.push(undefined);
    }
    capacity = next;
  }

  function growContacts(): void {
    const next = contactCap * 2;
    cTargets = growU32(cTargets, next);
    cPx = growF64(cPx, next);
    cPy = growF64(cPy, next);
    cPz = growF64(cPz, next);
    cNx = growF64(cNx, next);
    cNy = growF64(cNy, next);
    cNz = growF64(cNz, next);
    contactCap = next;
  }

  function checkContactIdx(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= contactCount) {
      throw new RangeError(`ContactView index out of bounds: ${String(index)} (count ${String(contactCount)})`);
    }
    return index;
  }

  const contactView: ContactView = {
    get count(): number {
      return contactCount;
    },
    targetAt(index: number): EntityId {
      return entityId(cTargets[checkContactIdx(index)] ?? 0);
    },
    pointX(index: number): number {
      return cPx[checkContactIdx(index)] ?? 0;
    },
    pointY(index: number): number {
      return cPy[checkContactIdx(index)] ?? 0;
    },
    pointZ(index: number): number {
      return cPz[checkContactIdx(index)] ?? 0;
    },
    normalX(index: number): number {
      return cNx[checkContactIdx(index)] ?? 0;
    },
    normalY(index: number): number {
      return cNy[checkContactIdx(index)] ?? 1;
    },
    normalZ(index: number): number {
      return cNz[checkContactIdx(index)] ?? 0;
    },
  };

  function slotOf(entity: EntityId): number {
    const slot = slotByEntity.get(entity);
    if (slot === undefined) {
      throw new RangeError(`Unknown spatial entity: ${String(entity)}`);
    }
    return slot;
  }

  // Zero-alloc inline sector normalization directly into SoA arrays
  function writeNormalized(slot: number, baseSx: number, baseSz: number, x: number, y: number, z: number): void {
    const shiftX = Math.floor(x / SECTOR_SIZE);
    const shiftZ = Math.floor(z / SECTOR_SIZE);
    const nx = x - shiftX * SECTOR_SIZE;
    const nz = z - shiftZ * SECTOR_SIZE;
    sxArr[slot] = baseSx + shiftX;
    szArr[slot] = baseSz + shiftZ;
    xArr[slot] = Object.is(nx, -0) ? 0 : nx;
    yArr[slot] = Object.is(y, -0) ? 0 : y;
    zArr[slot] = Object.is(nz, -0) ? 0 : nz;
  }

  function resolveWorldWithYaw(slot: number, out: Float64Array): number {
    let depth = 0;
    let cur = slot;
    while (true) {
      if (depth > 32) {
        throw new RangeError(`FrameHierarchy depth overflow at entity ${String(entityIds[slot] ?? 0)}`);
      }
      chainSlots[depth] = cur;
      depth += 1;
      const parentId = parentArr[cur] ?? 0;
      if (parentId === 0) break;
      const parentSlot = slotByEntity.get(parentId);
      if (parentSlot === undefined) {
        throw new RangeError(`Unknown spatial parent entity: ${String(parentId)}`);
      }
      cur = parentSlot;
    }

    let wx = 0;
    let wy = 0;
    let wz = 0;
    let wyaw = 0;
    for (let i = depth - 1; i >= 0; i -= 1) {
      const s = chainSlots[i] ?? 0;
      const lx = (sxArr[s] ?? 0) * SECTOR_SIZE + (xArr[s] ?? 0);
      const ly = yArr[s] ?? 0;
      const lz = (szArr[s] ?? 0) * SECTOR_SIZE + (zArr[s] ?? 0);
      if (i === depth - 1) {
        wx = lx;
        wy = ly;
        wz = lz;
        wyaw = yawArr[s] ?? 0;
      } else {
        const c = Math.cos(wyaw);
        const sn = Math.sin(wyaw);
        wx += lx * c + lz * sn;
        wy += ly;
        wz += -lx * sn + lz * c;
        wyaw += yawArr[s] ?? 0;
      }
    }
    out[0] = wx;
    out[1] = wy;
    out[2] = wz;
    return wyaw;
  }

  function resolveSocket(entity: EntityId, socket: SocketId, out: Float64Array): void {
    const slot = slotOf(entity);
    const worldYaw = resolveWorldWithYaw(slot, out);
    const offset = socketsArr[slot]?.get(socket);
    if (offset === undefined) {
      throw new RangeError(`Unknown SocketId "${socket}" on entity ${String(entity)}`);
    }
    const c = Math.cos(worldYaw);
    const sn = Math.sin(worldYaw);
    out[0] = (out[0] ?? 0) + offset.x * c + offset.z * sn;
    out[1] = (out[1] ?? 0) + offset.y;
    out[2] = (out[2] ?? 0) - offset.x * sn + offset.z * c;
  }

  function resolveAnchor(anchor: VolumeAnchor, out: Float64Array): void {
    switch (anchor.kind) {
      case "world":
        out[0] = anchor.x;
        out[1] = anchor.y;
        out[2] = anchor.z;
        return;
      case "entity":
        resolveWorldWithYaw(slotOf(anchor.entity), out);
        out[0] = (out[0] ?? 0) + anchor.offsetX;
        out[1] = (out[1] ?? 0) + anchor.offsetY;
        out[2] = (out[2] ?? 0) + anchor.offsetZ;
        return;
      case "socket":
        resolveSocket(anchor.entity, anchor.socket, out);
        return;
    }
  }

  function runContactScan(
    shape: VolumeShape,
    ox: number,
    oy: number,
    oz: number,
    yaw: number,
    phaseMask: PhaseMask,
    filter?: ContactFilter,
    tags?: RefTagSet,
  ): ContactView {
    const requiredTags = filter?.requiredTags;
    if (requiredTags !== undefined && tags === undefined) {
      throw new RangeError("queryContacts with requiredTags requires a RefTagSet");
    }
    contactCount = 0;
    if (!isValidVolumeShape(shape) || !Number.isFinite(yaw)) {
      return contactView;
    }

    // Hoisted trig — computed ONCE outside the entity loop across ALL 7 shapes!
    const cosYaw = Math.cos(yaw);
    const sinYaw = Math.sin(yaw);
    const cosHalfAngle = shape.shape === "cone" ? Math.cos(shape.halfAngleRad) : 0;
    const sinPitch = shape.shape === "capsule" ? Math.sin(shape.pitch) : 0;
    const cosPitch = shape.shape === "capsule" ? Math.cos(shape.pitch) : 1;
    const excludeSource = filter?.excludeSource;
    const include = filter?.include;

    for (let slot = 0; slot < count; slot += 1) {
      const rawTarget = entityIds[slot] ?? 0;
      if (rawTarget === 0) continue;
      if (excludeSource !== undefined && rawTarget === excludeSource) continue;
      const bodyPhase = phases[slot] ?? PHASE_ALL_64;
      if (!phaseMaskIntersects(bodyPhase, phaseMask)) continue;

      resolveWorldWithYaw(slot, queryScratch);
      const px = queryScratch[0] ?? 0;
      const py = queryScratch[1] ?? 0;
      const pz = queryScratch[2] ?? 0;
      if (
        !volumeContainsPointPrecomputed(
          shape,
          ox,
          oy,
          oz,
          cosYaw,
          sinYaw,
          cosHalfAngle,
          sinPitch,
          cosPitch,
          px,
          py,
          pz,
        )
      ) {
        continue;
      }

      const target = entityId(rawTarget);
      if (requiredTags !== undefined && tags !== undefined && !tags.matches(target, requiredTags)) continue;
      if (include !== undefined && !include(target)) continue;

      if (contactCount >= contactCap) {
        growContacts();
      }
      const dx = px - ox;
      const dy = py - oy;
      const dz = pz - oz;
      const dist = Math.hypot(dx, dy, dz);
      cTargets[contactCount] = rawTarget;
      cPx[contactCount] = Object.is(px, -0) ? 0 : px;
      cPy[contactCount] = Object.is(py, -0) ? 0 : py;
      cPz[contactCount] = Object.is(pz, -0) ? 0 : pz;
      if (Number.isFinite(dist) && dist > 1e-9) {
        const inv = 1 / dist;
        const nx = dx * inv;
        const ny = dy * inv;
        const nz = dz * inv;
        cNx[contactCount] = Object.is(nx, -0) ? 0 : nx;
        cNy[contactCount] = Object.is(ny, -0) ? 0 : ny;
        cNz[contactCount] = Object.is(nz, -0) ? 0 : nz;
      } else {
        cNx[contactCount] = 0;
        cNy[contactCount] = 1;
        cNz[contactCount] = 0;
      }
      contactCount += 1;
    }
    return contactView;
  }

  return {
    ensure(entity: EntityId): void {
      if (slotByEntity.has(entity)) return;
      if (count >= capacity) growBodies();
      const slot = count;
      entityIds[slot] = entity;
      sxArr[slot] = 0;
      szArr[slot] = 0;
      xArr[slot] = 0;
      yArr[slot] = 0;
      zArr[slot] = 0;
      yawArr[slot] = 0;
      parentArr[slot] = 0;
      phases[slot] = PHASE_ALL_64;
      socketsArr[slot] = undefined;
      slotByEntity.set(entity, slot);
      count += 1;
    },
    remove(entity: EntityId): void {
      const slot = slotByEntity.get(entity);
      if (slot === undefined) return;
      for (let i = 0; i < count; i += 1) {
        if (parentArr[i] === entity) parentArr[i] = 0;
      }
      const last = count - 1;
      if (slot !== last) {
        const movedId = entityIds[last] ?? 0;
        entityIds[slot] = movedId;
        sxArr[slot] = sxArr[last] ?? 0;
        szArr[slot] = szArr[last] ?? 0;
        xArr[slot] = xArr[last] ?? 0;
        yArr[slot] = yArr[last] ?? 0;
        zArr[slot] = zArr[last] ?? 0;
        yawArr[slot] = yawArr[last] ?? 0;
        parentArr[slot] = parentArr[last] ?? 0;
        phases[slot] = phases[last] ?? PHASE_ALL_64;
        socketsArr[slot] = socketsArr[last];
        slotByEntity.set(movedId, slot);
      }
      entityIds[last] = 0;
      parentArr[last] = 0;
      phases[last] = PHASE_ALL_64;
      socketsArr[last] = undefined;
      slotByEntity.delete(entity);
      count -= 1;
    },
    setLocal(entity: EntityId, x: number, y: number, z: number, yaw: number): void {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(yaw)) {
        throw new RangeError("Local transform must be finite");
      }
      const slot = slotOf(entity);
      writeNormalized(slot, 0, 0, x, y, z);
      yawArr[slot] = Object.is(yaw, -0) ? 0 : yaw;
    },
    setSector(entity: EntityId, coord: SectorCoord): void {
      if (
        !Number.isInteger(coord.sx) ||
        !Number.isInteger(coord.sz) ||
        !Number.isFinite(coord.x) ||
        !Number.isFinite(coord.y) ||
        !Number.isFinite(coord.z)
      ) {
        throw new RangeError("SectorCoord components must be finite");
      }
      writeNormalized(slotOf(entity), coord.sx, coord.sz, coord.x, coord.y, coord.z);
    },
    sectorOf(entity: EntityId): SectorCoord {
      const slot = slotOf(entity);
      return {
        sx: sxArr[slot] ?? 0,
        sz: szArr[slot] ?? 0,
        x: xArr[slot] ?? 0,
        y: yArr[slot] ?? 0,
        z: zArr[slot] ?? 0,
      };
    },
    setParent(entity: EntityId, parent: EntityId | 0): void {
      const slot = slotOf(entity);
      if (parent === 0) {
        parentArr[slot] = 0;
        return;
      }
      if (parent === entity) {
        throw new RangeError("FrameHierarchy cannot parent an entity to itself");
      }
      let curSlot = slotOf(parent);
      let hops = 0;
      while (true) {
        if (entityIds[curSlot] === entity) {
          throw new RangeError(`FrameHierarchy cycle detected parenting ${String(entity)} to ${String(parent)}`);
        }
        const nextParent = parentArr[curSlot] ?? 0;
        if (nextParent === 0) break;
        hops += 1;
        if (hops >= 32) throw new RangeError("FrameHierarchy ancestor chain exceeds maximum depth");
        curSlot = slotOf(entityId(nextParent));
      }
      parentArr[slot] = parent;
    },
    parentOf(entity: EntityId): EntityId | 0 {
      const parent = parentArr[slotOf(entity)] ?? 0;
      return parent === 0 ? 0 : entityId(parent);
    },
    setSocket(entity: EntityId, socket: SocketId, x: number, y: number, z: number): void {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new RangeError("Socket offset must be finite");
      }
      const slot = slotOf(entity);
      let map = socketsArr[slot];
      if (map === undefined) {
        map = new Map<string, SocketEntry>();
        socketsArr[slot] = map;
      }
      map.set(socket, { x, y, z });
    },
    worldPosition(entity: EntityId, out: Float64Array): void {
      if (out.length < 3) throw new RangeError("worldPosition output must have length >= 3");
      resolveWorldWithYaw(slotOf(entity), out);
    },
    socketPosition(entity: EntityId, socket: SocketId, out: Float64Array): void {
      if (out.length < 3) throw new RangeError("socketPosition output must have length >= 3");
      resolveSocket(entity, socket, out);
    },
    setPhase(entity: EntityId, mask: PhaseMask): void {
      const slot = slotOf(entity);
      const rawOverflow = mask.overflow;
      let trimmedLen = rawOverflow?.length ?? 0;
      while (trimmedLen > 0 && ((rawOverflow?.[trimmedLen - 1] ?? 0) >>> 0) === 0) {
        trimmedLen -= 1;
      }
      if (trimmedLen === 0) {
        phases[slot] = { lo: mask.lo >>> 0, hi: mask.hi >>> 0 };
      } else {
        const overflow = new Array<number>(trimmedLen).fill(0);
        for (let i = 0; i < trimmedLen; i += 1) overflow[i] = (rawOverflow?.[i] ?? 0) >>> 0;
        phases[slot] = { lo: mask.lo >>> 0, hi: mask.hi >>> 0, overflow };
      }
    },
    phaseOf(entity: EntityId): PhaseMask {
      const mask = phases[slotOf(entity)] ?? PHASE_ALL_64;
      return mask.overflow === undefined
        ? { lo: mask.lo, hi: mask.hi }
        : { lo: mask.lo, hi: mask.hi, overflow: mask.overflow.slice() };
    },
    queryContacts(
      volume: SpatialVolume,
      phaseMask: PhaseMask,
      filter?: ContactFilter,
      tags?: RefTagSet,
    ): ContactView {
      if (!isValidVolume(volume)) {
        if (filter?.requiredTags !== undefined && tags === undefined) {
          throw new RangeError("queryContacts with requiredTags requires a RefTagSet");
        }
        contactCount = 0;
        return contactView;
      }
      resolveAnchor(volume.anchor, anchorScratch);
      const yaw = "yaw" in volume ? volume.yaw : 0;
      return runContactScan(
        volume,
        anchorScratch[0] ?? 0,
        anchorScratch[1] ?? 0,
        anchorScratch[2] ?? 0,
        yaw,
        phaseMask,
        filter,
        tags,
      );
    },
    queryShapeContacts(
      shape: VolumeShape,
      originEntity: EntityId,
      yaw: number,
      phaseMask: PhaseMask,
      filter?: ContactFilter,
      tags?: RefTagSet,
    ): ContactView {
      resolveWorldWithYaw(slotOf(originEntity), anchorScratch);
      return runContactScan(
        shape,
        anchorScratch[0] ?? 0,
        anchorScratch[1] ?? 0,
        anchorScratch[2] ?? 0,
        yaw,
        phaseMask,
        filter,
        tags,
      );
    },
    hashState(h: number, worldEntities: Uint32Array, worldEntityCount: number, scratch: DataView): number {
      let acc = fnvMixU32(h, worldEntityCount);
      for (let i = 0; i < worldEntityCount; i += 1) {
        const id = worldEntities[i] ?? 0;
        const slot = slotByEntity.get(id);
        if (slot === undefined) {
          acc = fnvMixU32(acc, 0);
          continue;
        }
        acc = fnvMixU32(acc, id);
        acc = fnvMixU32(acc, (sxArr[slot] ?? 0) >>> 0);
        acc = fnvMixU32(acc, (szArr[slot] ?? 0) >>> 0);
        acc = fnvMixF64(acc, xArr[slot] ?? 0, scratch);
        acc = fnvMixF64(acc, yArr[slot] ?? 0, scratch);
        acc = fnvMixF64(acc, zArr[slot] ?? 0, scratch);
        acc = fnvMixF64(acc, yawArr[slot] ?? 0, scratch);
        acc = fnvMixU32(acc, parentArr[slot] ?? 0);
        const mask = phases[slot] ?? PHASE_ALL_64;
        acc = fnvMixU32(acc, mask.lo);
        acc = fnvMixU32(acc, mask.hi);
        const ovLen = mask.overflow?.length ?? 0;
        acc = fnvMixU32(acc, ovLen);
        for (let w = 0; w < ovLen; w += 1) {
          acc = fnvMixU32(acc, mask.overflow?.[w] ?? 0);
        }
        const sockMap = socketsArr[slot];
        if (sockMap === undefined || sockMap.size === 0) {
          acc = fnvMixU32(acc, 0);
        } else {
          const sockNames = Array.from(sockMap.keys()).sort();
          acc = fnvMixU32(acc, sockNames.length);
          for (const sName of sockNames) {
            const entry = sockMap.get(sName);
            if (entry !== undefined) {
              acc = fnvMixString(acc, sName);
              acc = fnvMixF64(acc, entry.x, scratch);
              acc = fnvMixF64(acc, entry.y, scratch);
              acc = fnvMixF64(acc, entry.z, scratch);
            }
          }
        }
      }
      return acc;
    },
  };
}
