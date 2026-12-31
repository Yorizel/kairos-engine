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

/** Live view of the World, valid until it next changes. `stateHash` is computed on first read, so read it before mutating. */
export interface ReadonlySnapshot {
  readonly tick: SimTick;
  readonly stateHash: StateHash;
  readonly entityCount: number;
  readonly entities: ReadonlyNumericView;
  readonly columns: Readonly<Record<string, ReadonlyNumericView>>;
}

class NumericView implements ReadonlyNumericView {
  readonly length: number;
  readonly byteLength: number;
  private readonly source: NumericTypedArray;

  constructor(source: NumericTypedArray, count: number) {
    this.source = source;
    this.length = count;
    this.byteLength = count * source.BYTES_PER_ELEMENT;
  }

  get(index: number): number {
    if ((index >>> 0) !== index || index >= this.length) {
      throw new RangeError(`ReadonlyNumericView index out of bounds: ${String(index)} (length ${String(this.length)})`);
    }
    return this.source[index] ?? 0;
  }
}

export function readonlyNumericView(source: NumericTypedArray, count = source.length): ReadonlyNumericView {
  if (!Number.isInteger(count) || count < 0 || count > source.length) {
    throw new RangeError(`Invalid ReadonlyNumericView count: ${String(count)} (source length ${String(source.length)})`);
  }
  return new NumericView(source, count);
}

export const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const FNV_PRIME_2 = Math.imul(FNV_PRIME, FNV_PRIME) >>> 0;
const FNV_PRIME_4 = Math.imul(FNV_PRIME_2, FNV_PRIME_2) >>> 0;
const FNV_PRIME_8 = Math.imul(FNV_PRIME_4, FNV_PRIME_4) >>> 0;
const U32_MOD = 0x1_0000_0000;
const QUIET_NAN_LO = 0x0000_0000;
const QUIET_NAN_HI = 0x7ff8_0000;

export function fnvMixU32(hash: number, value: number): number {
  const b0 = Math.imul(hash ^ (value & 0xff), FNV_PRIME);
  const b1 = Math.imul(b0 ^ ((value >>> 8) & 0xff), FNV_PRIME);
  const b2 = Math.imul(b1 ^ ((value >>> 16) & 0xff), FNV_PRIME);
  return Math.imul(b2 ^ ((value >>> 24) & 0xff), FNV_PRIME) >>> 0;
}

export function fnvMixU53(hash: number, value: number): number {
  const h = fnvMixU32(hash, value % U32_MOD);
  return fnvMixU32(h, Math.floor(value / U32_MOD));
}

export function fnvMixString(hash: number, text: string): number {
  // Loop state lives in the header: JSC does not scalar-replace an accumulator object here.
  for (let i = 0, h = fnvMixU32(hash, text.length); ; i += 1) {
    if (i === text.length) return h >>> 0;
    const code = text.charCodeAt(i);
    h = Math.imul(Math.imul(h ^ (code & 0xff), FNV_PRIME) ^ (code >>> 8), FNV_PRIME);
  }
}

export function fnvMixStrings(hash: number, list: ReadonlyArray<string>): number {
  return list.reduce(fnvMixString, fnvMixU32(hash, list.length));
}

export function fnvMixF64(hash: number, value: number, scratch: DataView): number {
  if (value === 0) return Math.imul(hash, FNV_PRIME_8) >>> 0;
  if (Number.isNaN(value)) return fnvMixU32(fnvMixU32(hash, QUIET_NAN_LO), QUIET_NAN_HI);
  scratch.setFloat64(0, value, true);
  return fnvMixU32(fnvMixU32(hash, scratch.getUint32(0, true)), scratch.getUint32(4, true));
}

/** Order-independent combine for pools with no canonical order: avalanches each item (murmur3 fmix32), then sums. */
export function mixUnordered(sum: number, itemHash: number): number {
  const a = Math.imul(itemHash ^ (itemHash >>> 16), 0x85eb_ca6b);
  const b = Math.imul(a ^ (a >>> 13), 0xc2b2_ae35);
  return (sum + ((b ^ (b >>> 16)) >>> 0)) >>> 0;
}

function fnvMixColumn(hash: number, col: ColumnHashEntry, scratch: DataView): number {
  for (let i = 0, h = fnvMixU32(fnvMixString(hash, col.name), col.length); ; i += 1) {
    if (i === col.length) return h;
    h = fnvMixF64(h, col.data[i] ?? 0, scratch);
  }
}

function fnvMixEntities(hash: number, entities: Uint32Array, count: number): number {
  for (let i = 0, h = fnvMixU32(hash, count); ; i += 1) {
    if (i === count) return h;
    h = fnvMixU32(h, entities[i] ?? 0);
  }
}

export interface ColumnHashEntry {
  readonly name: string;
  readonly data: NumericTypedArray;
  readonly length: number;
}

export function hashSnapshotColumns(
  tick: SimTick,
  entityCount: number,
  entities: Uint32Array,
  columns: ReadonlyArray<ColumnHashEntry>,
  extraHash = FNV_OFFSET_BASIS,
): StateHash {
  if (!Number.isInteger(entityCount) || entityCount < 0 || entityCount > entities.length) {
    throw new RangeError(
      `Invalid entityCount: ${String(entityCount)} (entities length ${String(entities.length)})`,
    );
  }

  const scratch = new DataView(new ArrayBuffer(8));
  const head = fnvMixU53(fnvMixU32(FNV_OFFSET_BASIS, extraHash >>> 0), tick);
  const ordered = columns.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return stateHash(ordered.reduce((acc, col) => fnvMixColumn(acc, col, scratch), fnvMixEntities(head, entities, entityCount)));
}
