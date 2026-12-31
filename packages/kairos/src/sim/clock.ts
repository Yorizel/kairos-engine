// kairos/sim/clock — Deterministic SimClock and full-period Mulberry32 named RngStreams (zero unused timeScale/WakeHeap bloat).

import { nextTick, simTick, type SimTick } from "../protocol/ids.ts";
import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixString, fnvMixU32, mixUnordered } from "../protocol/snapshot.ts";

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
  const a = Math.imul(state ^ (state >>> 15), state | 1);
  const b = a ^ (a + Math.imul(a ^ (a >>> 7), a | 61));
  return (b ^ (b >>> 14)) >>> 0;
}

function deriveStreamSeed(baseSeed: number, name: string): number {
  if (name.trim().length === 0) throw new RangeError("RngStream name must be non-empty");
  return mulberry32Step((fnvMixString(fnvMixU32(FNV_OFFSET_BASIS, baseSeed), name) + 0x6d2b79f5) >>> 0);
}

function makeRngStream(name: string, initialSeed: number): RngStream {
  const rng = { state: initialSeed >>> 0 };
  return {
    name,
    state: () => rng.state,
    nextU32(): number {
      rng.state = (rng.state + 0x6d2b79f5) >>> 0;
      return mulberry32Step(rng.state);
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

  const time = { tick: simTick(0) };
  const fixedDt = options.fixedDt;
  const seed = options.seed >>> 0;
  const streams = new Map<string, RngStream>();

  return {
    get tick(): SimTick {
      return time.tick;
    },
    get fixedDt(): number {
      return fixedDt;
    },
    get seed(): number {
      return seed;
    },
    advance(): SimTick {
      time.tick = nextTick(time.tick, 1);
      return time.tick;
    },
    stream(name: string): RngStream {
      const existing = streams.get(name);
      if (existing !== undefined) return existing;
      const created = makeRngStream(name, deriveStreamSeed(seed, name));
      streams.set(name, created);
      return created;
    },
    hashState(h: number, scratch: DataView): number {
      const acc = { sum: 0, used: 0 };
      for (const [name, stream] of streams) {
        // A stream that was only looked up has the same future as one never created.
        if (stream.state() === deriveStreamSeed(seed, name)) continue;
        acc.used += 1;
        acc.sum = mixUnordered(acc.sum, fnvMixU32(fnvMixString(FNV_OFFSET_BASIS, name), stream.state()));
      }
      return fnvMixU32(fnvMixU32(fnvMixF64(fnvMixU32(h, seed), fixedDt, scratch), acc.used), acc.sum);
    },
  };
}
