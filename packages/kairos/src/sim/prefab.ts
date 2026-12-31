// kairos/sim/prefab — Declarative PrefabDef & deterministic inter-phase CommandQueue (kills closure pending arrays & manual spawn boilerplate!).

import type { EntityId } from "../protocol/ids.ts";
import type { PhaseMask } from "../protocol/phase.ts";
import { fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";
import type { CompiledProfile } from "./_action_patch.ts";
import type { AnyComponentDef, FieldHandle } from "./columns.ts";
import type { StatModifier } from "./stats.ts";

export interface PrefabComponentSpec {
  readonly component: AnyComponentDef;
  readonly values?: Readonly<Record<string, number>>;
}

export type PrefabTagSpec = string | { readonly tag: string; readonly ticks: number };

export interface PrefabDef {
  readonly id: string;
  readonly components?: ReadonlyArray<PrefabComponentSpec>;
  readonly tags?: ReadonlyArray<PrefabTagSpec>;
  readonly stats?: Readonly<Record<string, number>>;
  readonly modifiers?: ReadonlyArray<StatModifier>;
  readonly phase?: PhaseMask;
  readonly profile?: CompiledProfile;
  readonly ownerField?: FieldHandle;
}

export interface SpawnOptions {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly yaw?: number;
  readonly owner?: EntityId;
}

export type WorldCommand =
  | { readonly kind: "spawn"; readonly prefabId: string; readonly opts?: SpawnOptions }
  | { readonly kind: "despawn"; readonly entity: EntityId }
  | { readonly kind: "attach"; readonly entity: EntityId; readonly component: AnyComponentDef }
  | { readonly kind: "detach"; readonly entity: EntityId; readonly component: AnyComponentDef }
  | { readonly kind: "addTag"; readonly entity: EntityId; readonly tag: string; readonly ticks?: number }
  | { readonly kind: "setProfile"; readonly entity: EntityId; readonly profile: CompiledProfile | undefined };

export interface CommandQueue {
  readonly count: number;
  spawn(prefabId: string, opts?: SpawnOptions): void;
  despawn(entity: EntityId): void;
  attach(entity: EntityId, component: AnyComponentDef): void;
  detach(entity: EntityId, component: AnyComponentDef): void;
  addTag(entity: EntityId, tag: string, opts?: { readonly ticks?: number }): void;
  setProfile(entity: EntityId, profile: CompiledProfile | undefined): void;
  drain(visit: (cmd: WorldCommand) => void): number;
  clear(): void;
  hashState(h: number, scratch: DataView): number;
}

function hashSpawnOpts(h: number, opts: SpawnOptions | undefined, sc: DataView): number {
  if (opts === undefined) return fnvMixU32(h, 0);
  const mask =
    (opts.x === undefined ? 0 : 1) |
    (opts.y === undefined ? 0 : 2) |
    (opts.z === undefined ? 0 : 4) |
    (opts.yaw === undefined ? 0 : 8) |
    (opts.owner === undefined ? 0 : 16);
  let acc = fnvMixU32(fnvMixU32(h, 1), mask);
  if (opts.x !== undefined) acc = fnvMixF64(acc, opts.x, sc);
  if (opts.y !== undefined) acc = fnvMixF64(acc, opts.y, sc);
  if (opts.z !== undefined) acc = fnvMixF64(acc, opts.z, sc);
  if (opts.yaw !== undefined) acc = fnvMixF64(acc, opts.yaw, sc);
  if (opts.owner !== undefined) acc = fnvMixU32(acc, opts.owner);
  return acc;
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
    case "setProfile":
      return fnvMixU32(fnvMixU32(acc, cmd.entity), cmd.profile?.contentHash ?? 0);
  }
}

export function definePrefab(def: PrefabDef): PrefabDef {
  if (def.id.trim().length === 0 || def.id !== def.id.trim()) {
    throw new RangeError(`Invalid Prefab id: "${def.id}"`);
  }
  return def;
}

export function makeCommandQueue(): CommandQueue {
  const queue: WorldCommand[] = [];
  return {
    get count(): number {
      return queue.length;
    },
    spawn(prefabId, opts): void {
      if (prefabId.trim().length === 0) throw new RangeError(`Invalid prefabId: "${prefabId}"`);
      queue.push(opts === undefined ? { kind: "spawn", prefabId } : { kind: "spawn", prefabId, opts: { ...opts } });
    },
    despawn(entity): void {
      queue.push({ kind: "despawn", entity });
    },
    attach(entity, component): void {
      queue.push({ kind: "attach", entity, component });
    },
    detach(entity, component): void {
      queue.push({ kind: "detach", entity, component });
    },
    addTag(entity, tag, opts): void {
      if (opts?.ticks !== undefined && (!Number.isInteger(opts.ticks) || opts.ticks <= 0)) {
        throw new RangeError(`Invalid tag ticks: ${String(opts.ticks)}`);
      }
      queue.push(opts?.ticks === undefined ? { kind: "addTag", entity, tag } : { kind: "addTag", entity, tag, ticks: opts.ticks });
    },
    setProfile(entity, profile): void {
      queue.push({ kind: "setProfile", entity, profile });
    },
    drain(visit): number {
      const n = queue.length;
      if (n === 0) return 0;
      let ran = 0;
      try {
        while (ran < n) {
          const cmd = queue[ran];
          ran += 1;
          if (cmd !== undefined) visit(cmd);
        }
      } finally {
        if (ran > 0) queue.splice(0, ran);
      }
      return ran;
    },
    clear(): void {
      queue.length = 0;
    },
    hashState(h, scratch): number {
      let acc = fnvMixU32(h, queue.length);
      for (const cmd of queue) acc = hashCommand(acc, cmd, scratch);
      return acc;
    },
  };
}
