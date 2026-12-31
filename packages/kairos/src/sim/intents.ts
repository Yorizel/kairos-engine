// kairos/sim/intents — Single globally-ordered IntentQueue (tick, controller, seq), SequenceGraph (_dag), O(1) Possession, full StateHash.

import { Graph } from "effect";
import {
  controllerId,
  entityId,
  type ControllerId,
  type EntityId,
  type SimTick,
} from "../protocol/ids.ts";
import { compareIntentEnvelope, type IntentEnvelope } from "../protocol/intent.ts";
import { fnvMixF64, fnvMixString, fnvMixU32, fnvMixU53 } from "../protocol/snapshot.ts";
import { compileDag } from "./_dag.ts";

export interface SequenceGraph {
  readonly nodes: ReadonlyArray<string>;
  readonly order: ReadonlyArray<string>;
  has(node: string): boolean;
  canFollow(from: string, to: string): boolean;
  nextOf(from: string): ReadonlyArray<string>;
}

export interface Possession {
  possess(controller: ControllerId, entity: EntityId): void;
  release(controller: ControllerId): void;
  entityOf(controller: ControllerId): EntityId | 0;
  controllerOf(entity: EntityId): ControllerId | 0;
  hashState(h: number): number;
}

export interface IntentScheduler {
  readonly size: number;
  readonly sequences: SequenceGraph;
  readonly possession: Possession;
  push(envelope: IntentEnvelope): void;
  drainDue(tick: SimTick, visit: (envelope: IntentEnvelope) => void): number;
  clear(): void;
  hashState(h: number, scratch: DataView): number;
}

function sortEnvelopesInPlace(items: IntentEnvelope[]): void {
  for (let i = 1; i < items.length; i += 1) {
    const key = items[i];
    if (key === undefined) continue;
    let j = i - 1;
    while (j >= 0) {
      const prev = items[j];
      if (prev === undefined || compareIntentEnvelope(prev, key) <= 0) break;
      items[j + 1] = prev;
      j -= 1;
    }
    items[j + 1] = key;
  }
}

export function compileSequenceGraph(
  nodes: ReadonlyArray<string>,
  edges: ReadonlyArray<readonly [string, string]>,
): SequenceGraph {
  const dag = compileDag(nodes, edges, "SequenceGraph");
  const nextByIndex: string[][] = Array.from({ length: nodes.length }, () => []);
  for (const [from, to] of edges) {
    const fromIdx = dag.indexByName.get(from);
    const list = fromIdx === undefined ? undefined : nextByIndex[fromIdx];
    if (list !== undefined && !list.includes(to)) list.push(to);
  }
  const empty: ReadonlyArray<string> = [];

  return {
    nodes,
    order: dag.order,
    has: (node) => dag.indexByName.has(node),
    canFollow(from: string, to: string): boolean {
      const fromIdx = dag.indexByName.get(from);
      const toIdx = dag.indexByName.get(to);
      if (fromIdx === undefined || toIdx === undefined) return false;
      const fromNode = dag.nodeIndices[fromIdx];
      const toNode = dag.nodeIndices[toIdx];
      return fromNode !== undefined && toNode !== undefined && Graph.hasEdge(dag.graph, fromNode, toNode);
    },
    nextOf(from: string): ReadonlyArray<string> {
      const fromIdx = dag.indexByName.get(from);
      return fromIdx === undefined ? empty : (nextByIndex[fromIdx] ?? empty);
    },
  };
}

