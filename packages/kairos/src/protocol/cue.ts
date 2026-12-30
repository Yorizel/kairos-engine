// CueBinding & CueEmission — Genre-agnostic trigger bindings and structured contact/event payloads.

import type { EntityId, SimTick, SocketId } from "./ids.ts";
import type { Vec3 } from "./volume.ts";

export type CueTrigger = "on_event" | "on_window" | "on_tag_enter" | "on_tag_exit";

export interface CueBinding {
  readonly trigger: CueTrigger;
  readonly key: string;
  readonly cueId: string;
  readonly socket?: SocketId;
}

export interface CuePayload {
  readonly source: EntityId;
  readonly target?: EntityId;
  readonly targets?: ReadonlyArray<EntityId>;
  readonly point?: Vec3;
  readonly normal?: Vec3;
  readonly key: string;
  readonly tick: SimTick;
}

export interface CueEmission {
  readonly cueId: string;
  readonly trigger: CueTrigger;
  readonly socket?: SocketId;
  readonly payload: CuePayload;
}

export interface ContactConfirmed {
  readonly source: EntityId;
  readonly target: EntityId;
  readonly point: Vec3;
  readonly normal: Vec3;
  readonly targets: ReadonlyArray<EntityId>;
  readonly key: string;
  readonly tick: SimTick;
}

function assertFiniteVec3(v: Vec3, label: string): void {
  if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) {
    throw new RangeError(`Non-finite ${label} in CuePayload`);
  }
}

export function cueBinding(
  trigger: CueTrigger,
  key: string,
  cueId: string,
  socket?: SocketId,
): CueBinding {
  if (key.trim().length === 0) {
    throw new RangeError(`Invalid CueBinding key: "${key}"`);
  }
  if (cueId.trim().length === 0) {
    throw new RangeError(`Invalid CueBinding cueId: "${cueId}"`);
  }
  return socket === undefined
    ? { trigger, key, cueId }
    : { trigger, key, cueId, socket };
}

export function emitCue(binding: CueBinding, payload: CuePayload): CueEmission {
  if (binding.cueId.trim().length === 0) {
    throw new RangeError(`Invalid CueBinding cueId: "${binding.cueId}"`);
  }
  if (payload.key.trim().length === 0) {
    throw new RangeError(`Invalid CuePayload key: "${payload.key}"`);
  }
  if (payload.point !== undefined) {
    assertFiniteVec3(payload.point, "point");
  }
  if (payload.normal !== undefined) {
    assertFiniteVec3(payload.normal, "normal");
  }
  return binding.socket === undefined
    ? { cueId: binding.cueId, trigger: binding.trigger, payload }
    : { cueId: binding.cueId, trigger: binding.trigger, socket: binding.socket, payload };
}
