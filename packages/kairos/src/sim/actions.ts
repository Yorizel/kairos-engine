// kairos/sim/actions — ActionGraph (effect/Graph), ActionPatch, zero-alloc SoA ActionRuntime with re-entrancy-safe ActiveWindow cleanup.

import { Graph } from "effect";
import { entityId, type EntityId, type SimTick } from "../protocol/ids.ts";

export const MAX_ACTION_WINDOWS = 32;

export interface ActiveWindow {
  readonly key: string;
  readonly exitKey: string;
  readonly fromTick: number;
  readonly toTick: number;
}

export interface ActiveWindowSpec {
  readonly key: string;
  readonly fromTick: number;
  readonly toTick: number;
}

export interface ActionDef {
  readonly id: string;
  readonly duration: number;
  readonly windows: ReadonlyArray<ActiveWindow>;
}

export interface ActionPatch {
  readonly id: string;
  readonly actionId: string;
  readonly durationDelta: number;
}

export interface ActionGraph {
  readonly actions: ReadonlyArray<ActionDef>;
  readonly order: ReadonlyArray<string>;
  indexOf(id: string): number;
  has(id: string): boolean;
  action(id: string): ActionDef;
}

export interface WindowHooks {
  onEnter(entity: EntityId, actionId: string, key: string, tick: SimTick): void;
  onExit(entity: EntityId, actionId: string, exitKey: string, tick: SimTick): void;
}

export interface ActionRuntime {
  readonly graph: ActionGraph;
  start(entity: EntityId, actionId: string, tick: SimTick): void;
  cancel(entity: EntityId, tick: SimTick): void;
  advance(tick: SimTick): void;
  isActive(entity: EntityId): boolean;
  activeAction(entity: EntityId): string | undefined;
  enteredWindows(entity: EntityId): ReadonlyArray<string>;
}

export function defineAction(id: string, duration: number, windows: ReadonlyArray<ActiveWindowSpec>): ActionDef {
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
    if (w.key.trim().length === 0) {
      throw new RangeError("Invalid ActiveWindow key");
    }
    if (!Number.isInteger(w.fromTick) || !Number.isInteger(w.toTick) || w.fromTick < 0) {
      throw new RangeError(`Invalid ActiveWindow bounds on "${w.key}"`);
    }
    if (w.toTick < w.fromTick || w.toTick > duration) {
      throw new RangeError(`ActiveWindow "${w.key}" exceeds action duration`);
    }
    compiled.push({
      key: w.key,
      exitKey: `${w.key}:exit`,
      fromTick: w.fromTick,
      toTick: w.toTick,
    });
  }
  return { id, duration, windows: compiled };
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
    if (patch.actionId === action.id) {
      duration += patch.durationDelta;
    }
  }
  if (duration <= 0) {
    throw new RangeError(`Patched action "${action.id}" duration must remain > 0 (got ${String(duration)})`);
  }
  const clampedWindows: ActiveWindow[] = [];
  for (const w of action.windows) {
    const toTick = Math.min(w.toTick, duration);
    const fromTick = Math.min(w.fromTick, toTick);
    clampedWindows.push({
      key: w.key,
      exitKey: w.exitKey,
      fromTick,
      toTick,
    });
  }
  return { id: action.id, duration, windows: clampedWindows };
}

export function compileActionGraph(
  actions: ReadonlyArray<ActionDef>,
  edges: ReadonlyArray<readonly [string, string]>,
): ActionGraph {
  const indexById = new Map<string, number>();
  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i];
    if (action === undefined) {
      throw new RangeError("Invalid ActionDef");
    }
    if (indexById.has(action.id)) {
      throw new RangeError(`Duplicate action "${action.id}"`);
    }
    indexById.set(action.id, i);
  }
  const graph = Graph.directed<string, string>((mutable) => {
    for (const action of actions) {
      Graph.addNode(mutable, action.id);
    }
    for (const edge of edges) {
      const from = indexById.get(edge[0]);
      const to = indexById.get(edge[1]);
      if (from === undefined || to === undefined) {
        throw new RangeError(`ActionGraph edge references unknown action "${edge[0]}" -> "${edge[1]}"`);
      }
      Graph.addEdge(mutable, from, to, "then");
    }
    return undefined;
  });
  if (!Graph.isAcyclic(graph)) {
    throw new RangeError("ActionGraph must be a DAG");
  }
  const order: string[] = [];
  for (const index of Graph.indices(Graph.topo(graph))) {
    const def = actions[index];
    if (def !== undefined) {
      order.push(def.id);
    }
  }
  return {
    actions,
    order,
    has(id: string): boolean {
      return indexById.has(id);
    },
    indexOf(id: string): number {
      const index = indexById.get(id);
      if (index === undefined) {
        throw new RangeError(`Unknown action "${id}"`);
      }
      return index;
    },
    action(id: string): ActionDef {
      const index = indexById.get(id);
      const found = index === undefined ? undefined : actions[index];
      if (found === undefined) {
        throw new RangeError(`Unknown action "${id}"`);
      }
      return found;
    },
  };
}

function growU32(src: Uint32Array<ArrayBuffer>, next: number): Uint32Array<ArrayBuffer> {
  const out = new Uint32Array(next);
  out.set(src);
  return out;
}

