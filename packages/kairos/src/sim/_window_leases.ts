// Internal SoA WindowEventBuffer (frozen snapshot count during system phase) and zero-alloc TagLeasePool.

import { entityId, type EntityId } from "../protocol/ids.ts";
import { fnvMixU32 } from "../protocol/snapshot.ts";
import { growI32, growU32 } from "./_storage.ts";
import type { RefTagSet } from "./tags.ts";

export type WindowEventPhase = "enter" | "active" | "exit";

export interface WindowEventView {
  readonly count: number;
  entityAt(index: number): EntityId;
  actionAt(index: number): string;
  keyAt(index: number): string;
  windowIndexAt(index: number): number;
  phaseAt(index: number): WindowEventPhase;
}

export interface WindowEventBuffer {
  readonly view: WindowEventView;
  push(entity: EntityId, actionId: string, key: string, windowIndex: number, phase: WindowEventPhase): void;
  freezeForSystems(): void;
  clear(): void;
}

export function makeWindowEventBuffer(initialCap = 64): WindowEventBuffer {
  let cap = Math.max(16, initialCap);
  let totalCount = 0;
  let visibleCount = 0;
  let frozen = false;
  let entities: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let winIndices: Int32Array<ArrayBuffer> = new Int32Array(cap);
  const actions: string[] = new Array<string>(cap).fill("");
  const keys: string[] = new Array<string>(cap).fill("");
  const phases: WindowEventPhase[] = new Array<WindowEventPhase>(cap).fill("enter");

  function checkIdx(index: number): number {
    const limit = frozen ? visibleCount : totalCount;
    if (!Number.isInteger(index) || index < 0 || index >= limit) {
      throw new RangeError(`WindowEventView index out of bounds: ${String(index)} (count ${String(limit)})`);
    }
    return index;
  }

  return {
    view: {
      get count(): number {
        return frozen ? visibleCount : totalCount;
      },
      entityAt: (i) => entityId(entities[checkIdx(i)] ?? 0),
      actionAt: (i) => actions[checkIdx(i)] ?? "",
      keyAt: (i) => keys[checkIdx(i)] ?? "",
      windowIndexAt: (i) => winIndices[checkIdx(i)] ?? 0,
      phaseAt: (i) => phases[checkIdx(i)] ?? "enter",
    },
    push(entity: EntityId, actionId: string, key: string, windowIndex: number, phase: WindowEventPhase): void {
      if (frozen) return;
      if (totalCount >= cap) {
        const prev = cap;
        cap *= 2;
        entities = growU32(entities, cap);
        winIndices = growI32(winIndices, cap);
        for (let i = prev; i < cap; i += 1) {
          actions.push("");
          keys.push("");
          phases.push("enter");
        }
      }
      entities[totalCount] = entity;
      winIndices[totalCount] = windowIndex;
      actions[totalCount] = actionId;
      keys[totalCount] = key;
      phases[totalCount] = phase;
      totalCount += 1;
    },
    freezeForSystems(): void {
      visibleCount = totalCount;
      frozen = true;
    },
    clear(): void {
      totalCount = 0;
      visibleCount = 0;
      frozen = false;
    },
  };
}

export interface TagLeasePool {
  push(entity: EntityId, scopeId: number, tagBit: number, gen: number): void;
  revokeScope(entity: EntityId, scopeId: number, tags: RefTagSet): void;
  revokeAll(entity: EntityId, tags: RefTagSet): void;
  hasImplied(entity: EntityId, targetBit: number, implies: (tagBit: number, targetBit: number) => boolean): boolean;
  hashState(h: number, tags: RefTagSet): number;
}

export function makeTagLeasePool(initialCap = 64): TagLeasePool {
  let cap = Math.max(16, initialCap);
  let count = 0;
  let entities: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let scopes: Int32Array<ArrayBuffer> = new Int32Array(cap);
  let tagBits: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let gens: Uint32Array<ArrayBuffer> = new Uint32Array(cap);

  function swapRemove(i: number): void {
    const last = count - 1;
    if (i !== last) {
      entities[i] = entities[last] ?? 0;
      scopes[i] = scopes[last] ?? 0;
      tagBits[i] = tagBits[last] ?? 0;
      gens[i] = gens[last] ?? 0;
    }
    count -= 1;
  }

  return {
    push(entity: EntityId, scopeId: number, tagBit: number, gen: number): void {
      if (count >= cap) {
        cap *= 2;
        entities = growU32(entities, cap);
        scopes = growI32(scopes, cap);
        tagBits = growU32(tagBits, cap);
        gens = growU32(gens, cap);
      }
      entities[count] = entity;
      scopes[count] = scopeId;
      tagBits[count] = tagBit;
      gens[count] = gen;
      count += 1;
    },
    revokeScope(entity: EntityId, scopeId: number, tags: RefTagSet): void {
      for (let i = count - 1; i >= 0; i -= 1) {
        if (entities[i] === entity && scopes[i] === scopeId) {
          const bit = tagBits[i] ?? 0;
          const gen = gens[i] ?? 0;
          swapRemove(i);
          tags.releaseBit(entity, bit, gen);
        }
      }
    },
    revokeAll(entity: EntityId, tags: RefTagSet): void {
      for (let i = count - 1; i >= 0; i -= 1) {
        if (entities[i] === entity) {
          const bit = tagBits[i] ?? 0;
          const gen = gens[i] ?? 0;
          swapRemove(i);
          tags.releaseBit(entity, bit, gen);
        }
      }
    },
    hasImplied(entity: EntityId, targetBit: number, implies: (tagBit: number, targetBit: number) => boolean): boolean {
      for (let i = 0; i < count; i += 1) {
        if (entities[i] === entity && implies(tagBits[i] ?? 0, targetBit)) return true;
      }
      return false;
    },
    hashState(h: number, tags: RefTagSet): number {
      const live: number[] = [];
      for (let i = 0; i < count; i += 1) {
        const raw = entities[i] ?? 0;
        if (raw === 0) continue;
        if (tags.isGenerationCurrent(entityId(raw), tagBits[i] ?? 0, gens[i] ?? 0)) live.push(i);
      }
      live.sort((a, b) => {
        const de = (entities[a] ?? 0) - (entities[b] ?? 0);
        if (de !== 0) return de;
        const ds = (scopes[a] ?? 0) - (scopes[b] ?? 0);
        return ds === 0 ? (tagBits[a] ?? 0) - (tagBits[b] ?? 0) : ds;
      });
      let acc = fnvMixU32(h, live.length);
      for (const i of live) {
        acc = fnvMixU32(acc, entities[i] ?? 0);
        acc = fnvMixU32(acc, (scopes[i] ?? 0) >>> 0);
        acc = fnvMixU32(acc, tagBits[i] ?? 0);
      }
      return acc;
    },
  };
}
