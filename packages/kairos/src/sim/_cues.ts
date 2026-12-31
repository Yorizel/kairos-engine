// Internal SoA CueQueue with emitContactAt and zero-alloc SoA accessors (strictly <= 5 params per function).

import type { CueBinding, CueEmission, CueTrigger } from "../protocol/cue.ts";
import { entityId, simTick, type EntityId, type SocketId } from "../protocol/ids.ts";
import type { Vec3 } from "../protocol/volume.ts";
import { growF64, growU32 } from "./_storage.ts";
import type { ContactView } from "./spatial.ts";

export interface CueEmitSpec {
  readonly binding: CueBinding;
  readonly source: EntityId;
  readonly target?: EntityId;
  readonly point?: Vec3;
  readonly normal?: Vec3;
  readonly key?: string;
}

export interface CueQueue {
  readonly count: number;
  emit(spec: CueEmitSpec): void;
  emitContactAt(
    binding: CueBinding,
    source: EntityId,
    contacts: ContactView,
    contactIndex: number,
    key?: string,
  ): void;
  cueIdAt(index: number): string;
  triggerAt(index: number): CueTrigger;
  keyAt(index: number): string;
  sourceAt(index: number): EntityId;
  targetAt(index: number): EntityId | 0;
  pointXAt(index: number): number;
  pointYAt(index: number): number;
  pointZAt(index: number): number;
  normalXAt(index: number): number;
  normalYAt(index: number): number;
  normalZAt(index: number): number;
  read(index: number): CueEmission;
  clear(): void;
}

interface CueStorage {
  cap: number;
  count: number;
  readonly cueIds: string[];
  readonly triggers: CueTrigger[];
  readonly sockets: Array<SocketId | undefined>;
  readonly keys: string[];
  sources: Uint32Array<ArrayBuffer>;
  targets: Uint32Array<ArrayBuffer>;
  ticks: Float64Array<ArrayBuffer>;
  pxArr: Float64Array<ArrayBuffer>;
  pyArr: Float64Array<ArrayBuffer>;
  pzArr: Float64Array<ArrayBuffer>;
  nxArr: Float64Array<ArrayBuffer>;
  nyArr: Float64Array<ArrayBuffer>;
  nzArr: Float64Array<ArrayBuffer>;
}

const normZero = (v: number): number => (Object.is(v, -0) ? 0 : v);

function assertValidCueMeta(cueId: string, key: string): void {
  if (cueId.trim().length === 0) throw new RangeError(`Invalid CueBinding cueId: "${cueId}"`);
  if (key.trim().length === 0) throw new RangeError(`Invalid Cue key: "${key}"`);
}

function assertFiniteVec3(x: number, y: number, z: number, label: string): void {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new RangeError(`${label} must be finite`);
  }
}

function growCueStorage(s: CueStorage): void {
  const prev = s.cap;
  const next = s.cap * 2;
  for (let i = prev; i < next; i += 1) {
    s.cueIds.push("");
    s.triggers.push("on_event");
    s.sockets.push(undefined);
    s.keys.push("");
  }
  s.sources = growU32(s.sources, next);
  s.targets = growU32(s.targets, next);
  s.ticks = growF64(s.ticks, next);
  s.pxArr = growF64(s.pxArr, next);
  s.pyArr = growF64(s.pyArr, next);
  s.pzArr = growF64(s.pzArr, next);
  s.nxArr = growF64(s.nxArr, next);
  s.nyArr = growF64(s.nyArr, next);
  s.nzArr = growF64(s.nzArr, next);
  s.cap = next;
}

function allocCueSlot(s: CueStorage): number {
  if (s.count >= s.cap) growCueStorage(s);
  const idx = s.count;
  s.count = idx + 1;
  return idx;
}

function writeCueMeta(s: CueStorage, idx: number, binding: CueBinding, key: string, tick: number): void {
  s.cueIds[idx] = binding.cueId;
  s.triggers[idx] = binding.trigger;
  s.sockets[idx] = binding.socket;
  s.keys[idx] = key;
  s.ticks[idx] = tick;
}

function checkCueIndex(s: CueStorage, index: number): number {
  if (!Number.isInteger(index) || index < 0 || index >= s.count) {
    throw new RangeError(`CueQueue index out of bounds: ${String(index)} (count ${String(s.count)})`);
  }
  return index;
}

function readVec3(xs: Float64Array, ys: Float64Array, zs: Float64Array, i: number, defY: number): Vec3 {
  return { x: xs[i] ?? 0, y: ys[i] ?? defY, z: zs[i] ?? 0 };
}

