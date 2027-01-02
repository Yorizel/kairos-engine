// kairos/sim/prefab — Declarative PrefabDef (`layers`), typed PrefabPart (`part()`), & deterministic inter-step CommandQueue (including setStatBase & setModifiers).

import { isEntityId, type EntityId } from "../protocol/ids.ts";
import type { LayerMask } from "../protocol/phase.ts";
import { fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";
import type { CompiledProfile } from "./_action_patch.ts";
import type { AnyComponentDef, ComponentDef, ComponentShape, FieldHandle } from "../protocol/columns.ts";
import type { StatModifier } from "./stats.ts";

export interface PrefabPart {
  readonly component: AnyComponentDef;
  readonly values?: Readonly<Record<string, number>>;
}

export function part<const Name extends string, const Shape extends ComponentShape>(
  component: ComponentDef<Name, Shape>,
  values?: { readonly [K in keyof Shape & string]?: number },
): PrefabPart {
  if (values === undefined) return { component };
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(values)) {
    if (typeof v === "number") clean[k] = v;
  }
  return { component, values: clean };
}

export type PrefabTagSpec = string | { readonly tag: string; readonly ticks: number };

export interface PrefabDef {
  readonly id: string;
  /** Set `false` for pure data entities (recipes, species, singletons) so they spawn without Transform and stay out of spatial queries. */
  readonly spatial?: boolean;
  readonly components?: ReadonlyArray<PrefabPart>;
  readonly tags?: ReadonlyArray<PrefabTagSpec>;
  readonly stats?: Readonly<Record<string, number>>;
  readonly modifiers?: ReadonlyArray<StatModifier>;
  readonly layers?: LayerMask;
  readonly profile?: CompiledProfile;
  readonly ownerField?: FieldHandle;
}

export interface SpawnOptions {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly yaw?: number;
  readonly owner?: EntityId;
  readonly parts?: ReadonlyArray<PrefabPart>;
}

export type WorldCommand =
  | { readonly kind: "spawn"; readonly prefabId: string; readonly opts?: SpawnOptions }
  | { readonly kind: "despawn"; readonly entity: EntityId }
  | { readonly kind: "attach"; readonly entity: EntityId; readonly component: AnyComponentDef }
  | { readonly kind: "detach"; readonly entity: EntityId; readonly component: AnyComponentDef }
  | { readonly kind: "addTag"; readonly entity: EntityId; readonly tag: string; readonly ticks?: number }
  | { readonly kind: "removeTag"; readonly entity: EntityId; readonly tag: string }
  | { readonly kind: "setProfile"; readonly entity: EntityId; readonly profile: CompiledProfile | undefined }
  | { readonly kind: "setStatBase"; readonly entity: EntityId; readonly stat: string; readonly value: number }
  | { readonly kind: "setModifiers"; readonly entity: EntityId; readonly owner: number; readonly modifiers: ReadonlyArray<StatModifier> };

export interface CommandQueue {
  readonly count: number;
  spawn(prefabId: string, opts?: SpawnOptions): void;
  despawn(entity: EntityId): void;
  attach(entity: EntityId, component: AnyComponentDef): void;
  detach(entity: EntityId, component: AnyComponentDef): void;
  addTag(entity: EntityId, tag: string, opts?: { readonly ticks?: number }): void;
  removeTag(entity: EntityId, tag: string): void;
  setProfile(entity: EntityId, profile: CompiledProfile | undefined): void;
  setStatBase(entity: EntityId, stat: string, value: number): void;
  setModifiers(entity: EntityId, owner: number, modifiers: ReadonlyArray<StatModifier>): void;
  drain(visit: (cmd: WorldCommand) => void): number;
  hashState(h: number, scratch: DataView): number;
}

interface QueuedCommand {
  readonly source: string;
  readonly cmd: WorldCommand;
}

const compareQueued = (a: QueuedCommand, b: QueuedCommand): number =>
  a.source < b.source ? -1 : a.source > b.source ? 1 : 0;

function cloneSpawnParts(parts: ReadonlyArray<PrefabPart>): ReadonlyArray<PrefabPart> {
  return parts.map((p) => (p.values === undefined ? { component: p.component } : { component: p.component, values: { ...p.values } }));
}

function cloneStatMod(m: StatModifier): StatModifier {
  return m.kind === "convert" || m.kind === "gain"
    ? { source: m.source, stat: m.stat, kind: m.kind, convertTo: m.convertTo, value: m.value }
    : { source: m.source, stat: m.stat, kind: m.kind, value: m.value };
}

const compareStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function hashSpawnParts(
  h: number,
  parts: ReadonlyArray<PrefabPart> | undefined,
  sc: DataView,
): number {
  if (parts === undefined) return fnvMixU32(h, 0);
  return parts.reduce((acc, p) => {
    const withComp = fnvMixString(acc, p.component.name);
    const vals = p.values;
    if (vals === undefined) return fnvMixU32(withComp, 0);
    const keys = Object.keys(vals).toSorted(compareStr);
    return keys.reduce(
      (inner, k) => fnvMixF64(fnvMixString(inner, k), vals[k] ?? 0, sc),
      fnvMixU32(withComp, keys.length),
    );
  }, fnvMixU32(fnvMixU32(h, 1), parts.length));
}

function validateSpawnParts(parts: ReadonlyArray<PrefabPart> | undefined): void {
  if (parts === undefined) return;
  for (const p of parts) {
    if (p.values === undefined) continue;
    for (const [k, v] of Object.entries(p.values)) {
      if (!Number.isFinite(v)) throw new RangeError(`Non-finite spawn part "${p.component.name}.${k}": ${String(v)}`);
    }
  }
}

export function validateSpawnOptions(opts: SpawnOptions | undefined): void {
  if (opts === undefined) return;
  if (opts.x !== undefined && !Number.isFinite(opts.x)) throw new RangeError(`Non-finite spawn x: ${String(opts.x)}`);
  if (opts.y !== undefined && !Number.isFinite(opts.y)) throw new RangeError(`Non-finite spawn y: ${String(opts.y)}`);
  if (opts.z !== undefined && !Number.isFinite(opts.z)) throw new RangeError(`Non-finite spawn z: ${String(opts.z)}`);
  if (opts.yaw !== undefined && !Number.isFinite(opts.yaw)) throw new RangeError(`Non-finite spawn yaw: ${String(opts.yaw)}`);
  if (opts.owner !== undefined && !isEntityId(opts.owner)) {
    throw new RangeError(`Invalid spawn owner EntityId: ${String(opts.owner)}`);
  }
  validateSpawnParts(opts.parts);
}

function hashSpawnOpts(h: number, opts: SpawnOptions | undefined, sc: DataView): number {
  if (opts === undefined) return fnvMixU32(h, 0);
  const mask =
    (opts.x === undefined ? 0 : 1) |
    (opts.y === undefined ? 0 : 2) |
    (opts.z === undefined ? 0 : 4) |
    (opts.yaw === undefined ? 0 : 8) |
    (opts.owner === undefined ? 0 : 16) |
    (opts.parts === undefined ? 0 : 32);
  const pose = [opts.x, opts.y, opts.z, opts.yaw].reduce<number>(
    (acc, v) => (v === undefined ? acc : fnvMixF64(acc, v, sc)),
    fnvMixU32(fnvMixU32(h, 1), mask),
  );
  const withOwner = opts.owner === undefined ? pose : fnvMixU32(pose, opts.owner);
  return hashSpawnParts(withOwner, opts.parts, sc);
}

function hashStatMod(h: number, m: StatModifier, sc: DataView): number {
  const base = fnvMixString(fnvMixString(fnvMixString(h, m.source), m.stat), m.kind);
  const withTo = m.kind === "convert" || m.kind === "gain" ? fnvMixString(base, m.convertTo) : base;
  return fnvMixF64(withTo, m.value, sc);
}

function hashCommand(h: number, cmd: WorldCommand, sc: DataView): number {
  const acc = fnvMixString(h, cmd.kind);
  switch (cmd.kind) {
    case "spawn":
      return hashSpawnOpts(fnvMixString(acc, cmd.prefabId), cmd.opts, sc);
    case "despawn":
      return fnvMixU32(acc, cmd.entity);
    case "attach":
    case "detach":
      return fnvMixString(fnvMixU32(acc, cmd.entity), cmd.component.name);
    case "addTag":
      return fnvMixU32(fnvMixString(fnvMixU32(acc, cmd.entity), cmd.tag), cmd.ticks ?? 0);
    case "removeTag":
      return fnvMixString(fnvMixU32(acc, cmd.entity), cmd.tag);
    case "setProfile":
      return fnvMixU32(fnvMixU32(acc, cmd.entity), cmd.profile?.contentHash ?? 0);
    case "setStatBase":
      return fnvMixF64(fnvMixString(fnvMixU32(acc, cmd.entity), cmd.stat), cmd.value, sc);
    case "setModifiers":
      return cmd.modifiers.reduce(
        (inner, m) => hashStatMod(inner, m, sc),
        fnvMixU32(fnvMixU32(fnvMixU32(acc, cmd.entity), cmd.owner), cmd.modifiers.length),
      );
  }
}

