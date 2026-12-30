// kairos/sim/columns — SoA column builders, branded DenseSlot, Component.define with per-column Schema.

import { Arbitrary, Schema, type JsonSchema } from "effect";
import { entityId, isEntityId, lit, type EntityId } from "../protocol/ids.ts";
import type { NumericTypedArray } from "../protocol/snapshot.ts";

export const COLUMN_KINDS = lit([
  "f32",
  "f64",
  "i32",
  "u32",
  "u16",
  "u8",
  "entity",
  "vec3",
  "bitset64",
  "tag",
  "sparse",
]);

export type ColumnKind = (typeof COLUMN_KINDS)[number];

export interface ColDef {
  readonly kind: ColumnKind;
  readonly name: string;
  readonly stride: number;
}

function col(kind: ColumnKind, name: string, stride: number): ColDef {
  if (name.trim().length === 0 || name !== name.trim()) {
    throw new RangeError(`Invalid column name: "${name}"`);
  }
  return { kind, name, stride };
}

export const Col = {
  f32: (name: string): ColDef => col("f32", name, 1),
  f64: (name: string): ColDef => col("f64", name, 1),
  i32: (name: string): ColDef => col("i32", name, 1),
  u32: (name: string): ColDef => col("u32", name, 1),
  u16: (name: string): ColDef => col("u16", name, 1),
  u8: (name: string): ColDef => col("u8", name, 1),
  entity: (name: string): ColDef => col("entity", name, 1),
  vec3: (name: string): ColDef => col("vec3", name, 3),
  bitset64: (name: string): ColDef => col("bitset64", name, 2),
  tag: (name: string): ColDef => col("tag", name, 1),
  sparse: (name: string): ColDef => col("sparse", name, 1),
};

declare const DenseSlotBrand: unique symbol;
export type DenseSlot = number & { readonly [DenseSlotBrand]: "DenseSlot" };

export function isDenseSlot(value: number): value is DenseSlot {
  return Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

export function denseSlot(value: number): DenseSlot {
  const normalized = Object.is(value, -0) ? 0 : value;
  if (!isDenseSlot(normalized)) {
    throw new RangeError(`Invalid DenseSlot: ${String(value)}`);
  }
  return normalized;
}

export interface ReadonlyNumericColumn {
  readonly kind: ColumnKind;
  readonly name: string;
  readonly stride: number;
  readonly length: number;
  get(slot: DenseSlot, lane?: number): number;
}

export interface WriteNumericColumn extends ReadonlyNumericColumn {
  set(slot: DenseSlot, value: number, lane?: number): void;
}

export interface ComponentDefHeader {
  readonly name: string;
  readonly columns: ReadonlyArray<ColDef>;
}

export interface ComponentDef extends ComponentDefHeader {
  readonly jsonSchema: JsonSchema.Document<"draft-2020-12">;
  readonly arbitrary: Arbitrary.Arbitrary<Readonly<Record<string, unknown>>>;
}

function fieldSchemaFor(def: ColDef): Schema.Top {
  switch (def.kind) {
    case "f32":
    case "f64":
      return Schema.Finite;
    case "vec3":
      return Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]);
    case "bitset64":
      return Schema.Tuple([Schema.Int, Schema.Int]);
    case "i32":
    case "u32":
    case "u16":
    case "u8":
    case "entity":
    case "tag":
    case "sparse":
      return Schema.Int;
  }
}

function buildComponentSchema(columns: ReadonlyArray<ColDef>): Schema.Struct<Record<string, Schema.Top>> {
  const fields: Record<string, Schema.Top> = {};
  for (const column of columns) {
    fields[column.name] = fieldSchemaFor(column);
  }
  return Schema.Struct(fields);
}

