// kairos/protocol/net — Pure, zero-dependency, transport-agnostic deterministic multiplayer wire protocol (JSON-string ready for LAN & Cloudflare Durable Objects!).

import type { ControllerId, SimTick, StateHash } from "./ids.ts";
import type { Intent, IntentEnvelope } from "./intent.ts";
import type { WorldState } from "./state.ts";

export const NET_PROTOCOL_VERSION = 2;

export type ClientNetMessage =
  | { readonly t: "hello"; readonly v: 2; readonly mode?: "lockstep"; readonly build: string; readonly fingerprint: number; readonly fixedDt: number }
  | { readonly t: "hello"; readonly v: 2; readonly mode: "view"; readonly build: string }
  | { readonly t: "intent"; readonly intent: Intent; readonly bufferTicks?: number }
  | { readonly t: "resync" }
  | { readonly t: "ping"; readonly ts: number };

export type HostNetMessage =
  | { readonly t: "welcome"; readonly controller: ControllerId; readonly state: WorldState }
  | {
      readonly t: "bundle";
      readonly tick: SimTick;
      readonly leaves?: ReadonlyArray<ControllerId>;
      readonly joins?: ReadonlyArray<ControllerId>;
      readonly intents: ReadonlyArray<IntentEnvelope>;
      readonly hash?: StateHash;
    }
  | { readonly t: "pong"; readonly ts: number };

export type HostViewNetMessage =
  | {
      readonly t: "view";
      readonly controller: ControllerId;
      readonly tick: SimTick;
      readonly view: unknown;
      readonly events?: ReadonlyArray<unknown>;
    }
  | { readonly t: "pong"; readonly ts: number };

export type NetMessage = ClientNetMessage | HostNetMessage | HostViewNetMessage;