function growF64(src: Float64Array<ArrayBuffer>, next: number): Float64Array<ArrayBuffer> {
  const out = new Float64Array(next);
  out.set(src);
  return out;
}

export function makeActionRuntime(graph: ActionGraph, hooks: WindowHooks, initialCapacity = 64): ActionRuntime {
  let capacity = Math.max(16, initialCapacity);
  let count = 0;
  let nextGen = 1;

  // Dense SoA pool of active action instances — zero per-tick allocations!
  let entityArr = new Uint32Array(capacity);
  let actionIdxArr = new Uint32Array(capacity);
  let startTickArr = new Float64Array(capacity);
  let durationArr = new Uint32Array(capacity);
  let enteredMaskArr = new Uint32Array(capacity);
  let exitedMaskArr = new Uint32Array(capacity);
  let genArr = new Uint32Array(capacity);

  // Snapshot scratch for re-entrancy-safe iteration in advance()
  let iterEntities = new Uint32Array(capacity);
  let iterGens = new Uint32Array(capacity);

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
    iterEntities = new Uint32Array(next);
    iterGens = new Uint32Array(next);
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
    if (slot === undefined) {
      return;
    }
    const actionIdx = actionIdxArr[slot] ?? 0;
    const enteredMask = enteredMaskArr[slot] ?? 0;
    const exitedMask = exitedMaskArr[slot] ?? 0;
    // Remove BEFORE firing hooks so re-entrant cancel() or start() cannot double-close or recurse!
    removeSlot(slot);

    const action = graph.actions[actionIdx];
    if (action === undefined) {
      return;
    }
    let pendingMask = (enteredMask & ~exitedMask) >>> 0;
    if (pendingMask === 0) {
      return;
    }
    for (let i = 0; i < action.windows.length; i += 1) {
      const bit = (1 << i) >>> 0;
      if ((pendingMask & bit) !== 0) {
        pendingMask = (pendingMask & ~bit) >>> 0;
        const w = action.windows[i];
        if (w !== undefined) {
          hooks.onExit(entity, action.id, w.exitKey, tick);
        }
      }
    }
  }

  return {
    graph,
    start(entity: EntityId, actionId: string, tick: SimTick): void {
      if (slotByEntity.has(entity)) {
        detachAndClose(entity, tick);
      }
      const actionIdx = graph.indexOf(actionId);
      const action = graph.actions[actionIdx];
      if (action === undefined) {
        throw new RangeError(`Unknown action "${actionId}"`);
      }
      if (count >= capacity) {
        grow();
      }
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
      if (iterCount === 0) {
        return;
      }
      for (let i = 0; i < iterCount; i += 1) {
        iterEntities[i] = entityArr[i] ?? 0;
        iterGens[i] = genArr[i] ?? 0;
      }

      for (let idx = 0; idx < iterCount; idx += 1) {
        const rawEntity = iterEntities[idx] ?? 0;
        const expectedGen = iterGens[idx] ?? 0;
        let slot = slotByEntity.get(rawEntity);
        if (slot === undefined || genArr[slot] !== expectedGen) {
          continue;
        }
        const entity = entityId(rawEntity);
        const actionIdx = actionIdxArr[slot] ?? 0;
        const action = graph.actions[actionIdx];
        if (action === undefined) {
          continue;
        }
        const local = tick - (startTickArr[slot] ?? 0);
        const duration = durationArr[slot] ?? 0;

        let invalidated = false;
        for (let i = 0; i < action.windows.length; i += 1) {
          const w = action.windows[i];
          if (w === undefined) {
            continue;
          }
          const bit = (1 << i) >>> 0;
          if (local >= w.fromTick && ((enteredMaskArr[slot] ?? 0) & bit) === 0) {
            enteredMaskArr[slot] = ((enteredMaskArr[slot] ?? 0) | bit) >>> 0;
            hooks.onEnter(entity, action.id, w.key, tick);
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
            // Mark exited BEFORE firing onExit so re-entrant cancel() cannot double-fire!
            exitedMaskArr[slot] = ((exitedMaskArr[slot] ?? 0) | bit) >>> 0;
            hooks.onExit(entity, action.id, w.exitKey, tick);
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
      if (slot === undefined) {
        return undefined;
      }
      return graph.actions[actionIdxArr[slot] ?? 0]?.id;
    },
    enteredWindows(entity: EntityId): ReadonlyArray<string> {
      const slot = slotByEntity.get(entity);
      if (slot === undefined) {
        return [];
      }
      const action = graph.actions[actionIdxArr[slot] ?? 0];
      if (action === undefined) {
        return [];
      }
      const enteredMask = enteredMaskArr[slot] ?? 0;
      const exitedMask = exitedMaskArr[slot] ?? 0;
      const out: string[] = [];
      for (let i = 0; i < action.windows.length; i += 1) {
        const bit = (1 << i) >>> 0;
        if ((enteredMask & bit) !== 0 && (exitedMask & bit) === 0) {
          const w = action.windows[i];
          if (w !== undefined) {
            out.push(w.key);
          }
        }
      }
      return out;
    },
  };
}
