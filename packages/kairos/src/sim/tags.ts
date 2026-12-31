// kairos/sim/tags — TagGraph DAG via _dag + Graph.dfs, arbitrary multi-word bitsets, generation-safe TagLease, optional TagQuery.

import { Graph } from "effect";
import type { EntityId } from "../protocol/ids.ts";
import { fnvMixU32 } from "../protocol/snapshot.ts";
import { compileDag } from "./_dag.ts";

export interface TagLease {
  readonly entity: EntityId;
  readonly tag: string;
  readonly revoked: boolean;
  revoke(): void;
}

export interface TagQuery {
  readonly all?: ReadonlyArray<string>;
  readonly any?: ReadonlyArray<string>;
  readonly none?: ReadonlyArray<string>;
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
  acquireBit(entity: EntityId, bit: number): number;
  releaseBit(entity: EntityId, bit: number, generation: number): void;
  count(entity: EntityId, tag: string): number;
  has(entity: EntityId, tag: string): boolean;
  matches(entity: EntityId, query: TagQuery): boolean;
  applyRules(entity: EntityId, rules: ReadonlyArray<InteractionRule>): void;
  clear(entity: EntityId): void;
  hashState(h: number, entities: Uint32Array, entityCount: number): number;
}

export function compileTagGraph(
  tags: ReadonlyArray<string>,
  edges: ReadonlyArray<readonly [string, string]>,
): TagGraph {
  const dag = compileDag(tags, edges, "TagGraph");
  const wordCount = Math.ceil(tags.length / 32);
  const impliedWords = new Uint32Array(tags.length * wordCount);

  for (let i = 0; i < tags.length; i += 1) {
    const startNode = dag.nodeIndices[i];
    if (startNode === undefined) continue;
    const rowBase = i * wordCount;
    for (const reachableName of Graph.values(Graph.dfs(dag.graph, { start: [startNode] }))) {
      const bitIdx = dag.indexByName.get(reachableName);
      if (bitIdx === undefined) continue;
      const w = bitIdx >>> 5;
      const mask = (1 << (bitIdx & 31)) >>> 0;
      impliedWords[rowBase + w] = ((impliedWords[rowBase + w] ?? 0) | mask) >>> 0;
    }
  }

  return {
    tags,
    order: dag.order,
    wordCount,
    bitOf(tag: string): number {
      const bit = dag.indexByName.get(tag);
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

export function makeRefTagSet(graph: TagGraph, isAlive?: (entity: EntityId) => boolean): RefTagSet {
  const entities = new Map<number, EntityTags>();
  const tagCount = graph.tags.length;
  const wordCount = graph.wordCount;

  function stateOf(entity: EntityId): EntityTags {
    const existing = entities.get(entity);
    if (existing !== undefined) return existing;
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
      if ((state.counts[i] ?? 0) === 0) continue;
      for (let w = 0; w < wordCount; w += 1) {
        state.bits[w] = ((state.bits[w] ?? 0) | graph.impliedWord(i, w)) >>> 0;
      }
    }
  }

  function hasBit(state: EntityTags | undefined, bit: number): boolean {
    if (state === undefined) return false;
    return (((state.bits[bit >>> 5] ?? 0) >>> (bit & 31)) & 1) === 1;
  }

  return {
    acquireBit(entity: EntityId, bit: number): number {
      if (isAlive !== undefined && !isAlive(entity)) {
        throw new RangeError(`Cannot add tag bit ${String(bit)} to dead entity ${String(entity)}`);
      }
      const state = stateOf(entity);
      const next = (state.counts[bit] ?? 0) + 1;
      if (next > 0xffff) throw new RangeError(`Tag ref-count overflow at bit ${String(bit)}`);
      state.counts[bit] = next;
      rebuild(state);
      return state.generations[bit] ?? 0;
    },
    releaseBit(entity: EntityId, bit: number, generation: number): void {
      const state = entities.get(entity);
      if (state === undefined || (state.generations[bit] ?? 0) !== generation) return;
      const current = state.counts[bit] ?? 0;
      if (current > 0) {
        state.counts[bit] = current - 1;
        rebuild(state);
      }
    },
    add(entity: EntityId, tag: string): TagLease {
      const bit = graph.bitOf(tag);
      const leaseGen = this.acquireBit(entity, bit);
      const state = stateOf(entity);
      let revoked = false;
      return {
        entity,
        tag,
        get revoked(): boolean {
          return revoked || (state.generations[bit] ?? 0) !== leaseGen;
        },
        revoke(): void {
          if (revoked) return;
          revoked = true;
          if ((state.generations[bit] ?? 0) !== leaseGen) return;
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
      return state === undefined ? 0 : (state.counts[graph.bitOf(tag)] ?? 0);
    },
    has(entity: EntityId, tag: string): boolean {
      return hasBit(entities.get(entity), graph.bitOf(tag));
    },
    matches(entity: EntityId, query: TagQuery): boolean {
      const state = entities.get(entity);
      if (query.all !== undefined) {
        for (let i = 0; i < query.all.length; i += 1) {
          const tag = query.all[i];
          if (tag !== undefined && !hasBit(state, graph.bitOf(tag))) return false;
        }
      }
      if (query.any !== undefined && query.any.length > 0) {
        let matched = false;
        for (let i = 0; i < query.any.length; i += 1) {
          const tag = query.any[i];
          if (tag !== undefined && hasBit(state, graph.bitOf(tag))) {
            matched = true;
            break;
          }
        }
        if (!matched) return false;
      }
      if (query.none !== undefined) {
        for (let i = 0; i < query.none.length; i += 1) {
          const tag = query.none[i];
          if (tag !== undefined && hasBit(state, graph.bitOf(tag))) return false;
        }
      }
      return true;
    },
    applyRules(entity: EntityId, rules: ReadonlyArray<InteractionRule>): void {
      const state = entities.get(entity);
      if (state === undefined || rules.length === 0) return;
      const maxPasses = rules.length + 1;
      for (let pass = 0; pass < maxPasses; pass += 1) {
        let changed = false;
        for (let r = 0; r < rules.length; r += 1) {
          const rule = rules[r];
          if (rule === undefined || rule.kind !== "cancels") continue;
          if (!hasBit(state, graph.bitOf(rule.when))) continue;
          const targetBit = graph.bitOf(rule.target);
          for (let i = 0; i < tagCount; i += 1) {
            if ((state.counts[i] ?? 0) > 0 && graph.implies(i, targetBit)) {
              state.counts[i] = 0;
              state.generations[i] = ((state.generations[i] ?? 0) + 1) >>> 0;
              changed = true;
            }
          }
        }
        if (!changed) break;
        rebuild(state);
      }
    },
    clear(entity: EntityId): void {
      const state = entities.get(entity);
      if (state === undefined) return;
      for (let i = 0; i < tagCount; i += 1) {
        if ((state.counts[i] ?? 0) > 0) {
          state.counts[i] = 0;
          state.generations[i] = ((state.generations[i] ?? 0) + 1) >>> 0;
        }
      }
      state.bits.fill(0);
      entities.delete(entity);
    },
    hashState(h: number, entityIds: Uint32Array, entityCount: number): number {
      let acc = fnvMixU32(h, tagCount);
      for (let i = 0; i < entityCount; i += 1) {
        const id = entityIds[i] ?? 0;
        const state = entities.get(id);
        for (let w = 0; w < wordCount; w += 1) {
          acc = fnvMixU32(acc, state === undefined ? 0 : (state.bits[w] ?? 0));
        }
        for (let t = 0; t < tagCount; t += 1) {
          acc = fnvMixU32(acc, state === undefined ? 0 : (state.counts[t] ?? 0));
        }
      }
      return acc;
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
    if (rule === undefined || rule.kind !== "blocks") continue;
    if (graph.implies(candidateBit, graph.bitOf(rule.target)) && tags.has(entity, rule.when)) {
      return false;
    }
  }
  return true;
}
