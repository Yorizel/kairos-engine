// kairos/sim/clock — SimClock (immutable fixedDt + seed), full-period Mulberry32 RngStream, auto-growing u32 WakeHeap.

import { isSimTick, nextTick, simTick, type SimTick } from "../protocol/ids.ts";
import { fnvMixF64, fnvMixString, fnvMixU32, fnvMixU53 } from "../protocol/snapshot.ts";
import { growF64, growU32 } from "./_storage.ts";

export interface RngStream {
  readonly name: string;
  readonly seed: number;
  nextU32(): number;
  nextFloat(): number;
  state(): number;
}

export interface WakeHeap {
  readonly size: number;
  schedule(id: number, tick: SimTick): void;
  drainDue(now: SimTick, outIds: Uint32Array): number;
  hashState(h: number, scratch: DataView): number;
}

export interface SimClock {
  readonly fixedDt: number;
  readonly seed: number;
  timeScale: number;
  readonly effectiveDt: number;
  readonly tick: SimTick;
  stream(name: string): RngStream;
  readonly wakes: WakeHeap;
  advance(): SimTick;
  hashState(h: number, scratch: DataView): number;
}

const MAX_U32 = 0xffff_ffff;

function mixSeed(seed: number, name: string): number {
  let h = seed >>> 0;
  for (let i = 0; i < name.length; i += 1) {
    h = Math.imul(h ^ name.charCodeAt(i), 0x01000193) >>> 0;
  }
  return h === 0 ? 0x9e3779b9 : h;
}

// True full-period (2^32) Mulberry32: state advances by Weyl constant 0x6d2b79f5; output mixes local copy!
function mixMulberry32(counter: number): number {
  let t = Math.imul(counter ^ (counter >>> 15), counter | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return (t ^ (t >>> 14)) >>> 0;
}

export function makeRngStream(name: string, seed: number): RngStream {
  if (name.trim().length === 0) throw new RangeError(`Invalid RngStream name: "${name}"`);
  if (!Number.isInteger(seed)) throw new RangeError(`Invalid RngStream seed: ${String(seed)}`);
  let state = mixSeed(seed >>> 0, name);
  return {
    name,
    seed: seed >>> 0,
    nextU32(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      return mixMulberry32(state);
    },
    nextFloat(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      return (mixMulberry32(state) >>> 8) / 0x1_000000;
    },
    state: () => state >>> 0,
  };
}

export function makeWakeHeap(initialCapacity: number): WakeHeap {
  if (!Number.isInteger(initialCapacity) || initialCapacity <= 0) {
    throw new RangeError(`Invalid WakeHeap capacity: ${String(initialCapacity)}`);
  }
  let cap = initialCapacity;
  let ids: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let ticks: Float64Array<ArrayBuffer> = new Float64Array(cap);
  let size = 0;

  function swap(i: number, j: number): void {
    const id = ids[i] ?? 0;
    const tick = ticks[i] ?? 0;
    ids[i] = ids[j] ?? 0;
    ticks[i] = ticks[j] ?? 0;
    ids[j] = id;
    ticks[j] = tick;
  }

  function less(i: number, j: number): boolean {
    const ti = ticks[i] ?? 0;
    const tj = ticks[j] ?? 0;
    return ti === tj ? (ids[i] ?? 0) < (ids[j] ?? 0) : ti < tj;
  }

  function siftUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!less(i, parent)) break;
      swap(i, parent);
      i = parent;
    }
  }

  function siftDown(index: number): void {
    let i = index;
    while (true) {
      const left = i * 2 + 1;
      const right = left + 1;
      let smallest = i;
      if (left < size && less(left, smallest)) smallest = left;
      if (right < size && less(right, smallest)) smallest = right;
      if (smallest === i) break;
      swap(i, smallest);
      i = smallest;
    }
  }

  return {
    get size(): number {
      return size;
    },
    schedule(id: number, tick: SimTick): void {
      if (!Number.isInteger(id) || id < 0 || id > MAX_U32) throw new RangeError(`Invalid wake id: ${String(id)}`);
      if (!isSimTick(tick)) throw new RangeError(`Invalid wake tick: ${String(tick)}`);
      if (size >= cap) {
        cap *= 2;
        ids = growU32(ids, cap);
        ticks = growF64(ticks, cap);
      }
      ids[size] = id;
      ticks[size] = tick;
      siftUp(size);
      size += 1;
    },
    drainDue(now: SimTick, outIds: Uint32Array): number {
      let written = 0;
      while (size > 0 && (ticks[0] ?? 0) <= now) {
        if (written >= outIds.length) throw new RangeError(`WakeHeap drain buffer too small: ${String(outIds.length)}`);
        outIds[written] = ids[0] ?? 0;
        written += 1;
        size -= 1;
        if (size > 0) {
          ids[0] = ids[size] ?? 0;
          ticks[0] = ticks[size] ?? 0;
          siftDown(0);
        }
      }
      return written;
    },
    hashState(h: number, scratch: DataView): number {
      let acc = fnvMixU32(h, size);
      if (size === 0) return acc;
      const order: number[] = [];
      for (let i = 0; i < size; i += 1) order.push(i);
      order.sort((a, b) => {
        const ta = ticks[a] ?? 0;
        const tb = ticks[b] ?? 0;
        return ta === tb ? (ids[a] ?? 0) - (ids[b] ?? 0) : ta - tb;
      });
      for (const idx of order) {
        acc = fnvMixU32(acc, ids[idx] ?? 0);
        acc = fnvMixF64(acc, ticks[idx] ?? 0, scratch);
      }
      return acc;
    },
  };
}

