// kairos/sim/actions — ActionTable, ActionPatch, ActiveWindow (with declarative grantTags), zero-alloc SoA ActionRuntime.

import { entityId, type EntityId, type SimTick } from "../protocol/ids.ts";
import { fnvMixF64, fnvMixU32 } from "../protocol/snapshot.ts";
import { growF64, growU32 } from "./_storage.ts";

export const MAX_ACTION_WINDOWS = 32;

export interface ActiveWindow {
  readonly key: string;
  readonly fromTick: number;
  readonly toTick: number;
  readonly grantTags: ReadonlyArray<string>;
}

export interface ActiveWindowSpec {
  readonly key: string;
  readonly fromTick: number;
  readonly toTick: number;
  readonly grantTags?: ReadonlyArray<string>;
}

export interface ActionDef {
  readonly id: string;
  readonly duration: number;
  readonly windows: ReadonlyArray<ActiveWindow>;
  readonly blockedByTags: ReadonlyArray<string>;
}

export interface ActionPatch {
  readonly id: string;
  readonly actionId: string;
  readonly durationDelta: number;
}

export interface ActionTable {
  readonly actions: ReadonlyArray<ActionDef>;
  indexOf(id: string): number;
  has(id: string): boolean;
  action(id: string): ActionDef;
}

export interface WindowHooks {
  onEnter(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number, tick: SimTick): void;
  onExit(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number, tick: SimTick): void;
}

export interface ActionRuntime {
  readonly table: ActionTable;
  start(entity: EntityId, actionId: string, tick: SimTick): void;
  cancel(entity: EntityId, tick: SimTick): void;
  advance(tick: SimTick): void;
  isActive(entity: EntityId): boolean;
  activeAction(entity: EntityId): string | undefined;
  hashState(h: number, entities: Uint32Array, entityCount: number, scratch: DataView): number;
}

export function defineAction(
  id: string,
  duration: number,
  windows: ReadonlyArray<ActiveWindowSpec>,
  blockedByTags: ReadonlyArray<string> = [],
): ActionDef {
  if (id.trim().length === 0) {
    throw new RangeError(`Invalid action id: "${id}"`);
  }
  if (!Number.isInteger(duration) || duration <= 0) {
    throw new RangeError(`Invalid action duration: ${String(duration)}`);
  }
  if (windows.length > MAX_ACTION_WINDOWS) {
    throw new RangeError(`Action "${id}" exceeds max ${String(MAX_ACTION_WINDOWS)} windows`);
  }
  const compiled: ActiveWindow[] = [];
  for (const w of windows) {
    if (w.key.trim().length === 0) throw new RangeError("Invalid ActiveWindow key");
    if (!Number.isInteger(w.fromTick) || !Number.isInteger(w.toTick) || w.fromTick < 0) {
      throw new RangeError(`Invalid ActiveWindow bounds on "${w.key}"`);
    }
    if (w.toTick < w.fromTick || w.toTick > duration) {
      throw new RangeError(`ActiveWindow "${w.key}" exceeds action duration`);
    }
    compiled.push({
      key: w.key,
      fromTick: w.fromTick,
      toTick: w.toTick,
      grantTags: w.grantTags ?? [],
    });
  }
  return { id, duration, windows: compiled, blockedByTags };
}

export function definePatch(id: string, actionId: string, durationDelta: number): ActionPatch {
  if (id.trim().length === 0 || actionId.trim().length === 0) {
    throw new RangeError("Invalid ActionPatch id");
  }
  if (!Number.isInteger(durationDelta)) {
    throw new RangeError(`Invalid ActionPatch durationDelta: ${String(durationDelta)}`);
  }
  return { id, actionId, durationDelta };
}

export function applyActionPatches(action: ActionDef, patches: ReadonlyArray<ActionPatch>): ActionDef {
  let duration = action.duration;
  for (const patch of patches) {
    if (patch.actionId === action.id) duration += patch.durationDelta;
  }
  if (duration <= 0) {
    throw new RangeError(`Patched action "${action.id}" duration must remain > 0 (got ${String(duration)})`);
  }
  const clampedWindows: ActiveWindow[] = [];
  for (const w of action.windows) {
    const toTick = Math.min(w.toTick, duration);
    clampedWindows.push({
      key: w.key,
      fromTick: Math.min(w.fromTick, toTick),
      toTick,
      grantTags: w.grantTags,
    });
  }
  return { id: action.id, duration, windows: clampedWindows, blockedByTags: action.blockedByTags };
}

