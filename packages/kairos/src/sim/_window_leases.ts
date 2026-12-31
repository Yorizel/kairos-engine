// Internal zero-alloc WindowEventBuffer (with carried-over exit queue + hashState),
// per-entity intrusive TagLeasePool, and TimedTagPool (deterministic tick-based tag expiration).

import { entityId, type EntityId, type SimTick } from "../protocol/ids.ts";
import { FNV_OFFSET_BASIS, fnvMixString, fnvMixU32, fnvMixU53, mixUnordered } from "../protocol/snapshot.ts";
import type { SavedLeaseEntry, SavedTimedTagEntry, SavedWindowEvent, SavedWindowEventsState } from "../protocol/state.ts";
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
  save(): SavedWindowEventsState;
  load(saved: SavedWindowEventsState): void;
  hashState(h: number): number;
}

interface WinEventStore {
  cap: number;
  count: number;
  entities: Uint32Array<ArrayBuffer>;
  windowIndices: Uint32Array<ArrayBuffer>;
  readonly actionIds: string[];
  readonly windowKeys: string[];
  readonly phases: WindowEventPhase[];
}

function makeWinEventStore(cap: number): WinEventStore {
  return {
    cap,
    count: 0,
    entities: new Uint32Array(cap),
    windowIndices: new Uint32Array(cap),
    actionIds: new Array<string>(cap).fill(""),
    windowKeys: new Array<string>(cap).fill(""),
    phases: new Array<WindowEventPhase>(cap).fill("enter"),
  };
}

function growWinEventStore(s: WinEventStore): void {
  const prev = s.cap;
  const next = prev * 2;
  s.entities = growU32(s.entities, next);
  s.windowIndices = growU32(s.windowIndices, next);
  for (let i = prev; i < next; i += 1) {
    s.actionIds.push("");
    s.windowKeys.push("");
    s.phases.push("enter");
  }
  s.cap = next;
}

function allocWinSlot(s: WinEventStore): number {
  if (s.count >= s.cap) growWinEventStore(s);
  const idx = s.count;
  s.count = idx + 1;
  return idx;
}

