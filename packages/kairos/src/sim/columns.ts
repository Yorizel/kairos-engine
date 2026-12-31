// kairos/sim/columns — Public SoA column builders, branded DenseSlot, Component.define with bounded Schemas.

import { Arbitrary, Schema, type JsonSchema } from "effect";
import { lit } from "../protocol/ids.ts";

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

export interface ComponentDef {
  readonly name: string;
  readonly columns: ReadonlyArray<ColDef>;
  readonly jsonSchema: JsonSchema.Document<"draft-2020-12">;
  readonly arbitrary: Arbitrary.Arbitrary<Readonly<Record<string, unknown>>>;
}

const F32_MAX = 3.4028234e38;
const F32_SCHEMA = Schema.Finite.check(Schema.isBetween({ minimum: -F32_MAX, maximum: F32_MAX }));
const U8_SCHEMA = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xff }));
const U16_SCHEMA = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff }));
const U32_SCHEMA = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff_ffff }));
const I32_SCHEMA = Schema.Int.check(Schema.isInt32());

function fieldSchemaFor(def: ColDef): Schema.Top {
  switch (def.kind) {
    case "f32":
      return F32_SCHEMA;
    case "f64":
      return Schema.Finite;
    case "vec3":
      return Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]);
    case "bitset64":
      return Schema.Tuple([U32_SCHEMA, U32_SCHEMA]);
    case "i32":
      return I32_SCHEMA;
    case "u32":
    case "entity":
    case "tag":
      return U32_SCHEMA;
    case "u16":
      return U16_SCHEMA;
    case "u8":
    case "sparse":
      return U8_SCHEMA;
  }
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
        const fields: Record<string, Schema.Top> = {};
        for (const column of columns) {
          fields[column.name] = fieldSchemaFor(column);
        }
        cachedSchema = Schema.Struct(fields);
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
