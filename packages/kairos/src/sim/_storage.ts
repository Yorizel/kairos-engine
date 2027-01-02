// Internal SoA typed-array storage utilities (not exported publicly).

import { entityId, isEntityId } from "../protocol/ids.ts";
import type { NumericTypedArray } from "../protocol/snapshot.ts";
import type {
  ColumnKind,
  DenseSlot,
  FieldHandle,
  ReadonlyNumericColumn,
  WriteNumericColumn,
} from "../protocol/columns.ts";

export interface LiveColumnBacking {
  readonly field: FieldHandle;
  data: NumericTypedArray;
}

export interface CountSource {
  readonly count: number;
}

export function allocateTypedArray(kind: ColumnKind, length: number): NumericTypedArray {
  switch (kind) {
    case "f64":
      return new Float64Array(length);
    case "i32":
      return new Int32Array(length);
    case "u32":
    case "entity":
      return new Uint32Array(length);
    case "u16":
      return new Uint16Array(length);
    case "u8":
      return new Uint8Array(length);
  }
}

export function growF64(source: Float64Array<ArrayBuffer>, nextLength: number): Float64Array<ArrayBuffer> {
  const out = new Float64Array(nextLength);
  out.set(source);
  return out;
}

export function growU32(source: Uint32Array<ArrayBuffer>, nextLength: number): Uint32Array<ArrayBuffer> {
  const out = new Uint32Array(nextLength);
  out.set(source);
  return out;
}

export function growI32(source: Int32Array<ArrayBuffer>, nextLength: number): Int32Array<ArrayBuffer> {
  const out = new Int32Array(nextLength);
  out.set(source);
  return out;
}

export function growNumericArray(source: NumericTypedArray, nextLength: number): NumericTypedArray {
  if (nextLength < source.length) {
    throw new RangeError(`Cannot shrink typed array from ${String(source.length)} to ${String(nextLength)}`);
  }
  const out =
    source instanceof Float64Array
      ? new Float64Array(nextLength)
      : source instanceof Int32Array
        ? new Int32Array(nextLength)
        : source instanceof Uint32Array
          ? new Uint32Array(nextLength)
          : source instanceof Uint16Array
            ? new Uint16Array(nextLength)
            : new Uint8Array(nextLength);
  out.set(source);
  return out;
}

function checkIntRange(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} column value out of range: ${String(value)}`);
  }
  return value;
}

function checkEntityValue(n: number, raw: number): number {
  if (n !== 0 && !isEntityId(n)) throw new RangeError(`Invalid entity column value: ${String(raw)}`);
  return n === 0 ? 0 : entityId(n);
}

export function validateColumnValue(kind: ColumnKind, value: number): number {
  const n = value === 0 ? 0 : value;
  if (!Number.isFinite(n)) throw new RangeError(`Non-finite column write: ${String(value)}`);
  switch (kind) {
    case "f64":
      return n;
    case "i32":
      return checkIntRange(n, -0x8000_0000, 0x7fff_ffff, "i32");
    case "u32":
      return checkIntRange(n, 0, 0xffff_ffff, "u32");
    case "u16":
      return checkIntRange(n, 0, 0xffff, "u16");
    case "u8":
      return checkIntRange(n, 0, 0xff, "u8");
    case "entity":
      return checkEntityValue(n, value);
  }
}

export class LiveReadColumn implements ReadonlyNumericColumn {
  readonly kind: ColumnKind;
  readonly key: string;
  protected readonly backing: LiveColumnBacking;
  protected readonly source: CountSource;

  constructor(backing: LiveColumnBacking, source: CountSource) {
    this.backing = backing;
    this.source = source;
    this.kind = backing.field.kind;
    this.key = backing.field.key;
  }

  get length(): number {
    return this.source.count;
  }

  get(slot: DenseSlot): number {
    const count = this.source.count;
    if ((slot >>> 0) !== slot || slot >= count) {
      throw new RangeError(`DenseSlot out of bounds: ${String(slot)} (count ${String(count)})`);
    }
    return this.backing.data[slot] ?? 0;
  }
}

export class LiveWriteColumn extends LiveReadColumn implements WriteNumericColumn {
  set(slot: DenseSlot, value: number): void {
    const count = this.source.count;
    if ((slot >>> 0) !== slot || slot >= count) {
      throw new RangeError(`DenseSlot out of bounds: ${String(slot)} (count ${String(count)})`);
    }
    const kind = this.kind;
    this.backing.data[slot] =
      kind === "f64" && Number.isFinite(value)
        ? (value === 0 ? 0 : value)
        : validateColumnValue(kind, value);
  }
}

export function copySlot(data: NumericTypedArray, fromSlot: DenseSlot, toSlot: DenseSlot): void {
  data[toSlot] = data[fromSlot] ?? 0;
}

export function saturateColumnValue(kind: ColumnKind, raw: number): number {
  const n = Object.is(raw, -0) ? 0 : raw;
  switch (kind) {
    case "f64":
      return Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, n));
    case "u8":
      return Math.max(0, Math.min(0xff, Math.round(n)));
    case "u16":
      return Math.max(0, Math.min(0xffff, Math.round(n)));
    case "u32":
    case "entity":
      return Math.max(0, Math.min(0xffff_ffff, Math.round(n)));
    case "i32":
      return Math.max(-0x8000_0000, Math.min(0x7fff_ffff, Math.round(n)));
  }
}

export function clearSlot(data: NumericTypedArray, slot: DenseSlot): void {
  data[slot] = 0;
}
