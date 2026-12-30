// kairos/sim/spatial — True SoA SpatialFrame: 512 m SectorCoord, right-handed FrameHierarchy, PhaseMask queries, 32 B/entity RewindLog.

import type { ContactConfirmed } from "../protocol/cue.ts";
import { entityId, type EntityId, type SimTick, type SocketId } from "../protocol/ids.ts";
import { PHASE_ALL_64, type PhaseMask } from "../protocol/phase.ts";
import {
  isValidVolume,
  volumeContainsPoint,
  type SpatialVolume,
  type VolumeAnchor,
} from "../protocol/volume.ts";
import type { RefTagSet, TagQuery } from "./tags.ts";

export const SECTOR_SIZE = 512;
export const REWIND_BYTES_PER_ENTITY = 32;

export interface SectorCoord {
  readonly sx: number;
  readonly sz: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export function normalizeSector(sx: number, sz: number, x: number, y: number, z: number): SectorCoord {
  if (
    !Number.isInteger(sx) ||
    !Number.isInteger(sz) ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z)
  ) {
    throw new RangeError("SectorCoord components must be finite (sx/sz integers)");
  }
  const shiftX = Math.floor(x / SECTOR_SIZE);
  const shiftZ = Math.floor(z / SECTOR_SIZE);
  const nextX = x - shiftX * SECTOR_SIZE;
  const nextZ = z - shiftZ * SECTOR_SIZE;
  return {
    sx: sx + shiftX,
    sz: sz + shiftZ,
    x: Object.is(nextX, -0) ? 0 : nextX,
    y: Object.is(y, -0) ? 0 : y,
    z: Object.is(nextZ, -0) ? 0 : nextZ,
  };
}

export function sectorWorldX(coord: SectorCoord): number {
  return coord.sx * SECTOR_SIZE + coord.x;
}

export function sectorWorldZ(coord: SectorCoord): number {
  return coord.sz * SECTOR_SIZE + coord.z;
}

export interface SocketOffset {
  readonly socket: SocketId;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface FrameHierarchy {
  setParent(entity: EntityId, parent: EntityId | 0): void;
  parentOf(entity: EntityId): EntityId | 0;
  setLocal(entity: EntityId, x: number, y: number, z: number, yaw: number): void;
  setSocket(entity: EntityId, socket: SocketId, x: number, y: number, z: number): void;
  worldPosition(entity: EntityId, out: Float64Array): void;
  socketPosition(entity: EntityId, socket: SocketId, out: Float64Array): void;
}

export interface RewindLog {
  readonly bytesPerEntity: number;
  readonly capacityTicks: number;
  readonly maxEntities: number;
  recordedBytes(tick: number): number;
  recordedCount(tick: number): number;
  readEntity(tick: number, index: number, out: DataView): void;
}

export interface ContactFilter {
  readonly excludeSource?: EntityId;
  readonly requiredTags?: TagQuery;
  readonly include?: (target: EntityId) => boolean;
}

export interface ContactBuffer {
  readonly capacity: number;
  count: number;
  readonly targets: Uint32Array<ArrayBuffer>;
  readonly pointX: Float64Array<ArrayBuffer>;
  readonly pointY: Float64Array<ArrayBuffer>;
  readonly pointZ: Float64Array<ArrayBuffer>;
  readonly normalX: Float64Array<ArrayBuffer>;
  readonly normalY: Float64Array<ArrayBuffer>;
  readonly normalZ: Float64Array<ArrayBuffer>;
  clear(): void;
}

export function makeContactBuffer(capacity: number): ContactBuffer {
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new RangeError(`Invalid ContactBuffer capacity: ${String(capacity)}`);
  }
  const buffer: ContactBuffer = {
    capacity,
    count: 0,
    targets: new Uint32Array(capacity),
    pointX: new Float64Array(capacity),
    pointY: new Float64Array(capacity),
    pointZ: new Float64Array(capacity),
    normalX: new Float64Array(capacity),
    normalY: new Float64Array(capacity),
    normalZ: new Float64Array(capacity),
    clear(): void {
      buffer.count = 0;
    },
  };
  return buffer;
}

export function validateContactBufferCount(buffer: ContactBuffer): number {
  const n = buffer.count;
  if (!Number.isInteger(n) || n < 0 || n > buffer.capacity) {
    throw new RangeError(`Invalid ContactBuffer count: ${String(n)} (capacity ${String(buffer.capacity)})`);
  }
  if (
    buffer.targets.length < n ||
    buffer.pointX.length < n ||
    buffer.pointY.length < n ||
    buffer.pointZ.length < n ||
    buffer.normalX.length < n ||
    buffer.normalY.length < n ||
    buffer.normalZ.length < n
  ) {
    throw new RangeError("ContactBuffer backing array shorter than count");
  }
  return n;
}

