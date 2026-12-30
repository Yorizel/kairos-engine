// kairos/sim/tags — TagGraph DAG via effect/Graph (dfs + topo), arbitrary multi-word bitsets, RefTagSet with generation-safe TagLease, TagQuery, InteractionRule.

import { Graph } from "effect";
import type { EntityId } from "../protocol/ids.ts";

export interface TagLease {
  readonly entity: EntityId;
  readonly tag: string;
  readonly revoked: boolean;
  revoke(): void;
}

export interface TagQuery {
  readonly all: ReadonlyArray<string>;
  readonly any: ReadonlyArray<string>;
  readonly none: ReadonlyArray<string>;
}

export type InteractionKind = "blocks" | "cancels";

export interface InteractionRule {
  readonly when: string;
  readonly target: string;
  readonly kind: InteractionKind;
}

export interface TagGraph {
  readonly tags: ReadonlyArray<string>;
  readonly order: ReadonlyArray<string>;
  readonly wordCount: number;
  bitOf(tag: string): number;
  impliedWord(tagBit: number, word: number): number;
  implies(tagBit: number, targetBit: number): boolean;
}

export interface RefTagSet {
  add(entity: EntityId, tag: string): TagLease;
  count(entity: EntityId, tag: string): number;
  has(entity: EntityId, tag: string): boolean;
  matches(entity: EntityId, query: TagQuery): boolean;
  applyRules(entity: EntityId, rules: ReadonlyArray<InteractionRule>): void;
  clear(entity: EntityId): void;
}

export function compileTagGraph(
  tags: ReadonlyArray<string>,
  edges: ReadonlyArray<readonly [string, string]>,
): TagGraph {
  if (tags.length === 0) {
    throw new RangeError("TagGraph requires at least one tag");
  }
  const indexByName = new Map<string, number>();
  for (let i = 0; i < tags.length; i += 1) {
    const tag = tags[i];
    if (tag === undefined || tag.trim().length === 0) {
      throw new RangeError("Invalid tag name");
    }
    if (indexByName.has(tag)) {
      throw new RangeError(`Duplicate tag "${tag}"`);
    }
    indexByName.set(tag, i);
  }

  const graph = Graph.directed<string, string>((mutable) => {
    for (const tag of tags) {
      Graph.addNode(mutable, tag);
    }
    for (const edge of edges) {
      const from = indexByName.get(edge[0]);
      const to = indexByName.get(edge[1]);
      if (from === undefined || to === undefined) {
        throw new RangeError(`TagGraph edge references unknown tag "${edge[0]}" -> "${edge[1]}"`);
      }
      Graph.addEdge(mutable, from, to, "implies");
    }
    return undefined;
  });

  if (!Graph.isAcyclic(graph)) {
    throw new RangeError("TagGraph must be a DAG");
  }

  const wordCount = Math.ceil(tags.length / 32);
  // Flat table: impliedWords[tagBit * wordCount + w]
  const impliedWords = new Uint32Array(tags.length * wordCount);
  for (let i = 0; i < tags.length; i += 1) {
    const rowBase = i * wordCount;
    for (const reachable of Graph.indices(Graph.dfs(graph, { start: [i] }))) {
      const w = reachable >>> 5;
      const bit = reachable & 31;
      impliedWords[rowBase + w] = ((impliedWords[rowBase + w] ?? 0) | ((1 << bit) >>> 0)) >>> 0;
    }
  }

  const order: string[] = [];
  for (const index of Graph.indices(Graph.topo(graph))) {
    const name = tags[index];
    if (name !== undefined) {
      order.push(name);
    }
  }

  return {
    tags,
    order,
    wordCount,
    bitOf(tag: string): number {
      const bit = indexByName.get(tag);
      if (bit === undefined) {
        throw new RangeError(`Unknown tag "${tag}"`);
      }
      return bit;
    },
    impliedWord(tagBit: number, word: number): number {
      return impliedWords[tagBit * wordCount + word] ?? 0;
    },
    implies(tagBit: number, targetBit: number): boolean {
      const w = targetBit >>> 5;
      const mask = (1 << (targetBit & 31)) >>> 0;
      return ((impliedWords[tagBit * wordCount + w] ?? 0) & mask) !== 0;
    },
  };
}

interface EntityTags {
  readonly counts: Uint16Array;
  readonly generations: Uint32Array;
  readonly bits: Uint32Array;
}

