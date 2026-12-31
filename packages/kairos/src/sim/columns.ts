// kairos/sim/columns — Typed SoA columns (8 pure numeric kinds), FieldHandle<Key>, Component.define, and built-in Transform.

import { lit } from "../protocol/ids.ts";

const COLUMN_KINDS = lit(["f32", "f64", "i32", "u32", "u16", "u8", "entity", "vec3"]);
export type ColumnKind = (typeof COLUMN_KINDS)[number];

export interface ColKindSpec<K extends ColumnKind = ColumnKind> {
  readonly kind: K;
  readonly stride: number;
}

export const Col = {
  f32: lit({ kind: "f32", stride: 1 }),
  f64: lit({ kind: "f64", stride: 1 }),
  i32: lit({ kind: "i32", stride: 1 }),
  u32: lit({ kind: "u32", stride: 1 }),
  u16: lit({ kind: "u16", stride: 1 }),
  u8: lit({ kind: "u8", stride: 1 }),
  entity: lit({ kind: "entity", stride: 1 }),
  vec3: lit({ kind: "vec3", stride: 3 }),
};

export interface FieldHandle<Key extends string = string> {
  readonly key: Key;
  readonly component: string;
  readonly field: string;
  readonly kind: ColumnKind;
  readonly stride: number;
}

export type AnyComponentDef = {
  readonly name: string;
  readonly fieldList: ReadonlyArray<FieldHandle>;
};

export type ComponentShape = Readonly<Record<string, ColKindSpec>>;

export type ComponentFields<Name extends string, Shape extends ComponentShape> = {
  readonly [F in keyof Shape & string]: FieldHandle<`${Name}.${F}`>;
};

export interface ComponentDef<Name extends string = string, Shape extends ComponentShape = ComponentShape>
  extends AnyComponentDef {
  readonly name: Name;
  readonly fields: ComponentFields<Name, Shape>;
  readonly fieldList: ReadonlyArray<FieldHandle>;
}

declare const DenseSlotBrand: unique symbol;
export type DenseSlot = number & { readonly [DenseSlotBrand]: "DenseSlot" };

function isDenseSlot(value: number): value is DenseSlot {
  return (value >>> 0) === value;
}

export function denseSlot(value: number): DenseSlot {
  const normalized = value === 0 ? 0 : value;
  if (!isDenseSlot(normalized)) throw new RangeError(`Invalid DenseSlot: ${String(value)}`);
  return normalized;
}

export interface ReadonlyNumericColumn {
  readonly kind: ColumnKind;
  readonly key: string;
  readonly stride: number;
  readonly length: number;
  get(slot: DenseSlot, lane?: number): number;
}

export interface WriteNumericColumn extends ReadonlyNumericColumn {
  set(slot: DenseSlot, value: number, lane?: number): void;
}

function isComponentFields<Name extends string, Shape extends ComponentShape>(
  obj: Readonly<Record<string, FieldHandle>>,
  name: Name,
  shape: Shape,
): obj is ComponentFields<Name, Shape> {
  for (const field of Object.keys(shape)) {
    const h = obj[field];
    if (h === undefined || h.key !== `${name}.${field}`) return false;
  }
  return true;
}

function buildFields<Name extends string, Shape extends ComponentShape>(
  name: Name,
  shape: Shape,
): { readonly fields: ComponentFields<Name, Shape>; readonly fieldList: FieldHandle[] } {
  const fields: Record<string, FieldHandle> = {};
  const fieldList: FieldHandle[] = [];
  for (const [field, spec] of Object.entries(shape)) {
    if (field.trim().length === 0 || field !== field.trim()) {
      throw new RangeError(`Invalid field name "${field}" on component "${name}"`);
    }
    const handle: FieldHandle = {
      key: `${name}.${field}`,
      component: name,
      field,
      kind: spec.kind,
      stride: spec.stride,
    };
    fields[field] = handle;
    fieldList.push(handle);
  }
  if (fieldList.length === 0) throw new RangeError(`Component "${name}" requires at least one field`);
  if (!isComponentFields(fields, name, shape)) {
    throw new RangeError(`Failed to construct fields for component "${name}"`);
  }
  return { fields, fieldList };
}

export const Component = {
  define<const Name extends string, const Shape extends ComponentShape>(
    name: Name,
    shape: Shape,
  ): ComponentDef<Name, Shape> {
    if (name.trim().length === 0 || name !== name.trim()) {
      throw new RangeError(`Invalid component name: "${name}"`);
    }
    if (name === "stat" || name.startsWith("stat.")) {
      throw new RangeError(`Component name "${name}" is reserved`);
    }
    const { fields, fieldList } = buildFields(name, shape);
    return { name, fields, fieldList };
  },
};

// Built-in Transform component — single source of truth for spatial position and heading across the entire World!
export const Transform = Component.define("transform", {
  x: Col.f64,
  y: Col.f64,
  z: Col.f64,
  yaw: Col.f64,
});

// Pure ECS visual identity & socket attachment components (zero `three`, 100% deterministic in StateHash & Prefab!).
export const Visual = Component.define("visual", {
  asset: Col.u16,
});

export const Attached = Component.define("attached", {
  parent: Col.entity,
  socket: Col.u8,
});

export interface TableKey<T = unknown> {
  readonly id: string;
  readonly readFrom: (token: object) => T | undefined;
  readonly bindTo: (token: object, data: T) => void;
}
