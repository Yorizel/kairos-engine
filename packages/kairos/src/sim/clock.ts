// kairos/sim/clock — Deterministic SimClock and full-period Mulberry32 named RngStreams (zero unused timeScale/WakeHeap bloat).

import { nextTick, simTick, type SimTick } from "../protocol/ids.ts";
import { fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";

export interface RngStream {
  readonly name: string;
  state(): number;
  nextU32(): number;
  nextFloat(): number;
  nextRange(min: number, max: number): number;
}

export interface SimClockOptions {
  readonly fixedDt: number;
  readonly seed: number;
}

export interface SimClock {
  readonly tick: SimTick;
  readonly fixedDt: number;
  readonly seed: number;
  advance(): SimTick;
  stream(name: string): RngStream;
  hashState(h: number, scratch: DataView): number;
}

function mulberry32Step(state: number): number {
  let t = state >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return (t ^ (t >>> 14)) >>> 0;
}

export function deriveStreamSeed(baseSeed: number, name: string): number {
  if (name.trim().length === 0) throw new RangeError("RngStream name must be non-empty");
  let h = (0x811c9dc5 ^ (baseSeed >>> 0)) >>> 0;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    h = Math.imul(h ^ (code & 0xff), 0x01000193) >>> 0;
    h = Math.imul(h ^ ((code >>> 8) & 0xff), 0x01000193) >>> 0;
  }
  return mulberry32Step((h + 0x6d2b79f5) >>> 0);
}

export function makeRngStream(name: string, initialSeed: number): RngStream {
  let state = initialSeed >>> 0;
  return {
    name,
    state: () => state,
    nextU32(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      return mulberry32Step(state);
    },
    nextFloat(): number {
      return this.nextU32() / 0x1_0000_0000;
    },
    nextRange(min: number, max: number): number {
      if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) {
        throw new RangeError(`Invalid nextRange(${String(min)}, ${String(max)})`);
      }
      return min + (max - min) * this.nextFloat();
    },
  };
}

export function makeSimClock(options: SimClockOptions): SimClock {
  if (!Number.isFinite(options.fixedDt) || options.fixedDt <= 0) {
    throw new RangeError(`Invalid fixedDt: ${String(options.fixedDt)}`);
  }
  if (!Number.isInteger(options.seed)) throw new RangeError(`Invalid seed: ${String(options.seed)}`);

  let currentTick = simTick(0);
  const fixedDt = options.fixedDt;
  const seed = options.seed >>> 0;
  const streams = new Map<string, RngStream>();

  return {
    get tick(): SimTick {
      return currentTick;
    },
    get fixedDt(): number {
      return fixedDt;
    },
    get seed(): number {
      return seed;
    },
    advance(): SimTick {
      currentTick = nextTick(currentTick, 1);
      return currentTick;
    },
    stream(name: string): RngStream {
      const existing = streams.get(name);
      if (existing !== undefined) return existing;
      const created = makeRngStream(name, deriveStreamSeed(seed, name));
      streams.set(name, created);
      return created;
    },
    hashState(h: number, scratch: DataView): number {
      let acc = fnvMixF64(fnvMixU32(h, seed), fixedDt, scratch);
      const names = Array.from(streams.keys()).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      acc = fnvMixU32(acc, names.length);
      for (const name of names) {
        const s = streams.get(name);
        if (s === undefined) continue;
        acc = fnvMixU32(fnvMixString(acc, name), s.state());
      }
      return acc;
    },
  };
}