export function definePrefab(def: PrefabDef): PrefabDef {
  if (def.id.trim().length === 0 || def.id !== def.id.trim()) {
    throw new RangeError(`Invalid Prefab id: "${def.id}"`);
  }
  return def;
}

export interface CommandValidators {
  readonly validateSpawn?: (prefabId: string, opts: SpawnOptions | undefined) => void;
  readonly validateStatBase?: (stat: string, value: number) => void;
  readonly validateModifiers?: (mods: ReadonlyArray<StatModifier>) => void;
}

export function makeCommandQueue(
  getSourceId?: () => string,
  validators?: CommandValidators,
): CommandQueue {
  const queue: QueuedCommand[] = [];
  const sourceOf = (): string => (getSourceId === undefined ? "" : getSourceId());

  return {
    get count(): number {
      return queue.length;
    },
    spawn(prefabId, opts): void {
      if (prefabId.trim().length === 0) throw new RangeError(`Invalid prefabId: "${prefabId}"`);
      validateSpawnOptions(opts);
      validators?.validateSpawn?.(prefabId, opts);
      const copied =
        opts === undefined
          ? undefined
          : { ...opts, ...(opts.parts === undefined ? {} : { parts: cloneSpawnParts(opts.parts) }) };
      const cmd: WorldCommand = copied === undefined ? { kind: "spawn", prefabId } : { kind: "spawn", prefabId, opts: copied };
      queue.push({ source: sourceOf(), cmd });
    },
    despawn(entity): void {
      queue.push({ source: sourceOf(), cmd: { kind: "despawn", entity } });
    },
    attach(entity, component): void {
      queue.push({ source: sourceOf(), cmd: { kind: "attach", entity, component } });
    },
    detach(entity, component): void {
      queue.push({ source: sourceOf(), cmd: { kind: "detach", entity, component } });
    },
    addTag(entity, tag, opts): void {
      if (opts?.ticks !== undefined && (!Number.isInteger(opts.ticks) || opts.ticks <= 0)) {
        throw new RangeError(`Invalid tag ticks: ${String(opts.ticks)}`);
      }
      const cmd: WorldCommand =
        opts?.ticks === undefined
          ? { kind: "addTag", entity, tag }
          : { kind: "addTag", entity, tag, ticks: opts.ticks };
      queue.push({ source: sourceOf(), cmd });
    },
    removeTag(entity, tag): void {
      if (tag.trim().length === 0) throw new RangeError(`Invalid removeTag name: "${tag}"`);
      queue.push({ source: sourceOf(), cmd: { kind: "removeTag", entity, tag } });
    },
    setProfile(entity, profile): void {
      queue.push({ source: sourceOf(), cmd: { kind: "setProfile", entity, profile } });
    },
    setStatBase(entity, stat, value): void {
      if (!Number.isFinite(value)) throw new RangeError(`Non-finite setStatBase "${stat}": ${String(value)}`);
      validators?.validateStatBase?.(stat, value);
      queue.push({ source: sourceOf(), cmd: { kind: "setStatBase", entity, stat, value } });
    },
    setModifiers(entity, owner, modifiers): void {
      if (!Number.isInteger(owner) || owner < 0) {
        throw new RangeError(`setModifiers owner must be an integer >= 0 (negative owners are reserved), got ${String(owner)}`);
      }
      validators?.validateModifiers?.(modifiers);
      queue.push({ source: sourceOf(), cmd: { kind: "setModifiers", entity, owner, modifiers: modifiers.map(cloneStatMod) } });
    },
    // Commands queued by `visit` land in the live queue and wait for the next flush.
    drain(visit): number {
      const batch = queue.splice(0).toSorted(compareQueued);
      for (const { cmd } of batch) visit(cmd);
      return batch.length;
    },
    hashState(h, scratch): number {
      return queue
        .toSorted(compareQueued)
        .reduce((acc, { source, cmd }) => hashCommand(fnvMixString(acc, source), cmd, scratch), fnvMixU32(h, queue.length));
    },
  };
}
