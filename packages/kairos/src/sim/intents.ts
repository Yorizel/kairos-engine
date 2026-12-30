// kairos/sim/intents — Tick-gated IntentBuffer, SequenceGraph (effect/Graph), LaneScheduler, O(1) Possession.

import { Graph, Option } from "effect";
import {
  controllerId,
  entityId,
  type ControllerId,
  type EntityId,
  type SimTick,
} from "../protocol/ids.ts";
import { compareIntentEnvelope, type IntentEnvelope } from "../protocol/intent.ts";

export interface IntentBuffer {
  readonly size: number;
  push(envelope: IntentEnvelope): void;
  drainDue(tick: SimTick, visit: (envelope: IntentEnvelope) => void): number;
  clear(): void;
}

export interface SequenceGraph {
  readonly nodes: ReadonlyArray<string>;
  readonly order: ReadonlyArray<string>;
  canFollow(from: string, to: string): boolean;
}

export interface LaneScheduler {
  readonly laneCount: number;
  assign(controller: ControllerId): number;
  enqueue(envelope: IntentEnvelope): void;
  drainDue(tick: SimTick, visit: (envelope: IntentEnvelope) => void): number;
  drainLane(lane: number, tick: SimTick, out: IntentEnvelope[]): number;
}

export interface Possession {
  possess(controller: ControllerId, entity: EntityId): void;
  release(controller: ControllerId): void;
  entityOf(controller: ControllerId): EntityId | 0;
  controllerOf(entity: EntityId): ControllerId | 0;
}

export interface IntentScheduler {
  readonly buffer: IntentBuffer;
  readonly sequences: SequenceGraph;
  readonly lanes: LaneScheduler;
  readonly possession: Possession;
}

// In-place zero-alloc insertion sort (optimal for small per-tick intent queues)
function sortEnvelopesInPlace(items: IntentEnvelope[]): void {
  for (let i = 1; i < items.length; i += 1) {
    const key = items[i];
    if (key === undefined) {
      continue;
    }
    let j = i - 1;
    while (j >= 0) {
      const prev = items[j];
      if (prev === undefined || compareIntentEnvelope(prev, key) <= 0) {
        break;
      }
      items[j + 1] = prev;
      j -= 1;
    }
    items[j + 1] = key;
  }
}

export function makeIntentBuffer(capacity: number): IntentBuffer {
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new RangeError(`Invalid IntentBuffer capacity: ${String(capacity)}`);
  }
  const items: IntentEnvelope[] = [];
  return {
    get size(): number {
      return items.length;
    },
    push(envelope: IntentEnvelope): void {
      if (items.length >= capacity) {
        throw new RangeError(`IntentBuffer capacity exceeded: ${String(capacity)}`);
      }
      items.push(envelope);
    },
    drainDue(tick: SimTick, visit: (envelope: IntentEnvelope) => void): number {
      if (items.length === 0) {
        return 0;
      }
      sortEnvelopesInPlace(items);
      let dueCount = 0;
      while (dueCount < items.length) {
        const item = items[dueCount];
        if (item === undefined || item.tick > tick) {
          break;
        }
        visit(item);
        dueCount += 1;
      }
      if (dueCount > 0) {
        const remaining = items.length - dueCount;
        for (let i = 0; i < remaining; i += 1) {
          const moved = items[dueCount + i];
          if (moved !== undefined) {
            items[i] = moved;
          }
        }
        items.length = remaining;
      }
      return dueCount;
    },
    clear(): void {
      items.length = 0;
    },
  };
}

function nodeName(graph: Graph.DirectedGraph<string, string>, index: Graph.NodeIndex): string {
  const node = Graph.getNode(graph, index);
  if (Option.isNone(node)) {
    throw new RangeError(`Missing SequenceGraph node ${String(index)}`);
  }
  return node.value;
}

export function compileSequenceGraph(
  nodes: ReadonlyArray<string>,
  edges: ReadonlyArray<readonly [string, string]>,
): SequenceGraph {
  const indexByName = new Map<string, number>();
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node === undefined || node.trim().length === 0) {
      throw new RangeError("Invalid SequenceGraph node");
    }
    if (indexByName.has(node)) {
      throw new RangeError(`Duplicate sequence node "${node}"`);
    }
    indexByName.set(node, i);
  }
  const graph = Graph.directed<string, string>((mutable) => {
    for (const node of nodes) {
      Graph.addNode(mutable, node);
    }
    for (const edge of edges) {
      const from = indexByName.get(edge[0]);
      const to = indexByName.get(edge[1]);
      if (from === undefined || to === undefined) {
        throw new RangeError(`SequenceGraph edge references unknown node "${edge[0]}" -> "${edge[1]}"`);
      }
      Graph.addEdge(mutable, from, to, "then");
    }
    return undefined;
  });
  if (!Graph.isAcyclic(graph)) {
    throw new RangeError("SequenceGraph must be a DAG");
  }
  const order: string[] = [];
  for (const index of Graph.indices(Graph.topo(graph))) {
    order.push(nodeName(graph, index));
  }
  return {
    nodes,
    order,
    canFollow(from: string, to: string): boolean {
      const fromIdx = indexByName.get(from);
      const toIdx = indexByName.get(to);
      if (fromIdx === undefined || toIdx === undefined) {
        return false;
      }
      return Graph.hasEdge(graph, fromIdx, toIdx);
    },
  };
}