export function makePossession(): Possession {
  const controllerToEntity = new Map<number, number>();
  const entityToController = new Map<number, number>();
  return {
    possess(controller: ControllerId, entity: EntityId): void {
      const previousEntity = controllerToEntity.get(controller);
      if (previousEntity !== undefined) entityToController.delete(previousEntity);
      const previousController = entityToController.get(entity);
      if (previousController !== undefined) controllerToEntity.delete(previousController);
      controllerToEntity.set(controller, entity);
      entityToController.set(entity, controller);
    },
    release(controller: ControllerId): void {
      const entity = controllerToEntity.get(controller);
      if (entity !== undefined) entityToController.delete(entity);
      controllerToEntity.delete(controller);
    },
    entityOf(controller: ControllerId): EntityId | 0 {
      const entity = controllerToEntity.get(controller);
      return entity === undefined ? 0 : entityId(entity);
    },
    controllerOf(entity: EntityId): ControllerId | 0 {
      const controller = entityToController.get(entity);
      return controller === undefined ? 0 : controllerId(controller);
    },
    hashState(h: number): number {
      const controllers = Array.from(controllerToEntity.keys()).toSorted((a, b) => a - b);
      let acc = fnvMixU32(h, controllers.length);
      for (const c of controllers) {
        acc = fnvMixU32(acc, c);
        acc = fnvMixU32(acc, controllerToEntity.get(c) ?? 0);
      }
      return acc;
    },
  };
}

function hashEnvelope(h: number, env: IntentEnvelope, scratch: DataView): number {
  let acc = fnvMixU53(h, env.tick);
  acc = fnvMixU32(acc, env.controller);
  acc = fnvMixU32(acc, env.seq);
  const intent = env.intent;
  switch (intent.kind) {
    case "discrete":
      acc = fnvMixString(fnvMixU32(acc, 1), intent.actionId);
      return fnvMixU32(acc, intent.pressed ? 1 : 0);
    case "analog":
      acc = fnvMixString(fnvMixU32(acc, 2), intent.axisId);
      acc = fnvMixF64(acc, intent.x, scratch);
      acc = fnvMixF64(acc, intent.y, scratch);
      return fnvMixF64(acc, intent.magnitude, scratch);
    case "lineDrag":
      acc = fnvMixString(fnvMixString(fnvMixU32(acc, 3), intent.dragId), intent.phase);
      acc = fnvMixF64(fnvMixF64(fnvMixF64(acc, intent.start.x, scratch), intent.start.y, scratch), intent.start.z, scratch);
      return fnvMixF64(fnvMixF64(fnvMixF64(acc, intent.end.x, scratch), intent.end.y, scratch), intent.end.z, scratch);
  }
}

function compactHead(items: IntentEnvelope[], count: number): void {
  const remaining = items.length - count;
  for (let i = 0; i < remaining; i += 1) {
    const moved = items[count + i];
    if (moved !== undefined) items[i] = moved;
  }
  items.length = remaining;
}

export function makeIntentScheduler(sequences: SequenceGraph, capacity = 512): IntentScheduler {
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new RangeError(`Invalid IntentScheduler capacity: ${String(capacity)}`);
  }
  const items: IntentEnvelope[] = [];
  const possession = makePossession();

  return {
    get size(): number {
      return items.length;
    },
    sequences,
    possession,
    push(envelope: IntentEnvelope): void {
      if (items.length >= capacity) throw new RangeError(`IntentScheduler capacity exceeded: ${String(capacity)}`);
      items.push(envelope);
    },
    drainDue(tick: SimTick, visit: (envelope: IntentEnvelope) => void): number {
      if (items.length === 0) return 0;
      sortEnvelopesInPlace(items);
      let dueCount = 0;
      try {
        while (dueCount < items.length) {
          const item = items[dueCount];
          if (item === undefined || item.tick > tick) break;
          dueCount += 1;
          visit(item);
        }
      } finally {
        if (dueCount > 0) compactHead(items, dueCount);
      }
      return dueCount;
    },
    clear(): void {
      items.length = 0;
    },
    hashState(h: number, scratch: DataView): number {
      let acc = possession.hashState(h);
      const sorted = items.toSorted(compareIntentEnvelope);
      acc = fnvMixU32(acc, sorted.length);
      for (const env of sorted) acc = hashEnvelope(acc, env, scratch);
      return acc;
    },
  };
}
