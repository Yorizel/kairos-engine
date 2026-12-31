// kairos/sim/intents — Single globally-ordered IntentQueue (tick, controller, seq), SequenceGraph (_dag), O(1) Possession.

import { Graph } from "effect";
import {
  controllerId,
  entityId,
  type ControllerId,
  type EntityId,
  type SimTick,
} from "../protocol/ids.ts";
import { compareIntentEnvelope, type IntentEnvelope } from "../protocol/intent.ts";
import { fnvMixU32 } from "../protocol/snapshot.ts";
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
    if (fromIdx !== undefined) {
      const list = nextByIndex[fromIdx];
      if (list !== undefined && !list.includes(to)) list.push(to);
    }
  }
  const empty: ReadonlyArray<string> = [];

  return {
    nodes,
    order: dag.order,
    has(node: string): boolean {
      return dag.indexByName.has(node);
    },
    canFollow(from: string, to: string): boolean {
      const fromIdx = dag.indexByName.get(from);
      const toIdx = dag.indexByName.get(to);
      if (fromIdx === undefined || toIdx === undefined) return false;
      const fromNode = dag.nodeIndices[fromIdx];
      const toNode = dag.nodeIndices[toIdx];
      if (fromNode === undefined || toNode === undefined) return false;
      return Graph.hasEdge(dag.graph, fromNode, toNode);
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
      const controllers = Array.from(controllerToEntity.keys()).sort((a, b) => a - b);
      let acc = fnvMixU32(h, controllers.length);
      for (const c of controllers) {
        acc = fnvMixU32(acc, c);
        acc = fnvMixU32(acc, controllerToEntity.get(c) ?? 0);
      }
      return acc;
    },
  };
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
      if (items.length >= capacity) {
        throw new RangeError(`IntentScheduler capacity exceeded: ${String(capacity)}`);
      }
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
        if (dueCount > 0) {
          const remaining = items.length - dueCount;
          for (let i = 0; i < remaining; i += 1) {
            const moved = items[dueCount + i];
            if (moved !== undefined) items[i] = moved;
          }
          items.length = remaining;
        }
      }
      return dueCount;
    },
    clear(): void {
      items.length = 0;
    },
  };
}
