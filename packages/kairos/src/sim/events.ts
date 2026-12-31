// kairos/sim/events — Typed SoA Events (`Event.define`) with 1-full-tick lifetime until the same phase of the next tick + StateHash.

import { entityId, type EntityId } from "../protocol/ids.ts";
import { fnvMixF64, fnvMixString, fnvMixU32, type NumericTypedArray } from "../protocol/snapshot.ts";
import type { SavedEventChannel } from "../protocol/state.ts";
import { allocateTypedArray, growNumericArray, validateColumnValue } from "./_storage.ts";
import type { ColumnKind, ComponentShape } from "./columns.ts";

export interface EventFieldSpec {
  readonly name: string;
  readonly kind: ColumnKind;
}

export type AnyEventDef = {
  readonly accessKind: "event";
  readonly name: string;
  readonly fieldList: ReadonlyArray<EventFieldSpec>;
};

export interface EventDef<Name extends string = string, Shape extends ComponentShape = ComponentShape>
  extends AnyEventDef {
  readonly name: Name;
  readonly shape: Shape;
  readonly fieldList: ReadonlyArray<EventFieldSpec>;
}

export type EventFieldValue<K extends ColumnKind> = K extends "entity" ? EntityId | 0 : number;

export type EventPayload<Shape extends ComponentShape> = {
  readonly [K in keyof Shape & string]: EventFieldValue<Shape[K]["kind"]>;
};

export interface EventView<Shape extends ComponentShape = ComponentShape> {
  readonly count: number;
  get<K extends keyof Shape & string>(field: K, index: number): EventFieldValue<Shape[K]["kind"]>;
}

export const Event = {
  define<const Name extends string, const Shape extends ComponentShape>(
    name: Name,
    shape: Shape,
  ): EventDef<Name, Shape> {
    if (name.trim().length === 0 || name !== name.trim()) {
      throw new RangeError(`Invalid event name: "${name}"`);
    }
    const fieldList: EventFieldSpec[] = [];
    for (const [field, spec] of Object.entries(shape)) {
      if (field.trim().length === 0 || field !== field.trim()) {
        throw new RangeError(`Invalid field name "${field}" on event "${name}"`);
      }
      fieldList.push({ name: field, kind: spec.kind });
    }
    if (fieldList.length === 0) throw new RangeError(`Event "${name}" requires at least one field`);
    return { accessKind: "event", name, shape, fieldList };
  },
};

interface EventColumn {
  readonly name: string;
  readonly kind: ColumnKind;
  data: NumericTypedArray;
}

interface EventChannel {
  readonly def: AnyEventDef;
  readonly columns: ReadonlyArray<EventColumn>;
  readonly colByName: ReadonlyMap<string, EventColumn>;
  phases: Int32Array<ArrayBuffer>;
  cap: number;
  count: number;
  readonly view: EventView;
}

function makeChannel(def: AnyEventDef, initialCap: number): EventChannel {
  const cap = Math.max(16, initialCap);
  const columns: EventColumn[] = def.fieldList.map((f) => ({
    name: f.name,
    kind: f.kind,
    data: allocateTypedArray(f.kind, cap),
  }));
  const colByName = new Map<string, EventColumn>(columns.map((c) => [c.name, c]));
  const ch: EventChannel = {
    def,
    columns,
    colByName,
    phases: new Int32Array(cap),
    cap,
    count: 0,
    view: {
      get count(): number { return ch.count; },
      get(field, index) {
        if ((index >>> 0) !== index || index >= ch.count) {
          throw new RangeError(`Event "${def.name}" index out of bounds: ${String(index)} (count ${String(ch.count)})`);
        }
        const col = ch.colByName.get(field);
        if (col === undefined) throw new RangeError(`Unknown field "${field}" on event "${def.name}"`);
        const raw = col.data[index] ?? 0;
        return col.kind === "entity" ? (raw === 0 ? 0 : entityId(raw)) : raw;
      },
    },
  };
  return ch;
}

function growChannel(ch: EventChannel): void {
  ch.cap *= 2;
  const nextPhases = new Int32Array(ch.cap);
  nextPhases.set(ch.phases);
  ch.phases = nextPhases;
  for (const col of ch.columns) col.data = growNumericArray(col.data, ch.cap);
}

