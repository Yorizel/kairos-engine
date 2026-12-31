// kairos/testing/scenario — Pure synchronous deterministic Scenario runner (zero fake TestClock/Fiber overhead!).

import type { StateHash } from "../protocol/ids.ts";
import { makeWorld, type World, type WorldOptions } from "../sim/world.ts";

export interface ScenarioOptions<Ctx> {
  readonly ticks: number;
  readonly seed: number;
  readonly world?: Omit<WorldOptions, "seed">;
  readonly setup: (world: World) => Ctx;
  readonly onTick?: (world: World, ctx: Ctx) => void;
}

export interface ScenarioResult<Ctx> {
  readonly ticks: number;
  readonly seed: number;
  readonly stateHash: StateHash;
  readonly entityCount: number;
  readonly ctx: Ctx;
}

export function runScenario<Ctx>(options: ScenarioOptions<Ctx>): ScenarioResult<Ctx> {
  if (!Number.isInteger(options.ticks) || options.ticks < 0) {
    throw new RangeError(`Invalid scenario ticks: ${String(options.ticks)}`);
  }
  const world = makeWorld({ ...options.world, seed: options.seed });
  const ctx = options.setup(world);
  for (let i = 0; i < options.ticks; i += 1) {
    options.onTick?.(world, ctx);
    world.step();
  }
  const snapshot = world.snapshot();
  return {
    ticks: options.ticks,
    seed: world.clock.seed,
    stateHash: snapshot.stateHash,
    entityCount: snapshot.entityCount,
    ctx,
  };
}
