// ReadonlySnapshot — Non-owning SoA read view (never exposes raw `.buffer`) + streaming FNV-1a StateHash.

import { stateHash, type SimTick, type StateHash } from "./ids.ts";

export type NumericTypedArray =
  | Float32Array<ArrayBuffer>
  | Float64Array<ArrayBuffer>
  | Int32Array<ArrayBuffer>
  | Uint32Array<ArrayBuffer>
  | Uint16Array<ArrayBuffer>
  | Uint8Array<ArrayBuffer>;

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

export const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const U32_MOD = 0x1_0000_0000;
const QUIET_NAN_LO = 0x0000_0000;
const QUIET_NAN_HI = 0x7ff8_0000;

export function fnvMixByte(hash: number, byte: number): number {
  return Math.imul(hash ^ (byte & 0xff), FNV_PRIME) >>> 0;
}

export function fnvMixU32(hash: number, value: number): number {
  let h = fnvMixByte(hash, value & 0xff);
  h = fnvMixByte(h, (value >>> 8) & 0xff);
  h = fnvMixByte(h, (value >>> 16) & 0xff);
  return fnvMixByte(h, (value >>> 24) & 0xff);
}

export function fnvMixU53(hash: number, value: number): number {
  const h = fnvMixU32(hash, value % U32_MOD);
  return fnvMixU32(h, Math.floor(value / U32_MOD));
}

export function fnvMixString(hash: number, text: string): number {
  let h = fnvMixU32(hash, text.length);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h = fnvMixByte(h, code & 0xff);
    h = fnvMixByte(h, (code >>> 8) & 0xff);
  }
  return h;
}

export function fnvMixF64(hash: number, value: number, scratch: DataView): number {
  if (Number.isNaN(value)) {
    return fnvMixU32(fnvMixU32(hash, QUIET_NAN_LO), QUIET_NAN_HI);
  }
  const normalized = Object.is(value, -0) ? 0 : value;
  scratch.setFloat64(0, normalized, true);
  return fnvMixU32(fnvMixU32(hash, scratch.getUint32(0, true)), scratch.getUint32(4, true));
}

export function hashSnapshotViews(
  tick: SimTick,
  entityCount: number,
  entities: ReadonlyNumericView,
  columns: Readonly<Record<string, ReadonlyNumericView>>,
  extraHash = FNV_OFFSET_BASIS,
): StateHash {
  if (!Number.isInteger(entityCount) || entityCount < 0 || entityCount > entities.length) {
    throw new RangeError(
      `Invalid entityCount: ${String(entityCount)} (entities length ${String(entities.length)})`,
    );
  }

  const f64Scratch = new DataView(new ArrayBuffer(8));
  let h = fnvMixU32(FNV_OFFSET_BASIS, extraHash >>> 0);
  h = fnvMixU53(h, tick);
  h = fnvMixU32(h, entityCount);

  for (let i = 0; i < entityCount; i += 1) {
    h = fnvMixU32(h, entities.get(i) >>> 0);
  }

  const names = Object.keys(columns).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const view = columns[name];
    if (view === undefined) continue;
    h = fnvMixString(h, name);
    h = fnvMixU32(h, view.length);
    for (let i = 0; i < view.length; i += 1) {
      h = fnvMixF64(h, view.get(i), f64Scratch);
    }
  }

  return stateHash(h);
}
