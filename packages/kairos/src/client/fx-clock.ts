// kairos/client/fx-clock — Presentation clock decoupled from SimClock (exact partial-frame scaling for global & per-EntityId dilation).

import type { EntityId } from "../protocol/ids.ts";

interface TimedScale {
  scale: number;
  remainingSec: number;
}

export interface FxClock {
  readonly elapsedSec: number;
  readonly globalScale: number;
  setGlobalScale(scale: number, durationSec: number): void;
  setEntityScale(entity: EntityId, scale: number, durationSec: number): void;
  clearEntity(entity: EntityId): void;
  entityScale(entity: EntityId): number;
  advance(realDtSec: number): number;
  entityDt(entity: EntityId, frameDtSec: number): number;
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

export function makeFxClock(): FxClock {
  let elapsedSec = 0;
  let globalScale = 1;
  let globalRemaining = 0;
  const entityScales = new Map<number, TimedScale>();
  // Snapshot of active entity scales for the current frame so 1-frame pauses are applied before expiring!
  const frameEntityRatios = new Map<number, number>();

  return {
    get elapsedSec(): number {
      return elapsedSec;
    },
    get globalScale(): number {
      return globalScale;
    },
    setGlobalScale(scale: number, durationSec: number): void {
      assertValidScale(scale, durationSec);
      if (durationSec === 0) {
        globalScale = 1;
        globalRemaining = 0;
        return;
      }
      globalScale = scale;
      globalRemaining = durationSec;
    },
    setEntityScale(entity: EntityId, scale: number, durationSec: number): void {
      assertValidScale(scale, durationSec);
      if (durationSec === 0) {
        entityScales.delete(entity);
        return;
      }
      const existing = entityScales.get(entity);
      if (existing === undefined) entityScales.set(entity, { scale, remainingSec: durationSec });
      else {
        existing.scale = scale;
        existing.remainingSec = durationSec;
      }
    },
    clearEntity(entity: EntityId): void {
      entityScales.delete(entity);
      frameEntityRatios.delete(entity);
    },
    entityScale: (entity) => entityScales.get(entity)?.scale ?? 1,
    advance(realDtSec: number): number {
      if (!Number.isFinite(realDtSec) || realDtSec < 0) throw new RangeError(`Invalid FxClock dt: ${String(realDtSec)}`);
      const effectiveDt = computeSplitDt(realDtSec, globalScale, globalRemaining);
      elapsedSec += effectiveDt;
      if (globalRemaining > 0) {
        globalRemaining -= realDtSec;
        if (globalRemaining <= 0) {
          globalRemaining = 0;
          globalScale = 1;
        }
      }
      frameEntityRatios.clear();
      for (const [id, entry] of entityScales) {
        const ratio = realDtSec > 0 ? computeSplitDt(realDtSec, entry.scale, entry.remainingSec) / realDtSec : entry.scale;
        frameEntityRatios.set(id, ratio);
        entry.remainingSec -= realDtSec;
        if (entry.remainingSec <= 0) entityScales.delete(id);
      }
      return effectiveDt;
    },
    entityDt(entity: EntityId, frameDtSec: number): number {
      const ratio = frameEntityRatios.get(entity) ?? entityScales.get(entity)?.scale ?? 1;
      return frameDtSec * ratio;
    },
    reset(): void {
      elapsedSec = 0;
      globalScale = 1;
      globalRemaining = 0;
      entityScales.clear();
      frameEntityRatios.clear();
    },
  };
}