function materializeCue(s: CueStorage, index: number): CueEmission {
  const i = checkCueIndex(s, index);
  const rawTarget = s.targets[i] ?? 0;
  const payload = {
    source: entityId(s.sources[i] ?? 0),
    ...(rawTarget === 0 ? {} : { target: entityId(rawTarget) }),
    point: readVec3(s.pxArr, s.pyArr, s.pzArr, i, 0),
    normal: readVec3(s.nxArr, s.nyArr, s.nzArr, i, 1),
    key: s.keys[i] ?? "",
    tick: simTick(s.ticks[i] ?? 0),
  };
  const socket = s.sockets[i];
  const base = { cueId: s.cueIds[i] ?? "", trigger: s.triggers[i] ?? "on_event", payload };
  return socket === undefined ? base : { ...base, socket };
}

function makeEmptyCueStorage(cap: number): CueStorage {
  return {
    cap,
    count: 0,
    cueIds: new Array<string>(cap).fill(""),
    triggers: new Array<CueTrigger>(cap).fill("on_event"),
    sockets: new Array<SocketId | undefined>(cap).fill(undefined),
    keys: new Array<string>(cap).fill(""),
    sources: new Uint32Array(cap),
    targets: new Uint32Array(cap),
    ticks: new Float64Array(cap),
    pxArr: new Float64Array(cap),
    pyArr: new Float64Array(cap),
    pzArr: new Float64Array(cap),
    nxArr: new Float64Array(cap),
    nyArr: new Float64Array(cap),
    nzArr: new Float64Array(cap),
  };
}

export function makeCueQueue(getTick: () => number, initialCapacity = 64): CueQueue {
  const s = makeEmptyCueStorage(Math.max(16, initialCapacity));

  return {
    get count(): number {
      return s.count;
    },
    emit(spec: CueEmitSpec): void {
      const key = spec.key ?? spec.binding.key;
      const px = spec.point === undefined ? 0 : spec.point.x;
      const py = spec.point === undefined ? 0 : spec.point.y;
      const pz = spec.point === undefined ? 0 : spec.point.z;
      const nx = spec.normal === undefined ? 0 : spec.normal.x;
      const ny = spec.normal === undefined ? 1 : spec.normal.y;
      const nz = spec.normal === undefined ? 0 : spec.normal.z;
      assertValidCueMeta(spec.binding.cueId, key);
      assertFiniteVec3(px, py, pz, "Cue point");
      assertFiniteVec3(nx, ny, nz, "Cue normal");
      const idx = allocCueSlot(s);
      writeCueMeta(s, idx, spec.binding, key, getTick());
      s.sources[idx] = spec.source;
      s.targets[idx] = spec.target ?? 0;
      s.pxArr[idx] = normZero(px);
      s.pyArr[idx] = normZero(py);
      s.pzArr[idx] = normZero(pz);
      s.nxArr[idx] = normZero(nx);
      s.nyArr[idx] = normZero(ny);
      s.nzArr[idx] = normZero(nz);
    },
    emitContactAt(binding, source, contacts, contactIndex, key = binding.key): void {
      assertValidCueMeta(binding.cueId, key);
      const target = contacts.targetAt(contactIndex);
      const px = contacts.pointX(contactIndex);
      const py = contacts.pointY(contactIndex);
      const pz = contacts.pointZ(contactIndex);
      const nx = contacts.normalX(contactIndex);
      const ny = contacts.normalY(contactIndex);
      const nz = contacts.normalZ(contactIndex);
      assertFiniteVec3(px, py, pz, "Cue point");
      assertFiniteVec3(nx, ny, nz, "Cue normal");
      const idx = allocCueSlot(s);
      writeCueMeta(s, idx, binding, key, getTick());
      s.sources[idx] = source;
      s.targets[idx] = target;
      s.pxArr[idx] = normZero(px);
      s.pyArr[idx] = normZero(py);
      s.pzArr[idx] = normZero(pz);
      s.nxArr[idx] = normZero(nx);
      s.nyArr[idx] = normZero(ny);
      s.nzArr[idx] = normZero(nz);
    },
    cueIdAt: (index) => s.cueIds[checkCueIndex(s, index)] ?? "",
    triggerAt: (index) => s.triggers[checkCueIndex(s, index)] ?? "on_event",
    keyAt: (index) => s.keys[checkCueIndex(s, index)] ?? "",
    sourceAt: (index) => entityId(s.sources[checkCueIndex(s, index)] ?? 0),
    targetAt(index): EntityId | 0 {
      const raw = s.targets[checkCueIndex(s, index)] ?? 0;
      return raw === 0 ? 0 : entityId(raw);
    },
    pointXAt: (index) => s.pxArr[checkCueIndex(s, index)] ?? 0,
    pointYAt: (index) => s.pyArr[checkCueIndex(s, index)] ?? 0,
    pointZAt: (index) => s.pzArr[checkCueIndex(s, index)] ?? 0,
    normalXAt: (index) => s.nxArr[checkCueIndex(s, index)] ?? 0,
    normalYAt: (index) => s.nyArr[checkCueIndex(s, index)] ?? 1,
    normalZAt: (index) => s.nzArr[checkCueIndex(s, index)] ?? 0,
    read: (index) => materializeCue(s, index),
    clear(): void {
      s.count = 0;
    },
  };
}
