// kairos/client/fx-clock — Presentation clock decoupled from SimClock (exact partial-frame scaling + direct `makePresenter` cues).

import type { EntityId } from "../protocol/ids.ts";
import type { CueContext } from "./cues.ts";

interface TimedScale {
  scale: number;
  remainingSec: number;
}

export interface FxTimeScaleCueSpec {
  readonly on: "global" | "source" | "target";
  readonly scale: number;
  readonly durationSec: number;
}

export interface FxClockCues {
  readonly timeScale: (spec: FxTimeScaleCueSpec, ctx: CueContext) => void;
}

export interface FxClock {
  readonly elapsedSec: number;
  readonly globalScale: number;
  readonly cues: FxClockCues;
  setGlobalScale(scale: number, durationSec: number): void;
  setEntityScale(entity: EntityId, scale: number, durationSec: number): void;
  entityScale(entity: EntityId): number;
  advance(realDtSec: number): number;
  /** Presentation time the entity lived during the last advance(): the integral of globalScale(t) * entityScale(t). */
  entityDt(entity: EntityId): number;
  reset(): void;
}

function assertValidScale(scale: number, durationSec: number): void {
  if (!Number.isFinite(scale) || scale < 0) throw new RangeError(`Invalid FxClock scale: ${String(scale)}`);
  if (!Number.isFinite(durationSec) || durationSec < 0) {
    throw new RangeError(`Invalid FxClock durationSec: ${String(durationSec)}`);
  }
}

function computeSplitDt(dtSec: number, scale: number, remainingSec: number): number {
  if (remainingSec <= 0) return dtSec;
  const scaledPart = Math.min(dtSec, remainingSec);
  const unscaledPart = Math.max(0, dtSec - remainingSec);
  return scaledPart * scale + unscaledPart;
}

function computeJointDt(
  dtSec: number,
  gScale: number,
  gRemaining: number,
  eScale: number,
  eRemaining: number,
): number {
  const tg = gRemaining > 0 ? Math.min(dtSec, gRemaining) : 0;
  const te = eRemaining > 0 ? Math.min(dtSec, eRemaining) : 0;
  const t1 = Math.min(tg, te);
  const t2 = Math.max(tg, te);
  const midScale = tg <= te ? eScale : gScale;
  return t1 * gScale * eScale + (t2 - t1) * midScale + (dtSec - t2);
}

export function makeFxClock(): FxClock {
  let elapsedSec = 0;
  let frameDt = 0;
  let globalScale = 1;
  let globalRemaining = 0;
  const entityScales = new Map<number, TimedScale>();
  const frameEntityDts = new Map<number, number>();

  function setGlobalScale(scale: number, durationSec: number): void {
    assertValidScale(scale, durationSec);
    if (durationSec === 0) {
      globalScale = 1;
      globalRemaining = 0;
      return;
    }
    if (globalRemaining > 0) {
      globalScale = Math.min(globalScale, scale);
      globalRemaining = Math.max(globalRemaining, durationSec);
      return;
    }
    globalScale = scale;
    globalRemaining = durationSec;
  }

  function setEntityScale(entity: EntityId, scale: number, durationSec: number): void {
    assertValidScale(scale, durationSec);
    if (durationSec === 0) {
      entityScales.delete(entity);
      return;
    }
    const existing = entityScales.get(entity);
    if (existing === undefined) entityScales.set(entity, { scale, remainingSec: durationSec });
    else {
      existing.scale = Math.min(existing.scale, scale);
      existing.remainingSec = Math.max(existing.remainingSec, durationSec);
    }
  }

  const cues: FxClockCues = {
    timeScale(spec, ctx): void {
      if (spec.on === "global") { setGlobalScale(spec.scale, spec.durationSec); return; }
      const entity = spec.on === "source" ? ctx.source : ctx.target;
      if (entity !== 0) setEntityScale(entity, spec.scale, spec.durationSec);
    },
  };

  return {
    get elapsedSec(): number { return elapsedSec; },
    get globalScale(): number { return globalScale; },
    cues,
    setGlobalScale,
    setEntityScale,
    entityScale: (entity) => entityScales.get(entity)?.scale ?? 1,
    advance(realDtSec: number): number {
      if (!Number.isFinite(realDtSec) || realDtSec < 0) throw new RangeError(`Invalid FxClock dt: ${String(realDtSec)}`);
      const frameGlobalScale = globalScale;
      const frameGlobalRemaining = globalRemaining;
      const effectiveDt = computeSplitDt(realDtSec, frameGlobalScale, frameGlobalRemaining);
      frameDt = effectiveDt;
      elapsedSec += effectiveDt;
      if (globalRemaining > 0) {
        globalRemaining -= realDtSec;
        if (globalRemaining <= 0) {
          globalRemaining = 0;
          globalScale = 1;
        }
      }
      frameEntityDts.clear();
      for (const [id, entry] of entityScales) {
        const dt = computeJointDt(realDtSec, frameGlobalScale, frameGlobalRemaining, entry.scale, entry.remainingSec);
        frameEntityDts.set(id, dt);
        entry.remainingSec -= realDtSec;
        if (entry.remainingSec <= 0) entityScales.delete(id);
      }
      return effectiveDt;
    },
    entityDt: (entity) => frameEntityDts.get(entity) ?? frameDt,
    reset(): void {
      elapsedSec = 0;
      frameDt = 0;
      globalScale = 1;
      globalRemaining = 0;
      entityScales.clear();
      frameEntityDts.clear();
    },
  };
}
