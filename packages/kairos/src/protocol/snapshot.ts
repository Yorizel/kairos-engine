// ReadonlySnapshot — Non-owning SoA read view (never exposes raw `.buffer`) + deterministic FNV-1a StateHash.

import { stateHash, type SimTick, type StateHash } from "./ids.ts";

export type NumericTypedArray =
  | Float32Array
  | Float64Array
  | Int32Array
  | Uint32Array
  | Uint16Array
  | Uint8Array;

export interface ReadonlyNumericView {
  readonly length: number;
  readonly byteLength: number;
  get(index: number): number;
}

export interface ReadonlySnapshot {
  readonly tick: SimTick;
  readonly stateHash: StateHash;
  readonly entityCount: number;
  readonly entities: ReadonlyNumericView;
  readonly columns: Readonly<Record<string, ReadonlyNumericView>>;
}

export function readonlyNumericView(source: NumericTypedArray, count = source.length): ReadonlyNumericView {
  if (!Number.isInteger(count) || count < 0 || count > source.length) {
    throw new RangeError(`Invalid ReadonlyNumericView count: ${String(count)} (source length ${String(source.length)})`);
  }
  const byteLength = count * source.BYTES_PER_ELEMENT;
  return {
    length: count,
    byteLength,
    get(index: number): number {
      if (!Number.isInteger(index) || index < 0 || index >= count) {
        throw new RangeError(`ReadonlyNumericView index out of bounds: ${String(index)} (length ${String(count)})`);
      }
      return source[index] ?? 0;
    },
  };
}

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const U32_MOD = 0x1_0000_0000;
const QUIET_NAN_LO = 0x0000_0000;
const QUIET_NAN_HI = 0x7ff8_0000;

function fnvMixByte(hash: number, byte: number): number {
  return Math.imul(hash ^ (byte & 0xff), FNV_PRIME) >>> 0;
}

function fnvMixU32(hash: number, value: number): number {
  let h = fnvMixByte(hash, value & 0xff);
  h = fnvMixByte(h, (value >>> 8) & 0xff);
  h = fnvMixByte(h, (value >>> 16) & 0xff);
  return fnvMixByte(h, (value >>> 24) & 0xff);
}

function fnvMixString(hash: number, text: string): number {
  let h = fnvMixU32(hash, text.length);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h = fnvMixByte(h, code & 0xff);
    h = fnvMixByte(h, (code >>> 8) & 0xff);
  }
  return h;
}

export function hashSnapshotViews(
  tick: SimTick,
  entityCount: number,
  entities: ReadonlyNumericView,
  columns: Readonly<Record<string, ReadonlyNumericView>>,
): StateHash {
  if (!Number.isInteger(entityCount) || entityCount < 0 || entityCount > entities.length) {
    throw new RangeError(
      `Invalid entityCount: ${String(entityCount)} (entities length ${String(entities.length)})`,
    );
  }

  const f64Scratch = new DataView(new ArrayBuffer(8));
  let h = FNV_OFFSET_BASIS;
  const tickLo = tick % U32_MOD;
  const tickHi = Math.floor(tick / U32_MOD);
  h = fnvMixU32(h, tickLo);
  h = fnvMixU32(h, tickHi);
  h = fnvMixU32(h, entityCount);

  for (let i = 0; i < entityCount; i += 1) {
    h = fnvMixU32(h, entities.get(i) >>> 0);
  }

  const names = Object.keys(columns).sort();
  for (const name of names) {
    const view = columns[name];
    if (view === undefined) {
      continue;
    }
    h = fnvMixString(h, name);
    h = fnvMixU32(h, view.length);
    for (let i = 0; i < view.length; i += 1) {
      const value = view.get(i);
      if (Number.isNaN(value)) {
        h = fnvMixU32(h, QUIET_NAN_LO);
        h = fnvMixU32(h, QUIET_NAN_HI);
      } else {
        const normalized = Object.is(value, -0) ? 0 : value;
        f64Scratch.setFloat64(0, normalized, true);
        h = fnvMixU32(h, f64Scratch.getUint32(0, true));
        h = fnvMixU32(h, f64Scratch.getUint32(4, true));
      }
    }
  }

  return stateHash(h);
}
