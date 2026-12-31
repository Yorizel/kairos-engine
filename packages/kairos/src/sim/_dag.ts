// Internal DAG compiler over effect/Graph — shared by tags, stats, and intents (not exported publicly).

import { Graph } from "effect";

export interface CompiledDag {
  readonly names: ReadonlyArray<string>;
  readonly indexByName: ReadonlyMap<string, number>;
  readonly nodeIndices: ReadonlyArray<Graph.NodeIndex>;
  readonly graph: Graph.DirectedGraph<string, number>;
  readonly order: ReadonlyArray<string>;
  readonly orderIndices: Uint32Array<ArrayBuffer>;
  isReachable(fromIdx: number, toIdx: number): boolean;
}

export function compileDag(
  names: ReadonlyArray<string>,
  edges: ReadonlyArray<readonly [string, string]>,
  label: string,
): CompiledDag {
  const indexByName = new Map<string, number>();
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    if (name === undefined || name.trim().length === 0) {
      throw new RangeError(`Invalid ${label} node name`);
    }
    if (indexByName.has(name)) {
      throw new RangeError(`Duplicate ${label} node "${name}"`);
    }
    indexByName.set(name, i);
  }

  const nodeIndices: Graph.NodeIndex[] = [];
  const graph = Graph.directed<string, number>((mutable) => {
    for (const name of names) {
      nodeIndices.push(Graph.addNode(mutable, name));
    }
    for (const [fromName, toName] of edges) {
      const fromIdx = indexByName.get(fromName);
      const toIdx = indexByName.get(toName);
      if (fromIdx === undefined || toIdx === undefined) {
        throw new RangeError(`${label} edge references unknown node "${fromName}" -> "${toName}"`);
      }
      const fromNode = nodeIndices[fromIdx];
      const toNode = nodeIndices[toIdx];
      if (fromNode === undefined || toNode === undefined) {
        throw new RangeError(`${label} missing NodeIndex for "${fromName}" -> "${toName}"`);
      }
      Graph.addEdge(mutable, fromNode, toNode, 1);
    }
    return undefined;
  });

  if (!Graph.isAcyclic(graph)) {
    throw new RangeError(`${label} must be a DAG`);
  }

  const order: string[] = [];
  const orderIndices = new Uint32Array(names.length);
  let k = 0;
  for (const name of Graph.values(Graph.topo(graph))) {
    order.push(name);
    const idx = indexByName.get(name);
    if (idx !== undefined) {
      orderIndices[k] = idx;
      k += 1;
    }
  }

  return {
    names,
    indexByName,
    nodeIndices,
    graph,
    order,
    orderIndices,
    isReachable(fromIdx: number, toIdx: number): boolean {
      const fromNode = nodeIndices[fromIdx];
      const toNode = nodeIndices[toIdx];
      if (fromNode === undefined || toNode === undefined || fromIdx === toIdx) {
        return false;
      }
      return Graph.hasPath(graph, fromNode, toNode);
    },
  };
}
