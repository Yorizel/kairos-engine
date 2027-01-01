// kairos/protocol/intent — Deterministic IntentEnvelope with unified DiscreteIntent.actions, 3D world point, and bufferTicks.

import type { ControllerId, EntityId, SeqNo, SimTick } from "./ids.ts";
import type { Vec3 } from "./volume.ts";

export interface DiscreteIntent {
  readonly kind: "discrete";
  readonly actions: ReadonlyArray<string>;
  readonly pressed: boolean;
  readonly point?: Vec3;
  /** Optional numeric payload (e.g. slot index, bid, selection id). Included in deterministic state hash. */
  readonly value?: number;
  /** Optional target entity ID (may already be dead when read by systems — check `world.isAlive(target)`). Included in deterministic hash. */
  readonly target?: EntityId;
  /** True when emitted by held-key/button `repeat` sampling (never re-acquires hold tags). */
  readonly repeat?: boolean;
}

export interface AnalogIntent {
  readonly kind: "analog";
  readonly axisId: string;
  readonly x: number;
  readonly y: number;
  readonly magnitude: number;
  readonly point?: Vec3;
}

export type Intent = DiscreteIntent | AnalogIntent;

export interface IntentEnvelope {
  readonly tick: SimTick;
  readonly controller: ControllerId;
  readonly seq: SeqNo;
  readonly intent: Intent;
  readonly bufferTicks?: number;
}

export function compareIntentEnvelope(a: IntentEnvelope, b: IntentEnvelope): number {
  if (a.tick !== b.tick) return a.tick - b.tick;
  if (a.controller !== b.controller) return a.controller - b.controller;
  return a.seq - b.seq;
}