export function makeLaneScheduler(laneCount: number, capacityPerLane: number): LaneScheduler {
  if (!Number.isInteger(laneCount) || laneCount <= 0) {
    throw new RangeError(`Invalid laneCount: ${String(laneCount)}`);
  }
  if (!Number.isInteger(capacityPerLane) || capacityPerLane <= 0) {
    throw new RangeError(`Invalid capacityPerLane: ${String(capacityPerLane)}`);
  }
  const lanes: IntentEnvelope[][] = [];
  for (let i = 0; i < laneCount; i += 1) {
    lanes.push([]);
  }
  return {
    laneCount,
    assign(controller: ControllerId): number {
      return controller % laneCount;
    },
    enqueue(envelope: IntentEnvelope): void {
      const lane = envelope.controller % laneCount;
      const bucket = lanes[lane];
      if (bucket === undefined) {
        throw new RangeError(`Unknown lane ${String(lane)}`);
      }
      if (bucket.length >= capacityPerLane) {
        throw new RangeError(`Lane ${String(lane)} capacity exceeded`);
      }
      bucket.push(envelope);
    },
    drainDue(tick: SimTick, visit: (envelope: IntentEnvelope) => void): number {
      let total = 0;
      for (let lane = 0; lane < laneCount; lane += 1) {
        const bucket = lanes[lane];
        if (bucket === undefined || bucket.length === 0) {
          continue;
        }
        sortEnvelopesInPlace(bucket);
        let dueCount = 0;
        while (dueCount < bucket.length) {
          const item = bucket[dueCount];
          if (item === undefined || item.tick > tick) {
            break;
          }
          visit(item);
          dueCount += 1;
        }
        if (dueCount > 0) {
          const remaining = bucket.length - dueCount;
          for (let i = 0; i < remaining; i += 1) {
            const moved = bucket[dueCount + i];
            if (moved !== undefined) {
              bucket[i] = moved;
            }
          }
          bucket.length = remaining;
          total += dueCount;
        }
      }
      return total;
    },
    drainLane(lane: number, tick: SimTick, out: IntentEnvelope[]): number {
      const bucket = lanes[lane];
      if (bucket === undefined) {
        throw new RangeError(`Unknown lane ${String(lane)}`);
      }
      if (bucket.length === 0) {
        return 0;
      }
      sortEnvelopesInPlace(bucket);
      let dueCount = 0;
      while (dueCount < bucket.length) {
        const item = bucket[dueCount];
        if (item === undefined || item.tick > tick) {
          break;
        }
        if (dueCount >= out.length) {
          throw new RangeError(`Lane drain buffer too small: ${String(out.length)}`);
        }
        out[dueCount] = item;
        dueCount += 1;
      }
      if (dueCount > 0) {
        const remaining = bucket.length - dueCount;
        for (let i = 0; i < remaining; i += 1) {
          const moved = bucket[dueCount + i];
          if (moved !== undefined) {
            bucket[i] = moved;
          }
        }
        bucket.length = remaining;
      }
      return dueCount;
    },
  };
}

export function makePossession(): Possession {
  const controllerToEntity = new Map<number, number>();
  const entityToController = new Map<number, number>();
  return {
    possess(controller: ControllerId, entity: EntityId): void {
      const previousEntity = controllerToEntity.get(controller);
      if (previousEntity !== undefined) {
        entityToController.delete(previousEntity);
      }
      const previousController = entityToController.get(entity);
      if (previousController !== undefined) {
        controllerToEntity.delete(previousController);
      }
      controllerToEntity.set(controller, entity);
      entityToController.set(entity, controller);
    },
    release(controller: ControllerId): void {
      const entity = controllerToEntity.get(controller);
      if (entity !== undefined) {
        entityToController.delete(entity);
      }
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
  };
}

export function makeIntentScheduler(
  sequences: SequenceGraph,
  laneCount = 4,
  capacity = 256,
): IntentScheduler {
  return {
    buffer: makeIntentBuffer(capacity),
    sequences,
    lanes: makeLaneScheduler(laneCount, capacity),
    possession: makePossession(),
  };
}