export function makeRefTagSet(graph: TagGraph): RefTagSet {
  const entities = new Map<number, EntityTags>();
  const tagCount = graph.tags.length;
  const wordCount = graph.wordCount;

  function stateOf(entity: EntityId): EntityTags {
    const existing = entities.get(entity);
    if (existing !== undefined) {
      return existing;
    }
    const created: EntityTags = {
      counts: new Uint16Array(tagCount),
      generations: new Uint32Array(tagCount),
      bits: new Uint32Array(wordCount),
    };
    entities.set(entity, created);
    return created;
  }

  function rebuild(state: EntityTags): void {
    state.bits.fill(0);
    for (let i = 0; i < tagCount; i += 1) {
      if ((state.counts[i] ?? 0) === 0) {
        continue;
      }
      for (let w = 0; w < wordCount; w += 1) {
        state.bits[w] = ((state.bits[w] ?? 0) | graph.impliedWord(i, w)) >>> 0;
      }
    }
  }

  function hasBit(state: EntityTags | undefined, bit: number): boolean {
    if (state === undefined) {
      return false;
    }
    const w = bit >>> 5;
    const mask = (1 << (bit & 31)) >>> 0;
    return ((state.bits[w] ?? 0) & mask) !== 0;
  }

  return {
    add(entity: EntityId, tag: string): TagLease {
      const bit = graph.bitOf(tag);
      const state = stateOf(entity);
      const next = (state.counts[bit] ?? 0) + 1;
      if (next > 0xffff) {
        throw new RangeError(`Tag ref-count overflow for "${tag}"`);
      }
      state.counts[bit] = next;
      const leaseGen = state.generations[bit] ?? 0;
      rebuild(state);
      let revoked = false;
      return {
        entity,
        tag,
        get revoked(): boolean {
          return revoked || (state.generations[bit] ?? 0) !== leaseGen;
        },
        revoke(): void {
          if (revoked) {
            return;
          }
          revoked = true;
          // Stale lease from before a cancel/clear must NOT decrement a newer lease!
          if ((state.generations[bit] ?? 0) !== leaseGen) {
            return;
          }
          const current = state.counts[bit] ?? 0;
          if (current > 0) {
            state.counts[bit] = current - 1;
            rebuild(state);
          }
        },
      };
    },
    count(entity: EntityId, tag: string): number {
      const state = entities.get(entity);
      if (state === undefined) {
        return 0;
      }
      return state.counts[graph.bitOf(tag)] ?? 0;
    },
    has(entity: EntityId, tag: string): boolean {
      return hasBit(entities.get(entity), graph.bitOf(tag));
    },
    matches(entity: EntityId, query: TagQuery): boolean {
      const state = entities.get(entity);
      for (let i = 0; i < query.all.length; i += 1) {
        const tag = query.all[i];
        if (tag !== undefined && !hasBit(state, graph.bitOf(tag))) {
          return false;
        }
      }
      if (query.any.length > 0) {
        let matched = false;
        for (let i = 0; i < query.any.length; i += 1) {
          const tag = query.any[i];
          if (tag !== undefined && hasBit(state, graph.bitOf(tag))) {
            matched = true;
            break;
          }
        }
        if (!matched) {
          return false;
        }
      }
      for (let i = 0; i < query.none.length; i += 1) {
        const tag = query.none[i];
        if (tag !== undefined && hasBit(state, graph.bitOf(tag))) {
          return false;
        }
      }
      return true;
    },
    applyRules(entity: EntityId, rules: ReadonlyArray<InteractionRule>): void {
      const state = entities.get(entity);
      if (state === undefined || rules.length === 0) {
        return;
      }
      // Run bounded fixed-point so rule ordering is deterministic and implied tags are canceled too
      const maxPasses = rules.length + 1;
      for (let pass = 0; pass < maxPasses; pass += 1) {
        let changed = false;
        for (let r = 0; r < rules.length; r += 1) {
          const rule = rules[r];
          if (rule === undefined || rule.kind !== "cancels") {
            continue;
          }
          const whenBit = graph.bitOf(rule.when);
          if (!hasBit(state, whenBit)) {
            continue;
          }
          const targetBit = graph.bitOf(rule.target);
          // Cancel every active direct tag that implies targetBit (including targetBit itself)
          for (let i = 0; i < tagCount; i += 1) {
            if ((state.counts[i] ?? 0) > 0 && graph.implies(i, targetBit)) {
              state.counts[i] = 0;
              state.generations[i] = ((state.generations[i] ?? 0) + 1) >>> 0;
              changed = true;
            }
          }
        }
        if (!changed) {
          break;
        }
        rebuild(state);
      }
    },
    clear(entity: EntityId): void {
      const state = entities.get(entity);
      if (state === undefined) {
        return;
      }
      for (let i = 0; i < tagCount; i += 1) {
        if ((state.counts[i] ?? 0) > 0) {
          state.counts[i] = 0;
          state.generations[i] = ((state.generations[i] ?? 0) + 1) >>> 0;
        }
      }
      state.bits.fill(0);
      entities.delete(entity);
    },
  };
}

export function canAddTag(
  tags: RefTagSet,
  graph: TagGraph,
  entity: EntityId,
  candidate: string,
  rules: ReadonlyArray<InteractionRule>,
): boolean {
  const candidateBit = graph.bitOf(candidate);
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (rule === undefined || rule.kind !== "blocks") {
      continue;
    }
    const targetBit = graph.bitOf(rule.target);
    if (graph.implies(candidateBit, targetBit) && tags.has(entity, rule.when)) {
      return false;
    }
  }
  return true;
}
