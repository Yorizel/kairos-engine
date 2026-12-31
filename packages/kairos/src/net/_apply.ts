// Shared deterministic tick-bundle applicator used by BOTH `makeNetHost` and `makeNetClient` (guarantees identical execution order!).

import type { ControllerId, SimTick } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import type { World } from "../sim/world.ts";

export interface NetSession {
  /** Called deterministically on Host & every Client at the exact join tick (e.g. spawnPrefab + possess). */
  join(world: World, controller: ControllerId): void;
  /** Called deterministically on Host & every Client at the exact leave tick (e.g. despawn); Possession/HoldTracker release runs right after! */
  leave(world: World, controller: ControllerId): void;
}

export interface TickBundleLike {
  readonly tick: SimTick;
  readonly leaves?: ReadonlyArray<ControllerId>;
  readonly joins?: ReadonlyArray<ControllerId>;
  readonly intents: ReadonlyArray<IntentEnvelope>;
}

export function applyTickBundle(world: World, session: NetSession, bundle: TickBundleLike): void {
  if (bundle.leaves !== undefined) {
    for (const ctrl of bundle.leaves) {
      session.leave(world, ctrl);
      // Always release possession after session.leave so HoldTracker, buffered intents & axes clear identically on every peer!
      world.intents.possession.release(ctrl);
    }
  }
  if (bundle.joins !== undefined) {
    for (const ctrl of bundle.joins) session.join(world, ctrl);
  }
  for (const env of bundle.intents) world.intents.push(env);
  world.step();
}
