// kairos/sim/columns — Typed SoA columns (6 pure scalar numeric kinds), FieldHandle<Key>, Component.define, and built-in Transform/Visual/Attached.

import { lit } from "../protocol/ids.ts";

const COLUMN_KINDS = lit(["f64", "i32", "u32", "u16", "u8", "entity"]);
export type ColumnKind = (typeof COLUMN_KINDS)[number];

export interface ColKindSpec<K extends ColumnKind = ColumnKind> {
  readonly kind: K;
}

export const Col = {
  f64: lit({ kind: "f64" }),
  i32: lit({ kind: "i32" }),
  u32: lit({ kind: "u32" }),
  u16: lit({ kind: "u16" }),
  u8: lit({ kind: "u8" }),
  entity: lit({ kind: "entity" }),
};

export interface FieldHandle<Key extends string = string, Kind extends ColumnKind = ColumnKind> {
  readonly accessKind: "field";
  readonly key: Key;
  readonly component: string;
  readonly field: string;
  readonly kind: Kind;
}

export type AnyComponentDef = {
  readonly accessKind: "component";
  readonly name: string;
  readonly fieldList: ReadonlyArray<FieldHandle>;
};

export type ComponentShape = Readonly<Record<string, ColKindSpec>>;

export type ComponentFields<Name extends string, Shape extends ComponentShape> = {
  readonly [F in keyof Shape & string]: FieldHandle<`${Name}.${F}`, Shape[F]["kind"]>;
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
  readonly length: number;
  get(slot: DenseSlot): number;
}

export interface WriteNumericColumn extends ReadonlyNumericColumn {
  set(slot: DenseSlot, value: number): void;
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
): { readonly fields: ComponentFields<Name, Shape>; readonly fieldList: ReadonlyArray<FieldHandle> } {
  const fields: Record<string, FieldHandle> = {};
  const fieldList: FieldHandle[] = [];
  for (const [field, spec] of Object.entries(shape)) {
    if (field.trim().length === 0 || field !== field.trim()) {
      throw new RangeError(`Invalid field name "${field}" on component "${name}"`);
    }
    const handle: FieldHandle = Object.freeze({
      accessKind: "field",
      key: `${name}.${field}`,
      component: name,
      field,
      kind: spec.kind,
    });
    fields[field] = handle;
    fieldList.push(handle);
  }
  if (fieldList.length === 0) throw new RangeError(`Component "${name}" requires at least one field`);
  if (!isComponentFields(fields, name, shape)) {
    throw new RangeError(`Failed to construct fields for component "${name}"`);
  }
  return { fields: Object.freeze(fields), fieldList: Object.freeze(fieldList) };
}

export function defineComponent<const Name extends string, const Shape extends ComponentShape>(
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
  return { accessKind: "component", name, fields, fieldList };
}

// Built-in Transform component — single source of truth for spatial position and heading across the entire World!
export const Transform = /* @__PURE__ */ defineComponent("transform", {
  x: Col.f64,
  y: Col.f64,
  z: Col.f64,
  yaw: Col.f64,
});

// Pure ECS visual identity & socket attachment components (zero `three`, 100% deterministic in StateHash & Prefab!).
export const Visual = /* @__PURE__ */ defineComponent("visual", {
  asset: Col.u16,
});

export const Attached = /* @__PURE__ */ defineComponent("attached", {
  parent: Col.entity,
  socket: Col.u8,
});

export interface TableKey<T = unknown> {
  readonly id: string;
  readonly readFrom: (token: object) => Readonly<T> | undefined;
  readonly bindTo: (token: object, data: Readonly<T>) => void;
}

export interface CatalogKey<T = unknown> {
  readonly id: string;
  readonly readFrom: (token: object) => Readonly<Record<string, Readonly<T>>> | undefined;
  readonly bindTo: (token: object, data: Readonly<Record<string, Readonly<T>>>) => void;
}
