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
  isGenerationCurrent(entity: EntityId, bit: number, generation: number): boolean;
  count(entity: EntityId, tag: string): number;
  has(entity: EntityId, tag: string): boolean;
  matches(entity: EntityId, query: TagQuery): boolean;
  applyRules(entity: EntityId, rules: ReadonlyArray<InteractionRule>, onCancelBit?: (targetBit: number) => void): void;
  clear(entity: EntityId): void;
  remove(entity: EntityId): void;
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
      impliedWords[rowBase + w] = ((impliedWords[rowBase + w] ?? 0) | ((1 << (bitIdx & 31)) >>> 0)) >>> 0;
    }
  }

  return {
    tags,
    order: dag.order,
    wordCount,
    bitOf(tag: string): number {
      const bit = dag.indexByName.get(tag);
      if (bit === undefined) throw new RangeError(`Unknown tag "${tag}"`);
      return bit;
    },
    impliedWord: (tagBit, word) => impliedWords[tagBit * wordCount + word] ?? 0,
    implies(tagBit, targetBit): boolean {
      const w = targetBit >>> 5;
      return ((impliedWords[tagBit * wordCount + w] ?? 0) & ((1 << (targetBit & 31)) >>> 0)) !== 0;
    },
  };
}

interface EntityTags {
  readonly counts: Uint16Array;
  readonly generations: Uint32Array;
  readonly bits: Uint32Array;
}

function rebuildBits(graph: TagGraph, state: EntityTags): void {
  state.bits.fill(0);
  for (let i = 0; i < graph.tags.length; i += 1) {
    if ((state.counts[i] ?? 0) === 0) continue;
    for (let w = 0; w < graph.wordCount; w += 1) {
      state.bits[w] = ((state.bits[w] ?? 0) | graph.impliedWord(i, w)) >>> 0;
    }
  }
}

const hasBit = (state: EntityTags | undefined, bit: number): boolean =>
  state !== undefined && (((state.bits[bit >>> 5] ?? 0) >>> (bit & 31)) & 1) === 1;

function cancelMatchingBits(graph: TagGraph, state: EntityTags, targetBit: number): boolean {
  let changed = false;
  for (let i = 0; i < graph.tags.length; i += 1) {
    if ((state.counts[i] ?? 0) > 0 && graph.implies(i, targetBit)) {
      state.counts[i] = 0;
      state.generations[i] = ((state.generations[i] ?? 0) + 1) >>> 0;
      changed = true;
    }
  }
  return changed;
}

function matchesQuery(graph: TagGraph, state: EntityTags | undefined, query: TagQuery): boolean {
  for (const tag of query.all ?? []) {
    if (!hasBit(state, graph.bitOf(tag))) return false;
  }
  if (query.any !== undefined && query.any.length > 0) {
    let matched = false;
    for (const tag of query.any) {
      if (hasBit(state, graph.bitOf(tag))) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  for (const tag of query.none ?? []) {
    if (hasBit(state, graph.bitOf(tag))) return false;
  }
  return true;
}

function runCancelPass(
  graph: TagGraph,
  state: EntityTags,
  rules: ReadonlyArray<InteractionRule>,
  cancelledTargets: number[],
): boolean {
  let changed = false;
  for (const rule of rules) {
    if (rule.kind !== "cancels" || !hasBit(state, graph.bitOf(rule.when))) continue;
    const targetBit = graph.bitOf(rule.target);
    if (!cancelMatchingBits(graph, state, targetBit)) continue;
    changed = true;
    if (!cancelledTargets.includes(targetBit)) cancelledTargets.push(targetBit);
  }
  return changed;
}

function applyRulesToEntity(
  graph: TagGraph,
  state: EntityTags | undefined,
  rules: ReadonlyArray<InteractionRule>,
  onCancelBit: ((targetBit: number) => void) | undefined,
): void {
  if (state === undefined || rules.length === 0) return;
  const cancelledTargets: number[] = [];
  for (let pass = 0; pass <= rules.length; pass += 1) {
    if (!runCancelPass(graph, state, rules, cancelledTargets)) break;
    rebuildBits(graph, state);
  }
  if (onCancelBit !== undefined) {
    for (const bit of cancelledTargets) onCancelBit(bit);
  }
}

export function makeRefTagSet(graph: TagGraph, isAlive?: (entity: EntityId) => boolean): RefTagSet {
  const entities = new Map<number, EntityTags>();
  const tagCount = graph.tags.length;
  const wordCount = graph.wordCount;

  function stateOf(entity: EntityId): EntityTags {
    let existing = entities.get(entity);
    if (existing === undefined) {
      existing = { counts: new Uint16Array(tagCount), generations: new Uint32Array(tagCount), bits: new Uint32Array(wordCount) };
      entities.set(entity, existing);
    }
    return existing;
  }

  return {
    acquireBit(entity, bit): number {
      if (isAlive !== undefined && !isAlive(entity)) {
        throw new RangeError(`Cannot add tag bit ${String(bit)} to dead entity ${String(entity)}`);
      }
      const state = stateOf(entity);
      const next = (state.counts[bit] ?? 0) + 1;
      if (next > 0xffff) throw new RangeError(`Tag ref-count overflow at bit ${String(bit)}`);
      state.counts[bit] = next;
      rebuildBits(graph, state);
      return state.generations[bit] ?? 0;
    },
    releaseBit(entity, bit, generation): void {
      const state = entities.get(entity);
      if (state === undefined || (state.generations[bit] ?? 0) !== generation) return;
      const current = state.counts[bit] ?? 0;
      if (current > 0) {
        const next = current - 1;
        state.counts[bit] = next;
        if (next === 0) state.generations[bit] = ((state.generations[bit] ?? 0) + 1) >>> 0;
        rebuildBits(graph, state);
      }
    },
    isGenerationCurrent(entity, bit, generation): boolean {
      const state = entities.get(entity);
      return state !== undefined && (state.counts[bit] ?? 0) > 0 && (state.generations[bit] ?? 0) === generation;
    },
    add(entity, tag): TagLease {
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
            rebuildBits(graph, state);
          }
        },
      };
    },
    count: (entity, tag) => entities.get(entity)?.counts[graph.bitOf(tag)] ?? 0,
    has: (entity, tag) => hasBit(entities.get(entity), graph.bitOf(tag)),
    matches: (entity, query) => matchesQuery(graph, entities.get(entity), query),
    applyRules(entity, rules, onCancelBit): void {
      applyRulesToEntity(graph, entities.get(entity), rules, onCancelBit);
    },
    clear(entity): void {
      const state = entities.get(entity);
      if (state === undefined) return;
      for (let i = 0; i < tagCount; i += 1) {
        if ((state.counts[i] ?? 0) > 0) {
          state.counts[i] = 0;
          state.generations[i] = ((state.generations[i] ?? 0) + 1) >>> 0;
        }
      }
      state.bits.fill(0);
    },
    remove(entity): void {
      entities.delete(entity);
    },
    hashState(h, entityIds, entityCount): number {
      let acc = fnvMixU32(h, tagCount);
      for (let i = 0; i < entityCount; i += 1) {
        const state = entities.get(entityIds[i] ?? 0);
        for (let w = 0; w < wordCount; w += 1) acc = fnvMixU32(acc, state?.bits[w] ?? 0);
        for (let t = 0; t < tagCount; t += 1) acc = fnvMixU32(acc, state?.counts[t] ?? 0);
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
  for (const rule of rules) {
    if (rule.kind === "blocks" && graph.implies(candidateBit, graph.bitOf(rule.target)) && tags.has(entity, rule.when)) {
      return false;
    }
  }
  return true;
}
