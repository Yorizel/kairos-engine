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
  entityScale(entity: EntityId): number;
  advance(realDtSec: number): number;
  // Presentation time the entity lived during the last advance(): the integral of globalScale(t) * entityScale(t).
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
  const st = {
    elapsedSec: 0,
    frameDt: 0,
    globalScale: 1,
    globalRemaining: 0,
  };
  const entityScales = new Map<number, TimedScale>();
  // Exact integral of globalScale(t) * entityScale(t) over the frame most recently stepped by advance().
  const frameEntityDts = new Map<number, number>();

  return {
    get elapsedSec(): number {
      return st.elapsedSec;
    },
    get globalScale(): number {
      return st.globalScale;
    },
    setGlobalScale(scale: number, durationSec: number): void {
      assertValidScale(scale, durationSec);
      if (durationSec === 0) {
        st.globalScale = 1;
        st.globalRemaining = 0;
        return;
      }
      // Never let a shorter/weaker dilation overwrite or shorten a stronger/longer active dilation!
      if (st.globalRemaining > 0) {
        st.globalScale = Math.min(st.globalScale, scale);
        st.globalRemaining = Math.max(st.globalRemaining, durationSec);
        return;
      }
      st.globalScale = scale;
      st.globalRemaining = durationSec;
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
        existing.scale = Math.min(existing.scale, scale);
        existing.remainingSec = Math.max(existing.remainingSec, durationSec);
      }
    },
    entityScale: (entity) => entityScales.get(entity)?.scale ?? 1,
    advance(realDtSec: number): number {
      if (!Number.isFinite(realDtSec) || realDtSec < 0) throw new RangeError(`Invalid FxClock dt: ${String(realDtSec)}`);
      const frameGlobalScale = st.globalScale;
      const frameGlobalRemaining = st.globalRemaining;
      const effectiveDt = computeSplitDt(realDtSec, frameGlobalScale, frameGlobalRemaining);
      st.frameDt = effectiveDt;
      st.elapsedSec += effectiveDt;
      if (st.globalRemaining > 0) {
        st.globalRemaining -= realDtSec;
        if (st.globalRemaining <= 0) {
          st.globalRemaining = 0;
          st.globalScale = 1;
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
    entityDt: (entity) => frameEntityDts.get(entity) ?? st.frameDt,
    reset(): void {
      st.elapsedSec = 0;
      st.frameDt = 0;
      st.globalScale = 1;
      st.globalRemaining = 0;
      entityScales.clear();
      frameEntityDts.clear();
    },
  };
}