export interface SimClockOptions {
  readonly fixedDt: number;
  readonly seed: number;
  readonly wakeCapacity?: number;
}

export function makeSimClock(options: SimClockOptions): SimClock {
  if (!Number.isFinite(options.fixedDt) || options.fixedDt <= 0) {
    throw new RangeError(`Invalid fixedDt: ${String(options.fixedDt)}`);
  }
  if (!Number.isInteger(options.seed)) throw new RangeError(`Invalid SimClock seed: ${String(options.seed)}`);
  const normalizedSeed = options.seed >>> 0;
  const streams = new Map<string, RngStream>();
  const wakes = makeWakeHeap(options.wakeCapacity ?? 256);
  let tick = simTick(0);
  let scale = 1;

  return {
    fixedDt: options.fixedDt,
    seed: normalizedSeed,
    get timeScale(): number {
      return scale;
    },
    set timeScale(value: number) {
      if (!Number.isFinite(value) || value <= 0) throw new RangeError(`Invalid timeScale: ${String(value)}`);
      scale = value;
    },
    get effectiveDt(): number {
      return options.fixedDt * scale;
    },
    get tick(): SimTick {
      return tick;
    },
    stream(name: string): RngStream {
      const existing = streams.get(name);
      if (existing !== undefined) return existing;
      const created = makeRngStream(name, normalizedSeed);
      streams.set(name, created);
      return created;
    },
    wakes,
    advance(): SimTick {
      tick = nextTick(tick);
      return tick;
    },
    hashState(h: number, scratch: DataView): number {
      let acc = fnvMixU53(h, tick);
      acc = fnvMixU32(acc, normalizedSeed);
      acc = fnvMixF64(acc, options.fixedDt, scratch);
      acc = fnvMixF64(acc, scale, scratch);
      acc = wakes.hashState(acc, scratch);
      const names = Array.from(streams.keys()).toSorted();
      acc = fnvMixU32(acc, names.length);
      for (const name of names) {
        const s = streams.get(name);
        if (s !== undefined) {
          acc = fnvMixString(acc, name);
          acc = fnvMixU32(acc, s.state());
        }
      }
      return acc;
    },
  };
}
