// kairos/sim/clock — Deterministic SimClock and full-period Mulberry32 named RngStreams (with save/load for world.restore).

import { nextTick, simTick, type SimTick } from "../protocol/ids.ts";
import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixString, fnvMixU32, mixUnordered } from "../protocol/snapshot.ts";
import type { SavedClockState } from "../protocol/state.ts";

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
  save(): SavedClockState;
  load(saved: SavedClockState): void;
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

interface InternalRngStream extends RngStream {
  setState(next: number): void;
}

function makeRngStream(name: string, initialSeed: number): InternalRngStream {
  const rng = { state: initialSeed >>> 0 };
  return {
    name,
    state: () => rng.state,
    setState(next: number): void { rng.state = next >>> 0; },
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

  const time = { tick: simTick(0), seed: options.seed >>> 0 };
  const fixedDt = options.fixedDt;
  const streams = new Map<string, InternalRngStream>();

  return {
    get tick(): SimTick { return time.tick; },
    get fixedDt(): number { return fixedDt; },
    get seed(): number { return time.seed; },
    advance(): SimTick {
      time.tick = nextTick(time.tick, 1);
      return time.tick;
    },
    stream(name: string): RngStream {
      const existing = streams.get(name);
      if (existing !== undefined) return existing;
      const created = makeRngStream(name, deriveStreamSeed(time.seed, name));
      streams.set(name, created);
      return created;
    },
    save(): SavedClockState {
      const savedStreams: Array<readonly [string, number]> = [];
      for (const s of streams.values()) {
        if (s.state() !== deriveStreamSeed(time.seed, s.name)) savedStreams.push([s.name, s.state()]);
      }
      return { tick: time.tick, seed: time.seed, streams: savedStreams };
    },
    load(saved): void {
      time.tick = simTick(saved.tick);
      time.seed = saved.seed >>> 0;
      const incoming = new Map<string, number>(saved.streams);
      // Mutate existing stream handles in place (systems/closures may hold references!) and reset absent ones!
      for (const [name, s] of streams) {
        const nextSt = incoming.get(name);
        s.setState(nextSt === undefined ? deriveStreamSeed(time.seed, name) : nextSt);
      }
      for (const [name, nextSt] of incoming) {
        if (!streams.has(name)) streams.set(name, makeRngStream(name, nextSt));
      }
    },
    hashState(h: number, scratch: DataView): number {
      const base = fnvMixF64(fnvMixU32(fnvMixU32(h, time.tick), time.seed), fixedDt, scratch);
      const acc = { sum: 0, count: 0 };
      for (const s of streams.values()) {
        if (s.state() === deriveStreamSeed(time.seed, s.name)) continue;
        acc.count += 1;
        acc.sum = mixUnordered(acc.sum, fnvMixU32(fnvMixString(FNV_OFFSET_BASIS, s.name), s.state()));
      }
      return fnvMixU32(fnvMixU32(base, acc.count), acc.sum);
    },
  };
}