export interface EventStore {
  register(def: AnyEventDef): void;
  emit(def: AnyEventDef, payload: Readonly<Record<string, number>>, phase: number): void;
  read(def: AnyEventDef): EventView;
  clearPhase(phase: number): void;
  save(): ReadonlyArray<SavedEventChannel>;
  load(channels: ReadonlyArray<SavedEventChannel>): void;
  hashState(h: number, scratch: DataView): number;
}

function compactChannelPhase(ch: EventChannel, phase: number): void {
  if (ch.count === 0) return;
  const cursor = { write: 0 };
  for (let i = 0; i < ch.count; i += 1) {
    if (ch.phases[i] === phase) continue;
    const w = cursor.write;
    if (w !== i) {
      ch.phases[w] = ch.phases[i] ?? 0;
      for (const col of ch.columns) col.data[w] = col.data[i] ?? 0;
    }
    cursor.write = w + 1;
  }
  ch.count = cursor.write;
}

export function makeEventStore(initialCap = 32): EventStore {
  const byName = new Map<string, EventChannel>();
  const ordered: EventChannel[] = [];

  function requireChannel(def: AnyEventDef): EventChannel {
    const ch = byName.get(def.name);
    if (ch === undefined) throw new RangeError(`Unregistered event "${def.name}"`);
    return ch;
  }

  return {
    register(def): void {
      const existing = byName.get(def.name);
      if (existing !== undefined) {
        if (existing.def === def) return;
        throw new RangeError(`Duplicate event definition "${def.name}"`);
      }
      const ch = makeChannel(def, initialCap);
      byName.set(def.name, ch);
      ordered.push(ch);
      ordered.sort((a, b) => (a.def.name < b.def.name ? -1 : a.def.name > b.def.name ? 1 : 0));
    },
    emit(def, payload, phase): void {
      const ch = requireChannel(def);
      if (ch.count >= ch.cap) growChannel(ch);
      const idx = ch.count;
      for (const col of ch.columns) {
        const raw = payload[col.name];
        if (raw === undefined) throw new RangeError(`Missing field "${col.name}" when emitting event "${def.name}"`);
        col.data[idx] = validateColumnValue(col.kind, raw);
      }
      ch.phases[idx] = phase;
      ch.count = idx + 1;
    },
    read(def): EventView {
      return requireChannel(def).view;
    },
    clearPhase(phase): void {
      for (const ch of ordered) compactChannelPhase(ch, phase);
    },
    save(): ReadonlyArray<SavedEventChannel> {
      const out: SavedEventChannel[] = [];
      for (const ch of ordered) {
        if (ch.count === 0) continue;
        const columns: Record<string, number[]> = {};
        for (const col of ch.columns) columns[col.name] = Array.from(col.data.subarray(0, ch.count));
        out.push({ name: ch.def.name, phases: Array.from(ch.phases.subarray(0, ch.count)), columns });
      }
      return out;
    },
    load(channels): void {
      for (const ch of ordered) ch.count = 0;
      for (const saved of channels) {
        const ch = byName.get(saved.name);
        if (ch === undefined) throw new RangeError(`Cannot restore unknown event channel "${saved.name}"`);
        const n = saved.phases.length;
        while (ch.cap < n) growChannel(ch);
        for (let i = 0; i < n; i += 1) ch.phases[i] = saved.phases[i] ?? 0;
        for (const col of ch.columns) {
          const vals = saved.columns[col.name];
          if (vals === undefined || vals.length !== n) throw new RangeError(`Corrupt event column "${col.name}" on "${saved.name}"`);
          for (let i = 0; i < n; i += 1) col.data[i] = vals[i] ?? 0;
        }
        ch.count = n;
      }
    },
    hashState(h, scratch): number {
      const acc = { h: fnvMixU32(h, ordered.length) };
      for (const ch of ordered) {
        acc.h = fnvMixU32(fnvMixString(acc.h, ch.def.name), ch.count);
        for (let i = 0; i < ch.count; i += 1) {
          acc.h = fnvMixU32(acc.h, (ch.phases[i] ?? 0) >>> 0);
          for (const col of ch.columns) acc.h = fnvMixF64(acc.h, col.data[i] ?? 0, scratch);
        }
      }
      return acc.h;
    },
  };
}
