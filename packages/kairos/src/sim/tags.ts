// kairos/sim/tags — TagGraph DAG via _dag + Graph.dfs, arbitrary multi-word bitsets, generation-safe TagLease, optional TagQuery.

import { Graph } from "effect";
import type { EntityId } from "../protocol/ids.ts";
import { fnvMixU32 } from "../protocol/snapshot.ts";
import type { SavedTagEntityState } from "../protocol/state.ts";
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
  readonly wordCount: number;
  bitOf(tag: string): number;
  impliedWord(tagBit: number, word: number): number;
  implies(tagBit: number, targetBit: number): boolean;
}

export interface RefTagSet {
  acquireBit(entity: EntityId, bit: number): number;
  releaseBit(entity: EntityId, bit: number, generation: number): void;
  clearBit(entity: EntityId, bit: number): boolean;
  isGenerationCurrent(entity: EntityId, bit: number, generation: number): boolean;
  count(entity: EntityId, tag: string): number;
  has(entity: EntityId, tag: string): boolean;
  /** Longest live timed lease remaining for `tag` (including implied child tags); 0 if absent, permanent, or due on the next step. */
  ticksLeft(entity: EntityId, tag: string): number;
  matches(entity: EntityId, query: TagQuery): boolean;
  matchesWithExtraBits(entity: EntityId, query: TagQuery, extraBits: ReadonlyArray<number>): boolean;
  applyRules(entity: EntityId, rules: ReadonlyArray<InteractionRule>, onCancelBit?: (targetBit: number) => void): void;
  remove(entity: EntityId): void;
  save(): ReadonlyArray<SavedTagEntityState>;
  load(entries: ReadonlyArray<SavedTagEntityState>): void;
  hashState(h: number, entities: Uint32Array, entityCount: number): number;
}