export const Component = {
  define(name: string, columns: ReadonlyArray<ColDef>): ComponentDef {
    if (name.trim().length === 0 || name !== name.trim()) {
      throw new RangeError(`Invalid component name: "${name}"`);
    }
    if (columns.length === 0) {
      throw new RangeError(`Component "${name}" requires at least one column`);
    }
    const seen = new Set<string>();
    for (const column of columns) {
      if (seen.has(column.name)) {
        throw new RangeError(`Duplicate column "${column.name}" on component "${name}"`);
      }
      seen.add(column.name);
    }

    let cachedSchema: Schema.Struct<Record<string, Schema.Top>> | undefined;
    let cachedJsonSchema: JsonSchema.Document<"draft-2020-12"> | undefined;
    let cachedArbitrary: Arbitrary.Arbitrary<Readonly<Record<string, unknown>>> | undefined;

    function getSchema(): Schema.Struct<Record<string, Schema.Top>> {
      if (cachedSchema === undefined) {
        cachedSchema = buildComponentSchema(columns);
      }
      return cachedSchema;
    }

    return {
      name,
      columns,
      get jsonSchema(): JsonSchema.Document<"draft-2020-12"> {
        if (cachedJsonSchema === undefined) {
          cachedJsonSchema = Schema.toJsonSchemaDocument(getSchema());
        }
        return cachedJsonSchema;
      },
      get arbitrary(): Arbitrary.Arbitrary<Readonly<Record<string, unknown>>> {
        if (cachedArbitrary === undefined) {
          cachedArbitrary = Arbitrary.schema(getSchema());
        }
        return cachedArbitrary;
      },
    };
  },
};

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

function cloneEmpty(source: NumericTypedArray, length: number): NumericTypedArray {
  if (source instanceof Float32Array) {
    return new Float32Array(length);
  }
  if (source instanceof Float64Array) {
    return new Float64Array(length);
  }
  if (source instanceof Int32Array) {
    return new Int32Array(length);
  }
  if (source instanceof Uint32Array) {
    return new Uint32Array(length);
  }
  if (source instanceof Uint16Array) {
    return new Uint16Array(length);
  }
  return new Uint8Array(length);
}

export function growTypedArray(source: NumericTypedArray, nextLength: number): NumericTypedArray {
  if (nextLength < source.length) {
    throw new RangeError(`Cannot shrink typed array from ${String(source.length)} to ${String(nextLength)}`);
  }
  const next = cloneEmpty(source, nextLength);
  next.set(source);
  return next;
}

export function columnIndex(slot: DenseSlot, stride: number, lane: number): number {
  if (!Number.isInteger(lane) || lane < 0 || lane >= stride) {
    throw new RangeError(`Invalid column lane: ${String(lane)} (stride ${String(stride)})`);
  }
  return slot * stride + lane;
}

function validateColumnValue(kind: ColumnKind, value: number): number {
  const normalized = Object.is(value, -0) ? 0 : value;
  if (!Number.isFinite(normalized)) {
    throw new RangeError(`Non-finite column write: ${String(value)}`);
  }
  switch (kind) {
    case "f32":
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

export interface LiveColumnBacking {
  readonly def: ColDef;
  data: NumericTypedArray;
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
      return backing.data[columnIndex(slot, stride, lane)] ?? 0;
    },
    set(slot: DenseSlot, value: number, lane = 0): void {
      const count = getCount();
      if (!isDenseSlot(slot) || slot >= count) {
        throw new RangeError(`DenseSlot out of bounds: ${String(slot)} (count ${String(count)})`);
      }
      const checked = validateColumnValue(kind, value);
      backing.data[columnIndex(slot, stride, lane)] = checked;
    },
  };
}

export function copySlot(
  data: NumericTypedArray,
  stride: number,
  fromSlot: DenseSlot,
  toSlot: DenseSlot,
): void {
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

export function readEntityColumn(data: NumericTypedArray, slot: DenseSlot): EntityId | 0 {
  const value = data[slot] ?? 0;
  return value === 0 ? 0 : entityId(value);
}
