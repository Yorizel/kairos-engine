// Internal spatial body storage and canonical hashing helpers (not exported publicly).

import { entityId, type EntityId } from "../protocol/ids.ts";
import { detCos, detSin } from "../protocol/math.ts";
import { PHASE_ALL_64, type PhaseMask } from "../protocol/phase.ts";
import { fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";
import { growF64, growI32, growU32 } from "./_storage.ts";

export const SECTOR_SIZE = 512;

export interface SocketEntry {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface SpatialStorage {
  capacity: number;
  count: number;
  entityIds: Uint32Array<ArrayBuffer>;
  sxArr: Int32Array<ArrayBuffer>;
  szArr: Int32Array<ArrayBuffer>;
  xArr: Float64Array<ArrayBuffer>;
  yArr: Float64Array<ArrayBuffer>;
  zArr: Float64Array<ArrayBuffer>;
  yawArr: Float64Array<ArrayBuffer>;
  parentArr: Uint32Array<ArrayBuffer>;
  readonly phases: PhaseMask[];
  readonly socketsArr: Array<Map<string, SocketEntry> | undefined>;
  readonly slotByEntity: Map<number, number>;
  readonly chainSlots: Int32Array<ArrayBuffer>;
}

export function makeSpatialStorage(initialCapacity: number): SpatialStorage {
  const cap = Math.max(16, initialCapacity);
  return {
    capacity: cap,
    count: 0,
    entityIds: new Uint32Array(cap),
    sxArr: new Int32Array(cap),
    szArr: new Int32Array(cap),
    xArr: new Float64Array(cap),
    yArr: new Float64Array(cap),
    zArr: new Float64Array(cap),
    yawArr: new Float64Array(cap),
    parentArr: new Uint32Array(cap),
    phases: new Array<PhaseMask>(cap).fill(PHASE_ALL_64),
    socketsArr: new Array<Map<string, SocketEntry> | undefined>(cap).fill(undefined),
    slotByEntity: new Map<number, number>(),
    chainSlots: new Int32Array(34),
  };
}

export function growSpatialStorage(s: SpatialStorage): void {
  const prev = s.capacity;
  const next = s.capacity * 2;
  s.entityIds = growU32(s.entityIds, next);
  s.sxArr = growI32(s.sxArr, next);
  s.szArr = growI32(s.szArr, next);
  s.xArr = growF64(s.xArr, next);
  s.yArr = growF64(s.yArr, next);
  s.zArr = growF64(s.zArr, next);
  s.yawArr = growF64(s.yawArr, next);
  s.parentArr = growU32(s.parentArr, next);
  for (let i = prev; i < next; i += 1) {
    s.phases.push(PHASE_ALL_64);
    s.socketsArr.push(undefined);
  }
  s.capacity = next;
}

function collectChain(s: SpatialStorage, slot: number): number {
  let depth = 0;
  let cur = slot;
  while (true) {
    if (depth > 32) {
      throw new RangeError(`FrameHierarchy depth overflow at entity ${String(s.entityIds[slot] ?? 0)}`);
    }
    s.chainSlots[depth] = cur;
    depth += 1;
    const parentId = s.parentArr[cur] ?? 0;
    if (parentId === 0) break;
    const parentSlot = s.slotByEntity.get(parentId);
    if (parentSlot === undefined) throw new RangeError(`Unknown spatial parent entity: ${String(parentId)}`);
    cur = parentSlot;
  }
  return depth;
}

const localCoordX = (s: SpatialStorage, slot: number): number => (s.sxArr[slot] ?? 0) * SECTOR_SIZE + (s.xArr[slot] ?? 0);
const localCoordZ = (s: SpatialStorage, slot: number): number => (s.szArr[slot] ?? 0) * SECTOR_SIZE + (s.zArr[slot] ?? 0);

export function resolveSpatialWorld(s: SpatialStorage, slot: number, out: Float64Array): number {
  const depth = collectChain(s, slot);
  const rootSlot = s.chainSlots[depth - 1] ?? 0;
  let wx = localCoordX(s, rootSlot);
  let wy = s.yArr[rootSlot] ?? 0;
  let wz = localCoordZ(s, rootSlot);
  let wyaw = s.yawArr[rootSlot] ?? 0;

  for (let i = depth - 2; i >= 0; i -= 1) {
    const k = s.chainSlots[i] ?? 0;
    const lx = localCoordX(s, k);
    const lz = localCoordZ(s, k);
    const c = detCos(wyaw);
    const sn = detSin(wyaw);
    wx += lx * c + lz * sn;
    wy += s.yArr[k] ?? 0;
    wz += -lx * sn + lz * c;
    wyaw += s.yawArr[k] ?? 0;
  }
  out[0] = wx;
  out[1] = wy;
  out[2] = wz;
  return wyaw;
}

function hashSockets(acc: number, sockMap: Map<string, SocketEntry> | undefined, scratch: DataView): number {
  if (sockMap === undefined || sockMap.size === 0) return fnvMixU32(acc, 0);
  const names = Array.from(sockMap.keys()).toSorted();
  let h = fnvMixU32(acc, names.length);
  for (const name of names) {
    const entry = sockMap.get(name);
    if (entry === undefined) continue;
    h = fnvMixString(h, name);
    h = fnvMixF64(h, entry.x, scratch);
    h = fnvMixF64(h, entry.y, scratch);
    h = fnvMixF64(h, entry.z, scratch);
  }
  return h;
}

function hashPhaseMask(acc: number, mask: PhaseMask): number {
  let h = fnvMixU32(fnvMixU32(acc, mask.lo), mask.hi);
  const ovLen = mask.overflow?.length ?? 0;
  h = fnvMixU32(h, ovLen);
  for (let w = 0; w < ovLen; w += 1) {
    h = fnvMixU32(h, mask.overflow?.[w] ?? 0);
  }
  return h;
}

export function hashSpatialStorage(
  s: SpatialStorage,
  h: number,
  worldEntities: Uint32Array,
  worldEntityCount: number,
  scratch: DataView,
): number {
  let acc = fnvMixU32(h, worldEntityCount);
  for (let i = 0; i < worldEntityCount; i += 1) {
    const id = worldEntities[i] ?? 0;
    const slot = s.slotByEntity.get(id);
    if (slot === undefined) {
      acc = fnvMixU32(acc, 0);
      continue;
    }
    acc = fnvMixU32(acc, id);
    acc = fnvMixU32(acc, (s.sxArr[slot] ?? 0) >>> 0);
    acc = fnvMixU32(acc, (s.szArr[slot] ?? 0) >>> 0);
    acc = fnvMixF64(acc, s.xArr[slot] ?? 0, scratch);
    acc = fnvMixF64(acc, s.yArr[slot] ?? 0, scratch);
    acc = fnvMixF64(acc, s.zArr[slot] ?? 0, scratch);
    acc = fnvMixF64(acc, s.yawArr[slot] ?? 0, scratch);
    acc = fnvMixU32(acc, s.parentArr[slot] ?? 0);
    acc = hashPhaseMask(acc, s.phases[slot] ?? PHASE_ALL_64);
    acc = hashSockets(acc, s.socketsArr[slot], scratch);
  }
  return acc;
}

export function validateParentChain(s: SpatialStorage, entity: EntityId, parent: EntityId): void {
  if (parent === entity) throw new RangeError("FrameHierarchy cannot parent an entity to itself");
  let curSlot = s.slotByEntity.get(parent);
  if (curSlot === undefined) throw new RangeError(`Unknown spatial entity: ${String(parent)}`);
  let hops = 0;
  while (true) {
    if (s.entityIds[curSlot] === entity) {
      throw new RangeError(`FrameHierarchy cycle detected parenting ${String(entity)} to ${String(parent)}`);
    }
    const nextParent = s.parentArr[curSlot] ?? 0;
    if (nextParent === 0) break;
    hops += 1;
    if (hops >= 32) throw new RangeError("FrameHierarchy ancestor chain exceeds maximum depth");
    curSlot = s.slotByEntity.get(entityId(nextParent));
    if (curSlot === undefined) throw new RangeError(`Unknown spatial entity: ${String(nextParent)}`);
  }
}