export function compileTagGraph(
  tags: ReadonlyArray<string>,
  edges: ReadonlyArray<readonly [string, string]>,
): TagGraph {
  // Idempotent tag & edge declarations across plugins (first-seen order preserved, cycles still rejected by compileDag).
  const uniqueTags = Array.from(new Set(tags));
  const seenEdges = new Set<string>();
  const uniqueEdges: Array<readonly [string, string]> = [];
  for (const edge of edges) {
    const k = `${edge[0]}\u0000${edge[1]}`;
    if (seenEdges.has(k)) continue;
    seenEdges.add(k);
    uniqueEdges.push(edge);
  }
  const dag = compileDag(uniqueTags, uniqueEdges, "TagGraph");
  const wordCount = Math.ceil(uniqueTags.length / 32);
  const impliedWords = new Uint32Array(uniqueTags.length * wordCount);

  for (let i = 0; i < uniqueTags.length; i += 1) {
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
    tags: uniqueTags,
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

interface CompiledCancelRules {
  readonly rules: ReadonlyArray<InteractionRule>;
  readonly whenBits: Uint32Array<ArrayBuffer>;
  readonly targetBits: Uint32Array<ArrayBuffer>;
}

function rebuildBits(graph: TagGraph, state: EntityTags): void {
  const tagCount = graph.tags.length;
  const wordCount = graph.wordCount;
  state.bits.fill(0);
  for (let i = 0; i < tagCount; i += 1) {
    if ((state.counts[i] ?? 0) === 0) continue;
    for (let w = 0; w < wordCount; w += 1) {
      state.bits[w] = ((state.bits[w] ?? 0) | graph.impliedWord(i, w)) >>> 0;
    }
  }
}

const hasBit = (state: EntityTags | undefined, bit: number): boolean =>
  state !== undefined && (((state.bits[bit >>> 5] ?? 0) >>> (bit & 31)) & 1) === 1;

function cancelMatchingBits(graph: TagGraph, state: EntityTags, targetBit: number): boolean {
  const cancelled = { count: 0 };
  for (let i = 0; i < graph.tags.length; i += 1) {
    if ((state.counts[i] ?? 0) === 0 || !graph.implies(i, targetBit)) continue;
    state.counts[i] = 0;
    state.generations[i] = ((state.generations[i] ?? 0) + 1) >>> 0;
    cancelled.count += 1;
  }
  return cancelled.count > 0;
}

function hasBitOrExtra(
  graph: TagGraph,
  state: EntityTags | undefined,
  bit: number,
  extraBits: ReadonlyArray<number> | undefined,
): boolean {
  if (hasBit(state, bit)) return true;
  if (extraBits === undefined) return false;
  for (const eb of extraBits) {
    if (graph.implies(eb, bit)) return true;
  }
  return false;
}

function everyTag(
  graph: TagGraph,
  state: EntityTags | undefined,
  tags: ReadonlyArray<string>,
  present: boolean,
  extraBits?: ReadonlyArray<number>,
): boolean {
  for (const tag of tags) {
    if (hasBitOrExtra(graph, state, graph.bitOf(tag), extraBits) !== present) return false;
  }
  return true;
}

function matchesQuery(
  graph: TagGraph,
  state: EntityTags | undefined,
  query: TagQuery,
  extraBits?: ReadonlyArray<number>,
): boolean {
  const { all, any, none } = query;
  if (all !== undefined && !everyTag(graph, state, all, true, extraBits)) return false;
  if (none !== undefined && !everyTag(graph, state, none, false, extraBits)) return false;
  return any === undefined || any.length === 0 || !everyTag(graph, state, any, false, extraBits);
}

function compileCancelRules(graph: TagGraph, rules: ReadonlyArray<InteractionRule>): CompiledCancelRules {
  const cancels = rules.filter((rule) => rule.kind === "cancels");
  const whenBits = Uint32Array.from(cancels, (rule) => graph.bitOf(rule.when));
  const targetBits = Uint32Array.from(cancels, (rule) => graph.bitOf(rule.target));
  return { rules, whenBits, targetBits };
}

function hasAnyCancelMatch(state: EntityTags, compiled: CompiledCancelRules): boolean {
  const len = compiled.whenBits.length;
  for (let i = 0; i < len; i += 1) {
    if (hasBit(state, compiled.whenBits[i] ?? 0)) return true;
  }
  return false;
}

function runCancelPass(
  graph: TagGraph,
  state: EntityTags,
  compiled: CompiledCancelRules,
  cancelledTargets: number[],
): boolean {
  const changed = { any: false };
  const len = compiled.whenBits.length;
  for (let i = 0; i < len; i += 1) {
    if (!hasBit(state, compiled.whenBits[i] ?? 0)) continue;
    const targetBit = compiled.targetBits[i] ?? 0;
    if (!cancelMatchingBits(graph, state, targetBit)) continue;
    changed.any = true;
    if (!cancelledTargets.includes(targetBit)) cancelledTargets.push(targetBit);
  }
  return changed.any;
}

function applyRulesToEntity(
  graph: TagGraph,
  state: EntityTags,
  compiled: CompiledCancelRules,
  onCancelBit: ((targetBit: number) => void) | undefined,
): void {
  if (compiled.whenBits.length === 0 || !hasAnyCancelMatch(state, compiled)) return;
  const cancelledTargets: number[] = [];
  // One pass settles it: cancelling only removes tags, so no new rule can match.
  if (runCancelPass(graph, state, compiled, cancelledTargets)) rebuildBits(graph, state);
  if (onCancelBit !== undefined) {
    for (const bit of cancelledTargets) onCancelBit(bit);
  }
}

export function makeRefTagSet(
  graph: TagGraph,
  isAlive?: (entity: EntityId) => boolean,
  getTicksLeft?: (entity: EntityId, bit: number) => number,
): RefTagSet {
  const entities = new Map<number, EntityTags>();
  const tagCount = graph.tags.length;
  const wordCount = graph.wordCount;
  const cache: { cancel?: CompiledCancelRules } = {};

  function stateOf(entity: EntityId): EntityTags {
    const existing = entities.get(entity);
    if (existing !== undefined) return existing;
    const created = { counts: new Uint16Array(tagCount), generations: new Uint32Array(tagCount), bits: new Uint32Array(wordCount) };
    entities.set(entity, created);
    return created;
  }

  return {
    acquireBit(entity, bit): number {
      if (isAlive !== undefined && !isAlive(entity)) {
        throw new RangeError(`Cannot add tag bit ${String(bit)} to dead entity ${String(entity)}`);
      }
      const state = stateOf(entity);
      const prev = state.counts[bit] ?? 0;
      const next = prev + 1;
      if (next > 0xffff) throw new RangeError(`Tag ref-count overflow at bit ${String(bit)}`);
      state.counts[bit] = next;
      if (prev === 0) {
        for (let w = 0; w < wordCount; w += 1) {
          state.bits[w] = ((state.bits[w] ?? 0) | graph.impliedWord(bit, w)) >>> 0;
        }
      }
      return state.generations[bit] ?? 0;
    },
    releaseBit(entity, bit, generation): void {
      const state = entities.get(entity);
      if (state === undefined || (state.generations[bit] ?? 0) !== generation) return;
      const current = state.counts[bit] ?? 0;
      if (current > 0) {
        const next = current - 1;
        state.counts[bit] = next;
        if (next === 0) {
          state.generations[bit] = ((state.generations[bit] ?? 0) + 1) >>> 0;
          rebuildBits(graph, state);
        }
      }
    },
    clearBit(entity, bit): boolean {
      const state = entities.get(entity);
      if (state === undefined || (state.counts[bit] ?? 0) === 0) return false;
      state.counts[bit] = 0;
      state.generations[bit] = ((state.generations[bit] ?? 0) + 1) >>> 0;
      rebuildBits(graph, state);
      return true;
    },
    isGenerationCurrent(entity, bit, generation): boolean {
      const state = entities.get(entity);
      return state !== undefined && (state.counts[bit] ?? 0) > 0 && (state.generations[bit] ?? 0) === generation;
    },
    count: (entity, tag) => entities.get(entity)?.counts[graph.bitOf(tag)] ?? 0,
    has: (entity, tag) => hasBit(entities.get(entity), graph.bitOf(tag)),
    ticksLeft: (entity, tag) => {
      const bit = graph.bitOf(tag);
      return getTicksLeft === undefined ? 0 : getTicksLeft(entity, bit);
    },
    matches: (entity, query) => matchesQuery(graph, entities.get(entity), query),
    matchesWithExtraBits: (entity, query, extraBits) =>
      extraBits.length === 0 ? matchesQuery(graph, entities.get(entity), query) : matchesQuery(graph, entities.get(entity), query, extraBits),
    applyRules(entity, rules, onCancelBit): void {
      if (rules.length === 0) return;
      const state = entities.get(entity);
      if (state === undefined) return;
      if (cache.cancel?.rules !== rules) cache.cancel = compileCancelRules(graph, rules);
      applyRulesToEntity(graph, state, cache.cancel, onCancelBit);
    },
    remove(entity): void {
      entities.delete(entity);
    },
    save(): ReadonlyArray<SavedTagEntityState> {
      const out: SavedTagEntityState[] = [];
      for (const [ent, state] of entities) {
        out.push({ entity: ent, counts: Array.from(state.counts), generations: Array.from(state.generations) });
      }
      return out;
    },
    load(entries): void {
      entities.clear();
      for (const item of entries) {
        const counts = new Uint16Array(tagCount);
        const generations = new Uint32Array(tagCount);
        for (let i = 0; i < tagCount; i += 1) {
          counts[i] = item.counts[i] ?? 0;
          generations[i] = item.generations[i] ?? 0;
        }
        const state: EntityTags = { counts, generations, bits: new Uint32Array(wordCount) };
        rebuildBits(graph, state);
        entities.set(item.entity, state);
      }
    },
    hashState(h, entityIds, entityCount): number {
      for (let i = 0, acc = fnvMixU32(h, tagCount); ; i += 1) {
        if (i === entityCount) return acc;
        const state = entities.get(entityIds[i] ?? 0);
        for (let t = 0; t < tagCount; t += 1) acc = fnvMixU32(acc, state?.counts[t] ?? 0);
      }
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
