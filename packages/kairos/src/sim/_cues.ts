// Internal SoA CueQueue with emitContactAt and zero-alloc SoA accessors (not exported directly; exposed on World.cues).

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
  emitContacts(binding: CueBinding, source: EntityId, contacts: ContactView, key?: string): number;
  emitContactAt(
    binding: CueBinding,
    source: EntityId,
    contacts: ContactView,
    contactIndex: number,
    key?: string,
  ): void;
  cueIdAt(index: number): string;
  triggerAt(index: number): CueTrigger;
  sourceAt(index: number): EntityId;
  targetAt(index: number): EntityId | 0;
  keyAt(index: number): string;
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
  batchStarts: Uint32Array<ArrayBuffer>;
  batchCounts: Uint32Array<ArrayBuffer>;
}

function validateCueCoords(binding: CueBinding, key: string, px: number, py: number, pz: number, nx: number, ny: number, nz: number): void {
  if (binding.cueId.trim().length === 0) throw new RangeError(`Invalid CueBinding cueId: "${binding.cueId}"`);
  if (key.trim().length === 0) throw new RangeError(`Invalid Cue key: "${key}"`);
  if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
    throw new RangeError("Cue point must be finite");
  }
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
    throw new RangeError("Cue normal must be finite");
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
  s.batchStarts = growU32(s.batchStarts, next);
  s.batchCounts = growU32(s.batchCounts, next);
  s.cap = next;
}

function pushCue(
  s: CueStorage,
  binding: CueBinding,
  source: EntityId,
  target: EntityId | 0,
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  key: string,
  tick: number,
  batchStart: number,
  batchCount: number,
): void {
  if (s.count >= s.cap) growCueStorage(s);
  const idx = s.count;
  s.cueIds[idx] = binding.cueId;
  s.triggers[idx] = binding.trigger;
  s.sockets[idx] = binding.socket;
  s.keys[idx] = key;
  s.sources[idx] = source;
  s.targets[idx] = target;
  s.ticks[idx] = tick;
  s.pxArr[idx] = Object.is(px, -0) ? 0 : px;
  s.pyArr[idx] = Object.is(py, -0) ? 0 : py;
  s.pzArr[idx] = Object.is(pz, -0) ? 0 : pz;
  s.nxArr[idx] = Object.is(nx, -0) ? 0 : nx;
  s.nyArr[idx] = Object.is(ny, -0) ? 0 : ny;
  s.nzArr[idx] = Object.is(nz, -0) ? 0 : nz;
  s.batchStarts[idx] = batchStart;
  s.batchCounts[idx] = batchCount;
  s.count += 1;
}

function checkCueIndex(s: CueStorage, index: number): number {
  if (!Number.isInteger(index) || index < 0 || index >= s.count) {
    throw new RangeError(`CueQueue index out of bounds: ${String(index)} (count ${String(s.count)})`);
  }
  return index;
}

function readBatchTargets(s: CueStorage, index: number): EntityId[] {
  const start = s.batchStarts[index] ?? index;
  const len = s.batchCounts[index] ?? 0;
  const out: EntityId[] = [];
  for (let i = 0; i < len; i += 1) {
    const raw = s.targets[start + i] ?? 0;
    if (raw !== 0) out.push(entityId(raw));
  }
  return out;
}

function readPoint(s: CueStorage, i: number): Vec3 {
  return { x: s.pxArr[i] ?? 0, y: s.pyArr[i] ?? 0, z: s.pzArr[i] ?? 0 };
}

function readNormal(s: CueStorage, i: number): Vec3 {
  return { x: s.nxArr[i] ?? 0, y: s.nyArr[i] ?? 1, z: s.nzArr[i] ?? 0 };
}

function materializeCue(s: CueStorage, index: number): CueEmission {
  const i = checkCueIndex(s, index);
  const cueId = s.cueIds[i] ?? "";
  const trigger = s.triggers[i] ?? "on_event";
  const socket = s.sockets[i];
  const rawTarget = s.targets[i] ?? 0;
  const batchTargets = readBatchTargets(s, i);
  const payload = {
    source: entityId(s.sources[i] ?? 0),
    ...(rawTarget === 0 ? {} : { target: entityId(rawTarget) }),
    ...(batchTargets.length === 0 ? {} : { targets: batchTargets }),
    point: readPoint(s, i),
    normal: readNormal(s, i),
    key: s.keys[i] ?? "",
    tick: simTick(s.ticks[i] ?? 0),
  };
  return socket === undefined ? { cueId, trigger, payload } : { cueId, trigger, socket, payload };
}

export function makeCueQueue(getTick: () => number, initialCapacity = 64): CueQueue {
  const cap = Math.max(16, initialCapacity);
  const s: CueStorage = {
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
    batchStarts: new Uint32Array(cap),
    batchCounts: new Uint32Array(cap),
  };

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
      validateCueCoords(spec.binding, key, px, py, pz, nx, ny, nz);
      const target = spec.target ?? 0;
      pushCue(s, spec.binding, spec.source, target, px, py, pz, nx, ny, nz, key, getTick(), s.count, target === 0 ? 0 : 1);
    },
    emitContacts(binding: CueBinding, source: EntityId, contacts: ContactView, key = binding.key): number {
      if (binding.cueId.trim().length === 0) throw new RangeError(`Invalid CueBinding cueId: "${binding.cueId}"`);
      if (key.trim().length === 0) throw new RangeError(`Invalid Cue key: "${key}"`);
      const n = contacts.count;
      if (n === 0) return 0;
      const tick = getTick();
      const start = s.count;
      for (let i = 0; i < n; i += 1) {
        pushCue(
          s, binding, source, contacts.targetAt(i),
          contacts.pointX(i), contacts.pointY(i), contacts.pointZ(i),
          contacts.normalX(i), contacts.normalY(i), contacts.normalZ(i),
          key, tick, start, n,
        );
      }
      return n;
    },
    emitContactAt(binding: CueBinding, source: EntityId, contacts: ContactView, contactIndex: number, key = binding.key): void {
      if (binding.cueId.trim().length === 0) throw new RangeError(`Invalid CueBinding cueId: "${binding.cueId}"`);
      if (key.trim().length === 0) throw new RangeError(`Invalid Cue key: "${key}"`);
      pushCue(
        s, binding, source, contacts.targetAt(contactIndex),
        contacts.pointX(contactIndex), contacts.pointY(contactIndex), contacts.pointZ(contactIndex),
        contacts.normalX(contactIndex), contacts.normalY(contactIndex), contacts.normalZ(contactIndex),
        key, getTick(), s.count, 1,
      );
    },
    cueIdAt: (index) => s.cueIds[checkCueIndex(s, index)] ?? "",
    triggerAt: (index) => s.triggers[checkCueIndex(s, index)] ?? "on_event",
    sourceAt: (index) => entityId(s.sources[checkCueIndex(s, index)] ?? 0),
    targetAt(index): EntityId | 0 {
      const raw = s.targets[checkCueIndex(s, index)] ?? 0;
      return raw === 0 ? 0 : entityId(raw);
    },
    keyAt: (index) => s.keys[checkCueIndex(s, index)] ?? "",
    read: (index) => materializeCue(s, index),
    clear(): void {
      s.count = 0;
    },
  };
}
