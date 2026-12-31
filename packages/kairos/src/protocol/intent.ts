// kairos/protocol/intent — Deterministic IntentEnvelope with optional 3D world point and input bufferTicks.

import type { ControllerId, SeqNo, SimTick } from "./ids.ts";
import type { Vec3 } from "./volume.ts";

export interface DiscreteIntent {
  readonly kind: "discrete";
  readonly actionId: string;
  readonly actionIds?: ReadonlyArray<string>;
  readonly pressed: boolean;
  readonly point?: Vec3;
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