export function materializeContacts(
  source: EntityId,
  key: string,
  tick: SimTick,
  buffer: ContactBuffer,
): ReadonlyArray<ContactConfirmed> {
  if (key.trim().length === 0) {
    throw new RangeError(`Invalid contact key: "${key}"`);
  }
  const count = validateContactBufferCount(buffer);
  if (count === 0) {
    return [];
  }
  const validIndices: number[] = [];
  const targets: EntityId[] = [];
  for (let i = 0; i < count; i += 1) {
    const rawTarget = buffer.targets[i] ?? 0;
    if (rawTarget === 0) {
      continue;
    }
    const px = buffer.pointX[i] ?? 0;
    const py = buffer.pointY[i] ?? 0;
    const pz = buffer.pointZ[i] ?? 0;
    const nx = buffer.normalX[i] ?? 0;
    const ny = buffer.normalY[i] ?? 1;
    const nz = buffer.normalZ[i] ?? 0;
    if (
      !Number.isFinite(px) ||
      !Number.isFinite(py) ||
      !Number.isFinite(pz) ||
      !Number.isFinite(nx) ||
      !Number.isFinite(ny) ||
      !Number.isFinite(nz)
    ) {
      throw new RangeError(`Non-finite contact geometry at index ${String(i)}`);
    }
    validIndices.push(i);
    targets.push(entityId(rawTarget));
  }
  const out: ContactConfirmed[] = [];
  for (let k = 0; k < validIndices.length; k += 1) {
    const i = validIndices[k] ?? 0;
    const target = targets[k];
    if (target === undefined) {
      continue;
    }
    out.push({
      source,
      target,
      point: {
        x: buffer.pointX[i] ?? 0,
        y: buffer.pointY[i] ?? 0,
        z: buffer.pointZ[i] ?? 0,
      },
      normal: {
        x: buffer.normalX[i] ?? 0,
        y: buffer.normalY[i] ?? 1,
        z: buffer.normalZ[i] ?? 0,
      },
      targets,
      key,
      tick,
    });
  }
  return out;
}

export interface SpatialFrame {
  readonly hierarchy: FrameHierarchy;
  readonly rewind: RewindLog | undefined;
  ensure(entity: EntityId): void;
  remove(entity: EntityId): void;
  setSector(entity: EntityId, coord: SectorCoord): void;
  sectorOf(entity: EntityId): SectorCoord;
  setPhase(entity: EntityId, mask: PhaseMask): void;
  phaseOf(entity: EntityId): PhaseMask;
  queryVolume(volume: SpatialVolume, phaseMask: PhaseMask, outEntities: Uint32Array): number;
  queryContacts(
    volume: SpatialVolume,
    phaseMask: PhaseMask,
    out: ContactBuffer,
    filter?: ContactFilter,
    tags?: RefTagSet,
  ): number;
  recordRewind(tick: number): void;
}

export interface SpatialFrameOptions {
  readonly rewindTicks?: number;
  readonly maxEntities?: number;
}

interface InternalRewind extends RewindLog {
  ensureCapacity(requiredEntities: number): void;
  beginTick(tick: number, count: number): DataView;
  slotOffset(tick: number, index: number): number;
}