export function makeWindowEventBuffer(initialCap = 64): WindowEventBuffer {
  const st = {
    active: makeWinEventStore(Math.max(16, initialCap)),
    pending: makeWinEventStore(16),
    visibleCount: 0,
    frozen: false,
  };

  function check(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= st.visibleCount) {
      throw new RangeError(`WindowEventView index out of bounds: ${String(index)} (count ${String(st.visibleCount)})`);
    }
    return index;
  }

  return {
    view: {
      get count(): number {
        return st.visibleCount;
      },
      entityAt: (index) => entityId(st.active.entities[check(index)] ?? 0),
      actionIdAt: (index) => st.active.actionIds[check(index)] ?? "",
      windowKeyAt: (index) => st.active.windowKeys[check(index)] ?? "",
      windowIndexAt: (index) => st.active.windowIndices[check(index)] ?? 0,
      phaseAt: (index) => st.active.phases[check(index)] ?? "enter",
    },
    push(entity, actionId, windowKey, windowIndex, phase): void {
      if (st.frozen && phase !== "exit") return;
      const target = st.frozen ? st.pending : st.active;
      const idx = allocWinSlot(target);
      target.entities[idx] = entity;
      target.windowIndices[idx] = windowIndex;
      target.actionIds[idx] = actionId;
      target.windowKeys[idx] = windowKey;
      target.phases[idx] = phase;
      if (!st.frozen) st.visibleCount = st.active.count;
    },
    freezeForSystems(): void {
      st.frozen = true;
      st.visibleCount = st.active.count;
    },
    clear(): void {
      st.frozen = false;
      if (st.pending.count > 0) {
        const prev = st.active;
        st.active = st.pending;
        st.pending = prev;
        st.pending.count = 0;
        st.visibleCount = st.active.count;
      } else {
        st.active.count = 0;
        st.visibleCount = 0;
      }
    },
    save(): SavedWindowEventsState {
      const pending: SavedWindowEvent[] = [];
      for (let i = 0; i < st.pending.count; i += 1) {
        pending.push({
          entity: st.pending.entities[i] ?? 0,
          actionId: st.pending.actionIds[i] ?? "",
          windowKey: st.pending.windowKeys[i] ?? "",
          windowIndex: st.pending.windowIndices[i] ?? 0,
          phase: st.pending.phases[i] ?? "exit",
        });
      }
      return { frozen: st.frozen, pending };
    },
    load(saved): void {
      st.active.count = 0;
      st.pending.count = 0;
      st.visibleCount = 0;
      st.frozen = saved.frozen;
      for (const item of saved.pending) {
        const idx = allocWinSlot(st.pending);
        st.pending.entities[idx] = item.entity;
        st.pending.windowIndices[idx] = item.windowIndex;
        st.pending.actionIds[idx] = item.actionId;
        st.pending.windowKeys[idx] = item.windowKey;
        st.pending.phases[idx] = item.phase;
      }
    },
    hashState(h): number {
      const { count, entities, actionIds, windowKeys, windowIndices, phases } = st.pending;
      const acc = { h: fnvMixU32(fnvMixU32(h, st.frozen ? 1 : 0), count) };
      for (let i = 0; i < count; i += 1) {
        const ids = fnvMixString(fnvMixString(fnvMixU32(acc.h, entities[i] ?? 0), actionIds[i] ?? ""), windowKeys[i] ?? "");
        acc.h = fnvMixString(fnvMixU32(ids, windowIndices[i] ?? 0), phases[i] ?? "exit");
      }
      return acc.h;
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
  save(): ReadonlyArray<SavedLeaseEntry>;
  load(entries: ReadonlyArray<SavedLeaseEntry>): void;
  hashState(h: number, tags: RefTagSet): number;
}

export function makeTagLeasePool(initialCap = 64): TagLeasePool {
  const cap = Math.max(16, initialCap);
  const st = {
    cap,
    used: 0,
    freeHead: -1,
    entities: new Uint32Array(cap),
    scopes: new Int32Array(cap),
    tagBits: new Uint32Array(cap),
    gens: new Uint32Array(cap),
    next: new Int32Array(cap),
  };
  const headByEntity = new Map<number, number>();

  function allocSlot(): number {
    if (st.freeHead !== -1) {
      const idx = st.freeHead;
      st.freeHead = st.next[idx] ?? -1;
      return idx;
    }
    if (st.used >= st.cap) {
      st.cap *= 2;
      st.entities = growU32(st.entities, st.cap);
      st.scopes = growI32(st.scopes, st.cap);
      st.tagBits = growU32(st.tagBits, st.cap);
      st.gens = growU32(st.gens, st.cap);
      st.next = growI32(st.next, st.cap);
    }
    const idx = st.used;
    st.used += 1;
    return idx;
  }

  function freeSlot(idx: number): void {
    st.entities[idx] = 0;
    st.next[idx] = st.freeHead;
    st.freeHead = idx;
  }

  return {
    push(entity, scopeId, tagBit, gen): void {
      const idx = allocSlot();
      st.entities[idx] = entity;
      st.scopes[idx] = scopeId;
      st.tagBits[idx] = tagBit;
      st.gens[idx] = gen;
      const head = headByEntity.get(entity);
      st.next[idx] = head === undefined ? -1 : head;
      headByEntity.set(entity, idx);
    },
    revokeScope(entity, scopeId, tags): void {
      for (let cur = headByEntity.get(entity) ?? -1, prev = -1, nxt = -1; cur !== -1; cur = nxt) {
        nxt = st.next[cur] ?? -1;
        if (st.scopes[cur] !== scopeId) {
          prev = cur;
          continue;
        }
        if (prev !== -1) st.next[prev] = nxt;
        else if (nxt === -1) headByEntity.delete(entity);
        else headByEntity.set(entity, nxt);
        const bit = st.tagBits[cur] ?? 0;
        const gen = st.gens[cur] ?? 0;
        freeSlot(cur);
        tags.releaseBit(entity, bit, gen);
      }
    },
    revokeAll(entity, tags): void {
      const head = headByEntity.get(entity);
      if (head === undefined) return;
      headByEntity.delete(entity);
      for (let cur = head, nxt = -1; cur !== -1; cur = nxt) {
        nxt = st.next[cur] ?? -1;
        const bit = st.tagBits[cur] ?? 0;
        const gen = st.gens[cur] ?? 0;
        freeSlot(cur);
        tags.releaseBit(entity, bit, gen);
      }
    },
    hasImplied(entity, targetBit, implies, minScope = -1): boolean {
      for (let cur = headByEntity.get(entity) ?? -1; cur !== -1; cur = st.next[cur] ?? -1) {
        if ((st.scopes[cur] ?? 0) >= minScope && implies(st.tagBits[cur] ?? 0, targetBit)) return true;
      }
      return false;
    },
    save(): ReadonlyArray<SavedLeaseEntry> {
      const out: SavedLeaseEntry[] = [];
      for (const head of headByEntity.values()) {
        const chain: SavedLeaseEntry[] = [];
        for (let cur = head; cur !== -1; cur = st.next[cur] ?? -1) {
          chain.push({ entity: st.entities[cur] ?? 0, scope: st.scopes[cur] ?? 0, bit: st.tagBits[cur] ?? 0, gen: st.gens[cur] ?? 0 });
        }
        // Save tail-to-head so push on load restores identical intrusive order!
        for (let i = chain.length - 1; i >= 0; i -= 1) {
          const item = chain[i];
          if (item !== undefined) out.push(item);
        }
      }
      return out;
    },
    load(entries): void {
      st.used = 0;
      st.freeHead = -1;
      headByEntity.clear();
      for (const e of entries) this.push(entityId(e.entity), e.scope, e.bit, e.gen);
    },
    hashState(h, tags): number {
      // Hash EVERY lease (including stale ones that still affect `hasImplied` cancel checks!) with its `current` flag!
      for (let i = 0, sum = 0, total = 0; ; i += 1) {
        if (i === st.used) return fnvMixU32(fnvMixU32(h, total), sum);
        const raw = st.entities[i] ?? 0;
        if (raw === 0) continue;
        const bit = st.tagBits[i] ?? 0;
        const current = tags.isGenerationCurrent(entityId(raw), bit, st.gens[i] ?? 0) ? 1 : 0;
        total += 1;
        const itemH = fnvMixU32(fnvMixU32(fnvMixU32(fnvMixU32(FNV_OFFSET_BASIS, raw), (st.scopes[i] ?? 0) >>> 0), bit), current);
        sum = mixUnordered(sum, itemH);
      }
    },
  };
}

export interface TimedTagPool {
  schedule(entity: EntityId, tagBit: number, gen: number, expireTick: number, onExpire?: () => void): number;
  cancel(timerId: number): void;
  ticksLeft(
    entity: EntityId,
    tagBit: number,
    nowTick: SimTick,
    tags: RefTagSet,
    implies?: (bit: number, targetBit: number) => boolean,
  ): number;
  expireDue(tick: SimTick, tags: RefTagSet): void;
  clearEntity(entity: EntityId): void;
  save(): ReadonlyArray<SavedTimedTagEntry>;
  load(entries: ReadonlyArray<SavedTimedTagEntry>): void;
  hashState(h: number, tags: RefTagSet): number;
}

export function makeTimedTagPool(initialCap = 64): TimedTagPool {
  const cap = Math.max(16, initialCap);
  const st = {
    cap,
    count: 0,
    nextTimerId: 1,
    timerIds: new Uint32Array(cap),
    entities: new Uint32Array(cap),
    tagBits: new Uint32Array(cap),
    gens: new Uint32Array(cap),
    expireTicks: new Float64Array(cap),
  };
  const callbacks: Array<(() => void) | undefined> = new Array<(() => void) | undefined>(st.cap).fill(undefined);

  function swapRemove(i: number): void {
    const last = st.count - 1;
    if (i !== last) {
      st.timerIds[i] = st.timerIds[last] ?? 0;
      st.entities[i] = st.entities[last] ?? 0;
      st.tagBits[i] = st.tagBits[last] ?? 0;
      st.gens[i] = st.gens[last] ?? 0;
      st.expireTicks[i] = st.expireTicks[last] ?? 0;
      callbacks[i] = callbacks[last];
    }
    callbacks[last] = undefined;
    st.count -= 1;
  }

  return {
    schedule(entity, tagBit, gen, expireTick, onExpire): number {
      if (st.count >= st.cap) {
        const prev = st.cap;
        st.cap *= 2;
        st.timerIds = growU32(st.timerIds, st.cap);
        st.entities = growU32(st.entities, st.cap);
        st.tagBits = growU32(st.tagBits, st.cap);
        st.gens = growU32(st.gens, st.cap);
        st.expireTicks = growF64(st.expireTicks, st.cap);
        for (let i = prev; i < st.cap; i += 1) callbacks.push(undefined);
      }
      const id = st.nextTimerId;
      st.nextTimerId = st.nextTimerId === 0xffff_ffff ? 1 : st.nextTimerId + 1;
      st.timerIds[st.count] = id;
      st.entities[st.count] = entity;
      st.tagBits[st.count] = tagBit;
      st.gens[st.count] = gen;
      st.expireTicks[st.count] = expireTick;
      callbacks[st.count] = onExpire;
      st.count += 1;
      return id;
    },
    cancel(timerId): void {
      for (let i = st.count - 1; i >= 0; i -= 1) {
        if (st.timerIds[i] === timerId) {
          swapRemove(i);
          return;
        }
      }
    },
    ticksLeft(entity, tagBit, nowTick, tags, implies): number {
      for (let i = 0, best = 0; ; i += 1) {
        if (i === st.count) return best;
        if (st.entities[i] !== entity) continue;
        const bit = st.tagBits[i] ?? 0;
        if (implies === undefined ? bit !== tagBit : !implies(bit, tagBit)) continue;
        if (!tags.isGenerationCurrent(entity, bit, st.gens[i] ?? 0)) continue;
        const left = Math.max(0, (st.expireTicks[i] ?? 0) - nowTick);
        if (left > best) best = left;
      }
    },
    expireDue(tick, tags): void {
      if (st.count === 0) return;
      for (let i = st.count - 1; i >= 0; i -= 1) {
        const exp = st.expireTicks[i] ?? 0;
        const raw = st.entities[i] ?? 0;
        const bit = st.tagBits[i] ?? 0;
        const gen = st.gens[i] ?? 0;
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
      for (let i = st.count - 1; i >= 0; i -= 1) {
        if (st.entities[i] === entity) swapRemove(i);
      }
    },
    save(): ReadonlyArray<SavedTimedTagEntry> {
      const out: SavedTimedTagEntry[] = [];
      for (let i = 0; i < st.count; i += 1) {
        out.push({ entity: st.entities[i] ?? 0, bit: st.tagBits[i] ?? 0, gen: st.gens[i] ?? 0, expireTick: st.expireTicks[i] ?? 0 });
      }
      return out;
    },
    load(entries): void {
      st.count = 0;
      st.nextTimerId = 1;
      callbacks.fill(undefined);
      for (const e of entries) this.schedule(entityId(e.entity), e.bit, e.gen, e.expireTick);
    },
    hashState(h, tags): number {
      for (let i = 0, sum = 0, live = 0; ; i += 1) {
        if (i === st.count) return fnvMixU32(fnvMixU32(h, live), sum);
        const raw = st.entities[i] ?? 0;
        const bit = st.tagBits[i] ?? 0;
        if (raw === 0 || !tags.isGenerationCurrent(entityId(raw), bit, st.gens[i] ?? 0)) continue;
        live += 1;
        sum = mixUnordered(sum, fnvMixU53(fnvMixU32(fnvMixU32(FNV_OFFSET_BASIS, raw), bit), st.expireTicks[i] ?? 0));
      }
    },
  };
}
