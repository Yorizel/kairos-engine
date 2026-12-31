// Internal zero-alloc WindowEventBuffer, TagLeasePool, and TimedTagPool (deterministic tick-based tag expiration).

import { entityId, type EntityId, type SimTick } from "../protocol/ids.ts";
import { fnvMixU32, fnvMixU53 } from "../protocol/snapshot.ts";
import { growF64, growI32, growU32 } from "./_storage.ts";
import type { RefTagSet } from "./tags.ts";

export type WindowEventPhase = "enter" | "active" | "exit";

export interface WindowEventView {
  readonly count: number;
  entityAt(index: number): EntityId;
  actionIdAt(index: number): string;
  windowKeyAt(index: number): string;
  windowIndexAt(index: number): number;
  phaseAt(index: number): WindowEventPhase;
}

export interface WindowEventBuffer {
  readonly view: WindowEventView;
  push(entity: EntityId, actionId: string, windowKey: string, windowIndex: number, phase: WindowEventPhase): void;
  freezeForSystems(): void;
  clear(): void;
}

export function makeWindowEventBuffer(initialCap = 64): WindowEventBuffer {
  let cap = Math.max(16, initialCap);
  let count = 0;
  let visibleCount = 0;
  let frozen = false;
  let entities: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let windowIndices: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  const actionIds: string[] = new Array<string>(cap).fill("");
  const windowKeys: string[] = new Array<string>(cap).fill("");
  const phases: WindowEventPhase[] = new Array<WindowEventPhase>(cap).fill("enter");

  function check(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= visibleCount) {
      throw new RangeError(`WindowEventView index out of bounds: ${String(index)} (count ${String(visibleCount)})`);
    }
    return index;
  }

  return {
    view: {
      get count(): number {
        return visibleCount;
      },
      entityAt: (index) => entityId(entities[check(index)] ?? 0),
      actionIdAt: (index) => actionIds[check(index)] ?? "",
      windowKeyAt: (index) => windowKeys[check(index)] ?? "",
      windowIndexAt: (index) => windowIndices[check(index)] ?? 0,
      phaseAt: (index) => phases[check(index)] ?? "enter",
    },
    push(entity, actionId, windowKey, windowIndex, phase): void {
      if (frozen) return;
      if (count >= cap) {
        const prev = cap;
        cap *= 2;
        entities = growU32(entities, cap);
        windowIndices = growU32(windowIndices, cap);
        for (let i = prev; i < cap; i += 1) {
          actionIds.push("");
          windowKeys.push("");
          phases.push("enter");
        }
      }
      entities[count] = entity;
      windowIndices[count] = windowIndex;
      actionIds[count] = actionId;
      windowKeys[count] = windowKey;
      phases[count] = phase;
      count += 1;
      visibleCount = count;
    },
    freezeForSystems(): void {
      frozen = true;
      visibleCount = count;
    },
    clear(): void {
      frozen = false;
      count = 0;
      visibleCount = 0;
    },
  };
}

export interface TagLeasePool {
  push(entity: EntityId, scopeId: number, tagBit: number, gen: number): void;
  revokeScope(entity: EntityId, scopeId: number, tags: RefTagSet): void;
  revokeAll(entity: EntityId, tags: RefTagSet): void;
  hasImplied(
    entity: EntityId,
    targetBit: number,
    implies: (tagBit: number, targetBit: number) => boolean,
    minScope?: number,
  ): boolean;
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
    push(entity, scopeId, tagBit, gen): void {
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
    revokeScope(entity, scopeId, tags): void {
      for (let i = count - 1; i >= 0; i -= 1) {
        if (entities[i] === entity && scopes[i] === scopeId) {
          const bit = tagBits[i] ?? 0;
          const gen = gens[i] ?? 0;
          swapRemove(i);
          tags.releaseBit(entity, bit, gen);
        }
      }
    },
    revokeAll(entity, tags): void {
      for (let i = count - 1; i >= 0; i -= 1) {
        if (entities[i] === entity) {
          const bit = tagBits[i] ?? 0;
          const gen = gens[i] ?? 0;
          swapRemove(i);
          tags.releaseBit(entity, bit, gen);
        }
      }
    },
    hasImplied(entity, targetBit, implies, minScope = -1): boolean {
      for (let i = 0; i < count; i += 1) {
        if (entities[i] === entity && (scopes[i] ?? 0) >= minScope && implies(tagBits[i] ?? 0, targetBit)) return true;
      }
      return false;
    },
    hashState(h, tags): number {
      const live: number[] = [];
      for (let i = 0; i < count; i += 1) {
        const raw = entities[i] ?? 0;
        if (raw !== 0 && tags.isGenerationCurrent(entityId(raw), tagBits[i] ?? 0, gens[i] ?? 0)) live.push(i);
      }
      live.sort((a, b) => {
        const de = (entities[a] ?? 0) - (entities[b] ?? 0);
        if (de !== 0) return de;
        const ds = (scopes[a] ?? 0) - (scopes[b] ?? 0);
        return ds === 0 ? (tagBits[a] ?? 0) - (tagBits[b] ?? 0) : ds;
      });
      let acc = fnvMixU32(h, live.length);
      for (const i of live) {
        acc = fnvMixU32(fnvMixU32(fnvMixU32(acc, entities[i] ?? 0), (scopes[i] ?? 0) >>> 0), tagBits[i] ?? 0);
      }
      return acc;
    },
  };
}

