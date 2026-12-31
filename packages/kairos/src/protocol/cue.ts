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
