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

interface CueEntryInput {
  readonly binding: CueBinding;
  readonly source: EntityId;
  readonly target: EntityId | 0;
  readonly px: number;
  readonly py: number;
  readonly pz: number;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly key: string;
  readonly tick: number;
  readonly batchStart: number;
  readonly batchCount: number;
}

function validateCueEntry(e: CueEntryInput): void {
  if (e.binding.cueId.trim().length === 0) throw new RangeError(`Invalid CueBinding cueId: "${e.binding.cueId}"`);
  if (e.key.trim().length === 0) throw new RangeError(`Invalid Cue key: "${e.key}"`);
  if (!Number.isFinite(e.px) || !Number.isFinite(e.py) || !Number.isFinite(e.pz)) {
    throw new RangeError("Cue point must be finite");
  }
  if (!Number.isFinite(e.nx) || !Number.isFinite(e.ny) || !Number.isFinite(e.nz)) {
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

function pushCue(s: CueStorage, e: CueEntryInput): void {
  if (s.count >= s.cap) growCueStorage(s);
  const idx = s.count;
  s.cueIds[idx] = e.binding.cueId;
  s.triggers[idx] = e.binding.trigger;
  s.sockets[idx] = e.binding.socket;
  s.keys[idx] = e.key;
  s.sources[idx] = e.source;
  s.targets[idx] = e.target;
  s.ticks[idx] = e.tick;
  s.pxArr[idx] = Object.is(e.px, -0) ? 0 : e.px;
  s.pyArr[idx] = Object.is(e.py, -0) ? 0 : e.py;
  s.pzArr[idx] = Object.is(e.pz, -0) ? 0 : e.pz;
  s.nxArr[idx] = Object.is(e.nx, -0) ? 0 : e.nx;
  s.nyArr[idx] = Object.is(e.ny, -0) ? 0 : e.ny;
  s.nzArr[idx] = Object.is(e.nz, -0) ? 0 : e.nz;
  s.batchStarts[idx] = e.batchStart;
  s.batchCounts[idx] = e.batchCount;
  s.count += 1;
}

function checkCueIndex(s: CueStorage, index: number): number {
  if (!Number.isInteger(index) || index < 0 || index >= s.count) {
    throw new RangeError(`CueQueue index out of bounds: ${String(index)} (count ${String(s.count)})`);
  }
  return index;
}

function collectBatchTargets(s: CueStorage, i: number): EntityId[] {
  const start = s.batchStarts[i] ?? i;
  const len = s.batchCounts[i] ?? 0;
  const out: EntityId[] = [];
  for (let k = 0; k < len; k += 1) {
    const raw = s.targets[start + k] ?? 0;
    if (raw !== 0) out.push(entityId(raw));
  }
  return out;
}

function readVec3(xs: Float64Array, ys: Float64Array, zs: Float64Array, i: number, defY: number): Vec3 {
  return { x: xs[i] ?? 0, y: ys[i] ?? defY, z: zs[i] ?? 0 };
}

function materializeCue(s: CueStorage, index: number): CueEmission {
  const i = checkCueIndex(s, index);
  const rawTarget = s.targets[i] ?? 0;
  const batchTargets = collectBatchTargets(s, i);
  const payload = {
    source: entityId(s.sources[i] ?? 0),
    ...(rawTarget === 0 ? {} : { target: entityId(rawTarget) }),
    ...(batchTargets.length === 0 ? {} : { targets: batchTargets }),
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
    batchStarts: new Uint32Array(cap),
    batchCounts: new Uint32Array(cap),
  };
}

function pushContactEntry(
  s: CueStorage,
  binding: CueBinding,
  source: EntityId,
  contacts: ContactView,
  opts: { readonly index: number; readonly key: string; readonly tick: number; readonly start: number; readonly batchCount: number },
): void {
  pushCue(s, {
    binding,
    source,
    target: contacts.targetAt(opts.index),
    px: contacts.pointX(opts.index),
    py: contacts.pointY(opts.index),
    pz: contacts.pointZ(opts.index),
    nx: contacts.normalX(opts.index),
    ny: contacts.normalY(opts.index),
    nz: contacts.normalZ(opts.index),
    key: opts.key,
    tick: opts.tick,
    batchStart: opts.start,
    batchCount: opts.batchCount,
  });
}

export function makeCueQueue(getTick: () => number, initialCapacity = 64): CueQueue {
  const s = makeEmptyCueStorage(Math.max(16, initialCapacity));

  return {
    get count(): number {
      return s.count;
    },
    emit(spec: CueEmitSpec): void {
      const target = spec.target ?? 0;
      const entry: CueEntryInput = {
        binding: spec.binding,
        source: spec.source,
        target,
        px: spec.point === undefined ? 0 : spec.point.x,
        py: spec.point === undefined ? 0 : spec.point.y,
        pz: spec.point === undefined ? 0 : spec.point.z,
        nx: spec.normal === undefined ? 0 : spec.normal.x,
        ny: spec.normal === undefined ? 1 : spec.normal.y,
        nz: spec.normal === undefined ? 0 : spec.normal.z,
        key: spec.key ?? spec.binding.key,
        tick: getTick(),
        batchStart: s.count,
        batchCount: target === 0 ? 0 : 1,
      };
      validateCueEntry(entry);
      pushCue(s, entry);
    },
    emitContacts(binding, source, contacts, key = binding.key): number {
      if (binding.cueId.trim().length === 0) throw new RangeError(`Invalid CueBinding cueId: "${binding.cueId}"`);
      if (key.trim().length === 0) throw new RangeError(`Invalid Cue key: "${key}"`);
      const n = contacts.count;
      if (n === 0) return 0;
      const tick = getTick();
      const start = s.count;
      for (let i = 0; i < n; i += 1) pushContactEntry(s, binding, source, contacts, { index: i, key, tick, start, batchCount: n });
      return n;
    },
    emitContactAt(binding, source, contacts, contactIndex, key = binding.key): void {
      if (binding.cueId.trim().length === 0) throw new RangeError(`Invalid CueBinding cueId: "${binding.cueId}"`);
      if (key.trim().length === 0) throw new RangeError(`Invalid Cue key: "${key}"`);
      pushContactEntry(s, binding, source, contacts, { index: contactIndex, key, tick: getTick(), start: s.count, batchCount: 1 });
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
