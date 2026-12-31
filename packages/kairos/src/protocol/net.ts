// kairos/protocol/net — Pure, zero-dependency, transport-agnostic deterministic multiplayer wire protocol (5 messages, JSON-string ready for LAN & Cloudflare Durable Objects!).

import type { ControllerId, SimTick, StateHash } from "./ids.ts";
import type { Intent, IntentEnvelope } from "./intent.ts";
import type { WorldState } from "./state.ts";

export const NET_PROTOCOL_VERSION = 1;

export type ClientNetMessage =
  | { readonly t: "hello"; readonly v: 1; readonly build: string; readonly fingerprint: number; readonly fixedDt: number }
  | { readonly t: "intent"; readonly intent: Intent; readonly bufferTicks?: number }
  | { readonly t: "resync" };

export type HostNetMessage =
  | { readonly t: "welcome"; readonly controller: ControllerId; readonly state: WorldState }
  | {
      readonly t: "bundle";
      readonly tick: SimTick;
      readonly leaves?: ReadonlyArray<ControllerId>;
      readonly joins?: ReadonlyArray<ControllerId>;
      readonly intents: ReadonlyArray<IntentEnvelope>;
      readonly hash?: StateHash;
    };

export type NetMessage = ClientNetMessage | HostNetMessage;