function makeInternalRewind(capacityTicks: number, initialMaxEntities: number): InternalRewind {
  if (!Number.isInteger(capacityTicks) || capacityTicks <= 0) {
    throw new RangeError(`Invalid RewindLog capacityTicks: ${String(capacityTicks)}`);
  }
  if (!Number.isInteger(initialMaxEntities) || initialMaxEntities <= 0) {
    throw new RangeError(`Invalid RewindLog maxEntities: ${String(initialMaxEntities)}`);
  }
  let maxEntities = initialMaxEntities;
  let stride = maxEntities * REWIND_BYTES_PER_ENTITY;
  let buffer = new ArrayBuffer(capacityTicks * stride);
  let view = new DataView(buffer);
  const slotTicks = new Float64Array(capacityTicks);
  slotTicks.fill(-1);
  const slotCounts = new Uint32Array(capacityTicks);

  function ringIndex(tick: number): number {
    return ((tick % capacityTicks) + capacityTicks) % capacityTicks;
  }

  return {
    bytesPerEntity: REWIND_BYTES_PER_ENTITY,
    capacityTicks,
    get maxEntities(): number {
      return maxEntities;
    },
    ensureCapacity(requiredEntities: number): void {
      if (requiredEntities <= maxEntities) {
        return;
      }
      let nextMax = maxEntities;
      while (nextMax < requiredEntities) {
        nextMax *= 2;
      }
      const nextStride = nextMax * REWIND_BYTES_PER_ENTITY;
      const nextBuf = new ArrayBuffer(capacityTicks * nextStride);
      const oldBytes = new Uint8Array(buffer);
      const nextBytes = new Uint8Array(nextBuf);
      for (let r = 0; r < capacityTicks; r += 1) {
        if ((slotTicks[r] ?? -1) >= 0) {
          const oldOff = r * stride;
          const newOff = r * nextStride;
          nextBytes.set(oldBytes.subarray(oldOff, oldOff + stride), newOff);
        }
      }
      maxEntities = nextMax;
      stride = nextStride;
      buffer = nextBuf;
      view = new DataView(buffer);
    },
    beginTick(tick: number, count: number): DataView {
      const ring = ringIndex(tick);
      slotTicks[ring] = tick;
      slotCounts[ring] = count;
      return view;
    },
    slotOffset(tick: number, index: number): number {
      return ringIndex(tick) * stride + index * REWIND_BYTES_PER_ENTITY;
    },
    recordedCount(tick: number): number {
      const ring = ringIndex(tick);
      return slotTicks[ring] === tick ? (slotCounts[ring] ?? 0) : 0;
    },
    recordedBytes(tick: number): number {
      return this.recordedCount(tick) * REWIND_BYTES_PER_ENTITY;
    },
    readEntity(tick: number, index: number, out: DataView): void {
      if (out.byteLength < REWIND_BYTES_PER_ENTITY) {
        throw new RangeError("RewindLog read buffer must be at least 32 bytes");
      }
      const ring = ringIndex(tick);
      if (slotTicks[ring] !== tick) {
        throw new RangeError(`RewindLog tick ${String(tick)} is not recorded or was overwritten`);
      }
      const count = slotCounts[ring] ?? 0;
      if (!Number.isInteger(index) || index < 0 || index >= count) {
        throw new RangeError(`RewindLog index ${String(index)} out of bounds (count ${String(count)})`);
      }
      const offset = ring * stride + index * REWIND_BYTES_PER_ENTITY;
      for (let i = 0; i < REWIND_BYTES_PER_ENTITY; i += 1) {
        out.setUint8(i, view.getUint8(offset + i));
      }
    },
  };
}

function growI32(src: Int32Array<ArrayBuffer>, next: number): Int32Array<ArrayBuffer> {
  const out = new Int32Array(next);
  out.set(src);
  return out;
}

function growU32(src: Uint32Array<ArrayBuffer>, next: number): Uint32Array<ArrayBuffer> {
  const out = new Uint32Array(next);
  out.set(src);
  return out;
}

function growF64(src: Float64Array<ArrayBuffer>, next: number): Float64Array<ArrayBuffer> {
  const out = new Float64Array(next);
  out.set(src);
  return out;
}