export interface TimedTagPool {
  schedule(entity: EntityId, tagBit: number, gen: number, expireTick: number, onExpire?: () => void): number;
  cancel(timerId: number): void;
  expireDue(tick: SimTick, tags: RefTagSet): void;
  clearEntity(entity: EntityId): void;
  hashState(h: number, tags: RefTagSet): number;
}

export function makeTimedTagPool(initialCap = 64): TimedTagPool {
  let cap = Math.max(16, initialCap);
  let count = 0;
  let nextTimerId = 1;
  let timerIds: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let entities: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let tagBits: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let gens: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let expireTicks: Float64Array<ArrayBuffer> = new Float64Array(cap);
  const callbacks: Array<(() => void) | undefined> = new Array<(() => void) | undefined>(cap).fill(undefined);

  function swapRemove(i: number): void {
    const last = count - 1;
    if (i !== last) {
      timerIds[i] = timerIds[last] ?? 0;
      entities[i] = entities[last] ?? 0;
      tagBits[i] = tagBits[last] ?? 0;
      gens[i] = gens[last] ?? 0;
      expireTicks[i] = expireTicks[last] ?? 0;
      callbacks[i] = callbacks[last];
    }
    callbacks[last] = undefined;
    count -= 1;
  }

  return {
    schedule(entity, tagBit, gen, expireTick, onExpire): number {
      if (count >= cap) {
        const prev = cap;
        cap *= 2;
        timerIds = growU32(timerIds, cap);
        entities = growU32(entities, cap);
        tagBits = growU32(tagBits, cap);
        gens = growU32(gens, cap);
        expireTicks = growF64(expireTicks, cap);
        for (let i = prev; i < cap; i += 1) callbacks.push(undefined);
      }
      const id = nextTimerId;
      nextTimerId = nextTimerId === 0xffff_ffff ? 1 : nextTimerId + 1;
      timerIds[count] = id;
      entities[count] = entity;
      tagBits[count] = tagBit;
      gens[count] = gen;
      expireTicks[count] = expireTick;
      callbacks[count] = onExpire;
      count += 1;
      return id;
    },
    cancel(timerId): void {
      for (let i = count - 1; i >= 0; i -= 1) {
        if (timerIds[i] === timerId) {
          swapRemove(i);
          return;
        }
      }
    },
    expireDue(tick, tags): void {
      for (let i = count - 1; i >= 0; i -= 1) {
        const exp = expireTicks[i] ?? 0;
        const raw = entities[i] ?? 0;
        const bit = tagBits[i] ?? 0;
        const gen = gens[i] ?? 0;
        const cb = callbacks[i];
        if (raw === 0 || !tags.isGenerationCurrent(entityId(raw), bit, gen)) {
          swapRemove(i);
          cb?.();
        } else if (tick >= exp) {
          swapRemove(i);
          cb?.();
          tags.releaseBit(entityId(raw), bit, gen);
        }
      }
    },
    clearEntity(entity): void {
      for (let i = count - 1; i >= 0; i -= 1) {
        if (entities[i] === entity) swapRemove(i);
      }
    },
    hashState(h, tags): number {
      const live: number[] = [];
      for (let i = 0; i < count; i += 1) {
        const raw = entities[i] ?? 0;
        if (raw !== 0 && tags.isGenerationCurrent(entityId(raw), tagBits[i] ?? 0, gens[i] ?? 0)) live.push(i);
      }
      live.sort((a, b) => {
        const de = (entities[a] ?? 0) - (entities[b] ?? 0);
        if (de !== 0) return de;
        const dt = (expireTicks[a] ?? 0) - (expireTicks[b] ?? 0);
        return dt === 0 ? (tagBits[a] ?? 0) - (tagBits[b] ?? 0) : dt;
      });
      let acc = fnvMixU32(h, live.length);
      for (const i of live) {
        acc = fnvMixU53(fnvMixU32(fnvMixU32(acc, entities[i] ?? 0), tagBits[i] ?? 0), expireTicks[i] ?? 0);
      }
      return acc;
    },
  };
}
