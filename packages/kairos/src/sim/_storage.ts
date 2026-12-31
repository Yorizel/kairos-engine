// Internal SoA typed-array storage utilities (not exported publicly).

import { entityId, isEntityId } from "../protocol/ids.ts";
import type { NumericTypedArray } from "../protocol/snapshot.ts";
import {
  isDenseSlot,
  type ColDef,
  type ColumnKind,
  type DenseSlot,
  type WriteNumericColumn,
} from "./columns.ts";

export interface LiveColumnBacking {
  readonly def: ColDef;
  data: NumericTypedArray;
}

export function allocateTypedArray(kind: ColumnKind, length: number): NumericTypedArray {
  switch (kind) {
    case "f32":
      return new Float32Array(length);
    case "f64":
    case "vec3":
      return new Float64Array(length);
    case "i32":
      return new Int32Array(length);
    case "u32":
    case "entity":
    case "tag":
    case "bitset64":
      return new Uint32Array(length);
    case "u16":
      return new Uint16Array(length);
    case "u8":
    case "sparse":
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
    source instanceof Float32Array
      ? new Float32Array(nextLength)
      : source instanceof Float64Array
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

function validateColumnValue(kind: ColumnKind, value: number): number {
  const normalized = Object.is(value, -0) ? 0 : value;
  if (!Number.isFinite(normalized)) {
    throw new RangeError(`Non-finite column write: ${String(value)}`);
  }
  switch (kind) {
    case "f32":
      if (!Number.isFinite(Math.fround(normalized))) {
        throw new RangeError(`f32 column value overflow: ${String(value)}`);
      }
      return normalized;
    case "f64":
    case "vec3":
      return normalized;
    case "i32":
      if (!Number.isInteger(normalized) || normalized < -0x8000_0000 || normalized > 0x7fff_ffff) {
        throw new RangeError(`i32 column value out of range: ${String(value)}`);
      }
      return normalized;
    case "u32":
    case "tag":
    case "bitset64":
      if (!Number.isInteger(normalized) || normalized < 0 || normalized > 0xffff_ffff) {
        throw new RangeError(`${kind} column value out of range: ${String(value)}`);
      }
      return normalized;
    case "u16":
      if (!Number.isInteger(normalized) || normalized < 0 || normalized > 0xffff) {
        throw new RangeError(`u16 column value out of range: ${String(value)}`);
      }
      return normalized;
    case "u8":
    case "sparse":
      if (!Number.isInteger(normalized) || normalized < 0 || normalized > 0xff) {
        throw new RangeError(`${kind} column value out of range: ${String(value)}`);
      }
      return normalized;
    case "entity":
      if (normalized !== 0 && !isEntityId(normalized)) {
        throw new RangeError(`Invalid entity column value: ${String(value)}`);
      }
      return normalized === 0 ? 0 : entityId(normalized);
  }
}

export function makeLiveWriteColumn(
  backing: LiveColumnBacking,
  getCount: () => number,
): WriteNumericColumn {
  const { name, kind, stride } = backing.def;
  return {
    kind,
    name,
    stride,
    get length(): number {
      return getCount();
    },
    get(slot: DenseSlot, lane = 0): number {
      const count = getCount();
      if (!isDenseSlot(slot) || slot >= count) {
        throw new RangeError(`DenseSlot out of bounds: ${String(slot)} (count ${String(count)})`);
      }
      if (!Number.isInteger(lane) || lane < 0 || lane >= stride) {
        throw new RangeError(`Invalid column lane: ${String(lane)} (stride ${String(stride)})`);
      }
      return backing.data[slot * stride + lane] ?? 0;
    },
    set(slot: DenseSlot, value: number, lane = 0): void {
      const count = getCount();
      if (!isDenseSlot(slot) || slot >= count) {
        throw new RangeError(`DenseSlot out of bounds: ${String(slot)} (count ${String(count)})`);
      }
      if (!Number.isInteger(lane) || lane < 0 || lane >= stride) {
        throw new RangeError(`Invalid column lane: ${String(lane)} (stride ${String(stride)})`);
      }
      backing.data[slot * stride + lane] = validateColumnValue(kind, value);
    },
  };
}

export function copySlot(data: NumericTypedArray, stride: number, fromSlot: DenseSlot, toSlot: DenseSlot): void {
  const src = fromSlot * stride;
  const dst = toSlot * stride;
  for (let lane = 0; lane < stride; lane += 1) {
    data[dst + lane] = data[src + lane] ?? 0;
  }
}

export function clearSlot(data: NumericTypedArray, stride: number, slot: DenseSlot): void {
  const base = slot * stride;
  for (let lane = 0; lane < stride; lane += 1) {
    data[base + lane] = 0;
  }
}
