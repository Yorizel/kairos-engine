// Intent — Deterministic controller input envelopes.

import type { ControllerId, SeqNo, SimTick } from "./ids.ts";
import type { Vec3 } from "./volume.ts";

export type DragPhase = "start" | "move" | "end" | "cancel";

export type Intent =
  | { readonly kind: "discrete"; readonly actionId: string; readonly pressed: boolean }
  | { readonly kind: "analog"; readonly axisId: string; readonly x: number; readonly y: number; readonly magnitude: number }
  | { readonly kind: "lineDrag"; readonly dragId: string; readonly start: Vec3; readonly end: Vec3; readonly phase: DragPhase };

export interface IntentEnvelope {
  readonly tick: SimTick;
  readonly controller: ControllerId;
  readonly seq: SeqNo;
  readonly intent: Intent;
}

export function compareIntentEnvelope(a: IntentEnvelope, b: IntentEnvelope): number {
  if (a.tick !== b.tick) {
    return a.tick - b.tick;
  }
  if (a.controller !== b.controller) {
    return a.controller - b.controller;
  }
  return a.seq - b.seq;
}
