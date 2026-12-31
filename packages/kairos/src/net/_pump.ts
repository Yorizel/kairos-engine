// Shared fixed-timestep accumulator shared by `kairos/net/lan` and `kairos/net/do` (0 ambient globals).

import type { NetHost } from "./host.ts";

export function makeTickPump(host: NetHost, startMs: number, fixedDtSec = host.fixedDt, maxCatchUpSteps = 5): (nowMs: number) => number {
  const fixedDtMs = Math.max(1, fixedDtSec * 1000);
  const clock = { lastMs: startMs, accMs: 0 };
  return (nowMs: number): number => {
    clock.accMs = Math.min(clock.accMs + Math.max(0, nowMs - clock.lastMs), fixedDtMs * maxCatchUpSteps);
    clock.lastMs = nowMs;
    const steps = { n: 0 };
    while (clock.accMs >= fixedDtMs && steps.n < maxCatchUpSteps) {
      host.step();
      clock.accMs -= fixedDtMs;
      steps.n += 1;
    }
    return steps.n;
  };
}