export function compileActionTable(actions: ReadonlyArray<ActionDef>): ActionTable {
  const indexById = new Map<string, number>();
  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i];
    if (action === undefined) throw new RangeError("Invalid ActionDef");
    if (indexById.has(action.id)) throw new RangeError(`Duplicate action "${action.id}"`);
    indexById.set(action.id, i);
  }
  return {
    actions,
    has(id: string): boolean {
      return indexById.has(id);
    },
    indexOf(id: string): number {
      const idx = indexById.get(id);
      if (idx === undefined) throw new RangeError(`Unknown action "${id}"`);
      return idx;
    },
    action(id: string): ActionDef {
      const idx = indexById.get(id);
      const found = idx === undefined ? undefined : actions[idx];
      if (found === undefined) throw new RangeError(`Unknown action "${id}"`);
      return found;
    },
  };
}

export function makeActionRuntime(
  table: ActionTable,
  hooks: WindowHooks,
  initialCapacity = 64,
  isAlive?: (entity: EntityId) => boolean,
): ActionRuntime {
  let capacity = Math.max(16, initialCapacity);
  let count = 0;
  let nextGen = 1;

  let entityArr: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);
  let actionIdxArr: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);
  let startTickArr: Float64Array<ArrayBuffer> = new Float64Array(capacity);
  let durationArr: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);
  let enteredMaskArr: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);
  let exitedMaskArr: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);
  let genArr: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);

  let iterEntities: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);
  let iterGens: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);

  const slotByEntity = new Map<number, number>();

  function grow(): void {
    const next = capacity * 2;
    entityArr = growU32(entityArr, next);
    actionIdxArr = growU32(actionIdxArr, next);
    startTickArr = growF64(startTickArr, next);
    durationArr = growU32(durationArr, next);
    enteredMaskArr = growU32(enteredMaskArr, next);
    exitedMaskArr = growU32(exitedMaskArr, next);
    genArr = growU32(genArr, next);
    // Preserve snapshot buffers if grow() happens mid-advance()!
    iterEntities = growU32(iterEntities, next);
    iterGens = growU32(iterGens, next);
    capacity = next;
  }

  function removeSlot(slot: number): void {
    const id = entityArr[slot] ?? 0;
    const last = count - 1;
    if (slot !== last) {
      const movedId = entityArr[last] ?? 0;
      entityArr[slot] = movedId;
      actionIdxArr[slot] = actionIdxArr[last] ?? 0;
      startTickArr[slot] = startTickArr[last] ?? 0;
      durationArr[slot] = durationArr[last] ?? 0;
      enteredMaskArr[slot] = enteredMaskArr[last] ?? 0;
      exitedMaskArr[slot] = exitedMaskArr[last] ?? 0;
      genArr[slot] = genArr[last] ?? 0;
      slotByEntity.set(movedId, slot);
    }
    entityArr[last] = 0;
    genArr[last] = 0;
    slotByEntity.delete(id);
    count -= 1;
  }

  function detachAndClose(entity: EntityId, tick: SimTick): void {
    const slot = slotByEntity.get(entity);
    if (slot === undefined) return;
    const actionIdx = actionIdxArr[slot] ?? 0;
    const enteredMask = enteredMaskArr[slot] ?? 0;
    const exitedMask = exitedMaskArr[slot] ?? 0;
    removeSlot(slot);

    const action = table.actions[actionIdx];
    if (action === undefined) return;
    let pendingMask = (enteredMask & ~exitedMask) >>> 0;
    if (pendingMask === 0) return;
    for (let i = 0; i < action.windows.length; i += 1) {
      const bit = (1 << i) >>> 0;
      if ((pendingMask & bit) !== 0) {
        pendingMask = (pendingMask & ~bit) >>> 0;
        const w = action.windows[i];
        if (w !== undefined) {
          hooks.onExit(entity, action.id, w, i, tick);
        }
      }
    }
  }

  return {
    table,
    start(entity: EntityId, actionId: string, tick: SimTick): void {
      if (isAlive !== undefined && !isAlive(entity)) {
        throw new RangeError(`Cannot start action "${actionId}" on dead entity ${String(entity)}`);
      }
      // Validate actionId BEFORE detaching any live action so unknown actionId never corrupts state!
      const actionIdx = table.indexOf(actionId);
      const action = table.actions[actionIdx];
      if (action === undefined) throw new RangeError(`Unknown action "${actionId}"`);

      let guard = 0;
      while (slotByEntity.has(entity)) {
        guard += 1;
        if (guard > 16) {
          throw new RangeError(`Re-entrant ActionRuntime.start() loop detected on entity ${String(entity)}`);
        }
        detachAndClose(entity, tick);
      }
      if (count >= capacity) grow();
      const slot = count;
      const gen = nextGen;
      nextGen = nextGen === 0xffff_ffff ? 1 : nextGen + 1;
      entityArr[slot] = entity;
      actionIdxArr[slot] = actionIdx;
      startTickArr[slot] = tick;
      durationArr[slot] = action.duration;
      enteredMaskArr[slot] = 0;
      exitedMaskArr[slot] = 0;
      genArr[slot] = gen;
      slotByEntity.set(entity, slot);
      count += 1;
    },
    cancel(entity: EntityId, tick: SimTick): void {
      detachAndClose(entity, tick);
    },
    advance(tick: SimTick): void {
      const iterCount = count;
      if (iterCount === 0) return;
      for (let i = 0; i < iterCount; i += 1) {
        iterEntities[i] = entityArr[i] ?? 0;
        iterGens[i] = genArr[i] ?? 0;
      }

      for (let idx = 0; idx < iterCount; idx += 1) {
        const rawEntity = iterEntities[idx] ?? 0;
        const expectedGen = iterGens[idx] ?? 0;
        let slot = slotByEntity.get(rawEntity);
        if (slot === undefined || genArr[slot] !== expectedGen) continue;
        const entity = entityId(rawEntity);
        const action = table.actions[actionIdxArr[slot] ?? 0];
        if (action === undefined) continue;
        const local = tick - (startTickArr[slot] ?? 0);
        const duration = durationArr[slot] ?? 0;

        let invalidated = false;
        for (let i = 0; i < action.windows.length; i += 1) {
          const w = action.windows[i];
          if (w === undefined) continue;
          const bit = (1 << i) >>> 0;
          if (local >= w.fromTick && ((enteredMaskArr[slot] ?? 0) & bit) === 0) {
            enteredMaskArr[slot] = ((enteredMaskArr[slot] ?? 0) | bit) >>> 0;
            hooks.onEnter(entity, action.id, w, i, tick);
            slot = slotByEntity.get(rawEntity);
            if (slot === undefined || genArr[slot] !== expectedGen) {
              invalidated = true;
              break;
            }
          }
          if (
            local >= w.toTick &&
            ((enteredMaskArr[slot] ?? 0) & bit) !== 0 &&
            ((exitedMaskArr[slot] ?? 0) & bit) === 0
          ) {
            exitedMaskArr[slot] = ((exitedMaskArr[slot] ?? 0) | bit) >>> 0;
            hooks.onExit(entity, action.id, w, i, tick);
            slot = slotByEntity.get(rawEntity);
            if (slot === undefined || genArr[slot] !== expectedGen) {
              invalidated = true;
              break;
            }
          }
        }

        if (!invalidated && local >= duration) {
          slot = slotByEntity.get(rawEntity);
          if (slot !== undefined && genArr[slot] === expectedGen) {
            detachAndClose(entity, tick);
          }
        }
      }
    },
    isActive(entity: EntityId): boolean {
      return slotByEntity.has(entity);
    },
    activeAction(entity: EntityId): string | undefined {
      const slot = slotByEntity.get(entity);
      return slot === undefined ? undefined : table.actions[actionIdxArr[slot] ?? 0]?.id;
    },
    hashState(h: number, worldEntities: Uint32Array, worldEntityCount: number, scratch: DataView): number {
      let acc = fnvMixU32(h, count);
      for (let i = 0; i < worldEntityCount; i += 1) {
        const id = worldEntities[i] ?? 0;
        const slot = slotByEntity.get(id);
        if (slot === undefined) {
          acc = fnvMixU32(acc, 0);
          continue;
        }
        acc = fnvMixU32(acc, id);
        acc = fnvMixU32(acc, (actionIdxArr[slot] ?? 0) + 1);
        acc = fnvMixF64(acc, startTickArr[slot] ?? 0, scratch);
        acc = fnvMixU32(acc, enteredMaskArr[slot] ?? 0);
        acc = fnvMixU32(acc, exitedMaskArr[slot] ?? 0);
      }
      return acc;
    },
  };
}
