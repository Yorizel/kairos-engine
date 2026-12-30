// CueBinding — Genre-agnostic trigger bindings between simulation events/windows/tags and client cues.

import type { SocketId } from "./ids.ts";

export type CueTrigger = "on_event" | "on_window" | "on_tag_enter" | "on_tag_exit";

export interface CueBinding {
  readonly trigger: CueTrigger;
  readonly key: string;
  readonly cueId: string;
  readonly socket?: SocketId;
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