export function makeSpatialFrame(options: SpatialFrameOptions = {}): SpatialFrame {
  let capacity = options.maxEntities ?? 256;
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new RangeError(`Invalid SpatialFrame maxEntities: ${String(capacity)}`);
  }

  let count = 0;
  let entityIds = new Uint32Array(capacity);
  let sxArr = new Int32Array(capacity);
  let szArr = new Int32Array(capacity);
  let xArr = new Float64Array(capacity);
  let yArr = new Float64Array(capacity);
  let zArr = new Float64Array(capacity);
  let yawArr = new Float64Array(capacity);
  let parentArr = new Uint32Array(capacity);
  let phaseLoArr = new Uint32Array(capacity);
  let phaseHiArr = new Uint32Array(capacity);
  const phaseOverflowArr: Array<ReadonlyArray<number> | undefined> = new Array<ReadonlyArray<number> | undefined>(
    capacity,
  );
  const socketsArr: Array<Map<string, SocketOffset> | undefined> = new Array<Map<string, SocketOffset> | undefined>(
    capacity,
  );

  const slotByEntity = new Map<number, number>();
  // Pre-allocated ancestor stack (max depth 33) — zero allocations in resolveWorld!
  const chainSlots = new Int32Array(34);
  const anchorScratch = new Float64Array(3);
  const queryScratch = new Float64Array(3);

  const rewind =
    options.rewindTicks === undefined
      ? undefined
      : makeInternalRewind(options.rewindTicks, capacity);

  function grow(): void {
    const next = capacity * 2;
    entityIds = growU32(entityIds, next);
    sxArr = growI32(sxArr, next);
    szArr = growI32(szArr, next);
    xArr = growF64(xArr, next);
    yArr = growF64(yArr, next);
    zArr = growF64(zArr, next);
    yawArr = growF64(yawArr, next);
    parentArr = growU32(parentArr, next);
    phaseLoArr = growU32(phaseLoArr, next);
    phaseHiArr = growU32(phaseHiArr, next);
    phaseOverflowArr.length = next;
    socketsArr.length = next;
    capacity = next;
    rewind?.ensureCapacity(next);
  }

  function slotOf(entity: EntityId): number {
    const slot = slotByEntity.get(entity);
    if (slot === undefined) {
      throw new RangeError(`Unknown spatial entity: ${String(entity)}`);
    }
    return slot;
  }

  // Iterative root-to-leaf transform: zero allocations, exact accumulated worldYaw, right-handed Y-up matching volume.ts!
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
      if (parentId === 0) {
        break;
      }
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
        // Right-handed Y-up local-to-world: local +Z -> (sin(yaw), 0, cos(yaw)), local +X -> (cos(yaw), 0, -sin(yaw))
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

  function phaseMatchesSlot(slot: number, queryMask: PhaseMask): boolean {
    const lo = phaseLoArr[slot] ?? 0;
    const hi = phaseHiArr[slot] ?? 0;
    if (((lo & queryMask.lo) | (hi & queryMask.hi)) !== 0) {
      return true;
    }
    const bo = phaseOverflowArr[slot];
    const qo = queryMask.overflow;
    if (bo === undefined || qo === undefined) {
      return false;
    }
    const len = Math.min(bo.length, qo.length);
    for (let i = 0; i < len; i += 1) {
      if (((bo[i] ?? 0) & (qo[i] ?? 0)) !== 0) {
        return true;
      }
    }
    return false;
  }

  const hierarchy: FrameHierarchy = {
    setParent(entity: EntityId, parent: EntityId | 0): void {
      const slot = slotOf(entity);
      if (parent === 0) {
        parentArr[slot] = 0;
        return;
      }
      if (parent === entity) {
        throw new RangeError("FrameHierarchy cannot parent an entity to itself");
      }
      // Validate parent exists AND walk ancestors to prevent indirect cycles
      let curSlot = slotOf(parent);
      let hops = 0;
      while (true) {
        if (entityIds[curSlot] === entity) {
          throw new RangeError(`FrameHierarchy cycle detected parenting ${String(entity)} to ${String(parent)}`);
        }
        const nextParent = parentArr[curSlot] ?? 0;
        if (nextParent === 0) {
          break;
        }
        hops += 1;
        if (hops > 32) {
          throw new RangeError("FrameHierarchy ancestor chain exceeds maximum depth");
        }
        curSlot = slotOf(entityId(nextParent));
      }
      parentArr[slot] = parent;
    },
    parentOf(entity: EntityId): EntityId | 0 {
      const parent = parentArr[slotOf(entity)] ?? 0;
      return parent === 0 ? 0 : entityId(parent);
    },
    setLocal(entity: EntityId, x: number, y: number, z: number, yaw: number): void {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(yaw)) {
        throw new RangeError("Local transform must be finite");
      }
      const slot = slotOf(entity);
      const normalized = normalizeSector(0, 0, x, y, z);
      sxArr[slot] = normalized.sx;
      szArr[slot] = normalized.sz;
      xArr[slot] = normalized.x;
      yArr[slot] = normalized.y;
      zArr[slot] = normalized.z;
      yawArr[slot] = Object.is(yaw, -0) ? 0 : yaw;
    },
    setSocket(entity: EntityId, socket: SocketId, x: number, y: number, z: number): void {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new RangeError("Socket offset must be finite");
      }
      const slot = slotOf(entity);
      let map = socketsArr[slot];
      if (map === undefined) {
        map = new Map<string, SocketOffset>();
        socketsArr[slot] = map;
      }
      map.set(socket, { socket, x, y, z });
    },
    worldPosition(entity: EntityId, out: Float64Array): void {
      if (out.length < 3) {
        throw new RangeError("worldPosition output must have length >= 3");
      }
      resolveWorldWithYaw(slotOf(entity), out);
    },
    socketPosition(entity: EntityId, socket: SocketId, out: Float64Array): void {
      if (out.length < 3) {
        throw new RangeError("socketPosition output must have length >= 3");
      }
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
    },
  };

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
        hierarchy.socketPosition(anchor.entity, anchor.socket, out);
        return;
    }
  }

  return {
    hierarchy,
    rewind,
    ensure(entity: EntityId): void {
      if (slotByEntity.has(entity)) {
        return;
      }
      if (count >= capacity) {
        grow();
      }
      const slot = count;
      entityIds[slot] = entity;
      sxArr[slot] = 0;
      szArr[slot] = 0;
      xArr[slot] = 0;
      yArr[slot] = 0;
      zArr[slot] = 0;
      yawArr[slot] = 0;
      parentArr[slot] = 0;
      phaseLoArr[slot] = PHASE_ALL_64.lo;
      phaseHiArr[slot] = PHASE_ALL_64.hi;
      phaseOverflowArr[slot] = undefined;
      socketsArr[slot] = undefined;
      slotByEntity.set(entity, slot);
      count += 1;
    },
    remove(entity: EntityId): void {
      const slot = slotByEntity.get(entity);
      if (slot === undefined) {
        return;
      }
      // Detach any children referencing the despawned parent so queries never crash
      for (let i = 0; i < count; i += 1) {
        if (parentArr[i] === entity) {
          parentArr[i] = 0;
        }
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
        phaseLoArr[slot] = phaseLoArr[last] ?? 0;
        phaseHiArr[slot] = phaseHiArr[last] ?? 0;
        phaseOverflowArr[slot] = phaseOverflowArr[last];
        socketsArr[slot] = socketsArr[last];
        slotByEntity.set(movedId, slot);
      }
      entityIds[last] = 0;
      parentArr[last] = 0;
      phaseOverflowArr[last] = undefined;
      socketsArr[last] = undefined;
      slotByEntity.delete(entity);
      count -= 1;
    },
    setSector(entity: EntityId, coord: SectorCoord): void {
      const slot = slotOf(entity);
      const normalized = normalizeSector(coord.sx, coord.sz, coord.x, coord.y, coord.z);
      sxArr[slot] = normalized.sx;
      szArr[slot] = normalized.sz;
      xArr[slot] = normalized.x;
      yArr[slot] = normalized.y;
      zArr[slot] = normalized.z;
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
    setPhase(entity: EntityId, mask: PhaseMask): void {
      const slot = slotOf(entity);
      phaseLoArr[slot] = mask.lo >>> 0;
      phaseHiArr[slot] = mask.hi >>> 0;
      phaseOverflowArr[slot] = mask.overflow === undefined ? undefined : mask.overflow.slice();
    },
    phaseOf(entity: EntityId): PhaseMask {
      const slot = slotOf(entity);
      const lo = phaseLoArr[slot] ?? 0;
      const hi = phaseHiArr[slot] ?? 0;
      const overflow = phaseOverflowArr[slot];
      return overflow === undefined ? { lo, hi } : { lo, hi, overflow: overflow.slice() };
    },
    queryVolume(volume: SpatialVolume, phaseMask: PhaseMask, outEntities: Uint32Array): number {
      if (!isValidVolume(volume)) {
        return 0;
      }
      resolveAnchor(volume.anchor, anchorScratch);
      const ox = anchorScratch[0] ?? 0;
      const oy = anchorScratch[1] ?? 0;
      const oz = anchorScratch[2] ?? 0;

      let written = 0;
      for (let slot = 0; slot < count; slot += 1) {
        if (!phaseMatchesSlot(slot, phaseMask)) {
          continue;
        }
        resolveWorldWithYaw(slot, queryScratch);
        if (
          volumeContainsPoint(
            volume,
            ox,
            oy,
            oz,
            queryScratch[0] ?? 0,
            queryScratch[1] ?? 0,
            queryScratch[2] ?? 0,
          )
        ) {
          if (written >= outEntities.length) {
            throw new RangeError(`queryVolume output buffer too small: ${String(outEntities.length)}`);
          }
          outEntities[written] = entityIds[slot] ?? 0;
          written += 1;
        }
      }
      return written;
    },
    queryContacts(
      volume: SpatialVolume,
      phaseMask: PhaseMask,
      out: ContactBuffer,
      filter?: ContactFilter,
      tags?: RefTagSet,
    ): number {
      const requiredTags = filter?.requiredTags;
      if (requiredTags !== undefined && tags === undefined) {
        throw new RangeError("queryContacts with requiredTags requires a RefTagSet");
      }
      out.count = 0;
      if (!isValidVolume(volume)) {
        return 0;
      }
      resolveAnchor(volume.anchor, anchorScratch);
      const ox = anchorScratch[0] ?? 0;
      const oy = anchorScratch[1] ?? 0;
      const oz = anchorScratch[2] ?? 0;

      const excludeSource = filter?.excludeSource;
      const include = filter?.include;
      const maxOut = Math.min(
        out.capacity,
        out.targets.length,
        out.pointX.length,
        out.pointY.length,
        out.pointZ.length,
        out.normalX.length,
        out.normalY.length,
        out.normalZ.length,
      );

      let written = 0;
      for (let slot = 0; slot < count; slot += 1) {
        const rawTarget = entityIds[slot] ?? 0;
        if (rawTarget === 0) {
          continue;
        }
        if (excludeSource !== undefined && rawTarget === excludeSource) {
          continue;
        }
        if (!phaseMatchesSlot(slot, phaseMask)) {
          continue;
        }
        resolveWorldWithYaw(slot, queryScratch);
        const px = queryScratch[0] ?? 0;
        const py = queryScratch[1] ?? 0;
        const pz = queryScratch[2] ?? 0;
        if (!volumeContainsPoint(volume, ox, oy, oz, px, py, pz)) {
          continue;
        }
        const target = entityId(rawTarget);
        if (requiredTags !== undefined && tags !== undefined && !tags.matches(target, requiredTags)) {
          continue;
        }
        if (include !== undefined && !include(target)) {
          continue;
        }
        if (written >= maxOut) {
          throw new RangeError(`ContactBuffer capacity exceeded: ${String(maxOut)}`);
        }
        const dx = px - ox;
        const dy = py - oy;
        const dz = pz - oz;
        const dist = Math.hypot(dx, dy, dz);
        out.targets[written] = rawTarget;
        out.pointX[written] = Object.is(px, -0) ? 0 : px;
        out.pointY[written] = Object.is(py, -0) ? 0 : py;
        out.pointZ[written] = Object.is(pz, -0) ? 0 : pz;
        if (Number.isFinite(dist) && dist > 1e-9) {
          const inv = 1 / dist;
          const nx = dx * inv;
          const ny = dy * inv;
          const nz = dz * inv;
          out.normalX[written] = Object.is(nx, -0) ? 0 : nx;
          out.normalY[written] = Object.is(ny, -0) ? 0 : ny;
          out.normalZ[written] = Object.is(nz, -0) ? 0 : nz;
        } else {
          out.normalX[written] = 0;
          out.normalY[written] = 1;
          out.normalZ[written] = 0;
        }
        written += 1;
      }
      out.count = written;
      return written;
    },
    recordRewind(tick: number): void {
      if (rewind === undefined) {
        return;
      }
      rewind.ensureCapacity(count);
      const view = rewind.beginTick(tick, count);
      // 32-byte sector-relative layout preserves floating-origin precision at arbitrarily large sectors:
      // 0..3 u32 entityId | 4..5 i16 sx | 6..7 i16 sz | 8..11 f32 localX | 12..15 f32 y
      // 16..19 f32 localZ | 20..23 f32 yaw | 24..27 u32 phaseLo | 28..31 u32 tickLo
      for (let slot = 0; slot < count; slot += 1) {
        const offset = rewind.slotOffset(tick, slot);
        const worldYaw = resolveWorldWithYaw(slot, queryScratch);
        const wx = queryScratch[0] ?? 0;
        const wy = queryScratch[1] ?? 0;
        const wz = queryScratch[2] ?? 0;
        const sx = Math.floor(wx / SECTOR_SIZE);
        const sz = Math.floor(wz / SECTOR_SIZE);
        view.setUint32(offset, entityIds[slot] ?? 0, true);
        view.setInt16(offset + 4, sx, true);
        view.setInt16(offset + 6, sz, true);
        view.setFloat32(offset + 8, wx - sx * SECTOR_SIZE, true);
        view.setFloat32(offset + 12, wy, true);
        view.setFloat32(offset + 16, wz - sz * SECTOR_SIZE, true);
        view.setFloat32(offset + 20, worldYaw, true);
        view.setUint32(offset + 24, phaseLoArr[slot] ?? 0, true);
        view.setUint32(offset + 28, tick >>> 0, true);
      }
    },
  };
}
