// kairos/client/cues — Extensible, 100% typed presentation Presenter (`makePresenter` + `defineEventCue`, ZERO Three.js / ZERO PixiJS!).
// Plug subsystem `.cues` records directly into `handlers: { ...stage.cues, ...vfx.cues, ...sound.cues, ...camera.cues, ...fxClock.cues, custom }`.

import type { CueEmission } from "../protocol/cue.ts";
import type { EntityId, SimTick } from "../protocol/ids.ts";
import type { Vec3 } from "../protocol/volume.ts";
import type { ComponentShape } from "../protocol/columns.ts";
import type { EventDef, EventView } from "../sim/events.ts";
import type { ReadonlyCueQueue } from "../sim/plugin.ts";
import type { World } from "../sim/world.ts";

export interface CueContext {
  readonly cueId: string;
  readonly key: string;
  readonly source: EntityId | 0;
  readonly target: EntityId | 0;
  readonly point: Vec3;
  readonly normal: Vec3;
  readonly tick: SimTick;
  /** Floating origin subtracted from world coordinates when placing VFX or positional sound. */
  readonly origin: Vec3;
  /** True when no `focusEntity` filter was set, or `source`/`target` matches `focusEntity()`. */
  readonly focused: boolean;
  /** Optional world yaw of `source` (resolved via `sourceYaw` option). */
  readonly sourceYaw?: number;
}

export type CueHandler<Spec> = (spec: Spec, ctx: CueContext) => void;
export type CueHandlers<M> = { readonly [K in keyof M]: CueHandler<M[K]> };
export type CueStepMap<M> = { readonly [K in keyof M]: { readonly kind: K } & M[K] };
export type CueStep<M> = CueStepMap<M>[keyof M];

export interface EventCueRule<Shape extends ComponentShape = ComponentShape> {
  readonly event: EventDef<string, Shape>;
  readonly id?: string;
  readonly minGapSec?: number;
  readonly maxPerTick?: number;
  readonly run: (view: EventView<Shape>, index: number) => void;
}

export interface PresenterOptions<M> {
  readonly handlers: CueHandlers<M>;
  readonly cues: Readonly<Record<string, ReadonlyArray<CueStep<NoInfer<M>>>>>;
  readonly events?: ReadonlyArray<EventCueRule>;
  readonly origin?: Vec3;
  readonly focusEntity?: () => EntityId | 0;
  readonly sourceYaw?: (entity: EntityId) => number | undefined;
  readonly nowSec?: () => number;
  readonly limits?: Readonly<Record<string, { readonly minGapSec?: number; readonly maxPerTick?: number }>>;
}

export interface Presenter {
  /** Presents cues from a `CueQueue` (`world.cues`) OR a projected `ReadonlyArray<CueEmission>` (thin client without `World`, preserving `payload.tick`!). */
  present(cues: ReadonlyCueQueue | ReadonlyArray<CueEmission>): number;
  /** Evaluates registered `EventCueRule` entries against `world.events(...)` (call ONCE per sim step!). */
  presentEvents(world: World): number;
}

const ZERO_ORIGIN: Vec3 = { x: 0, y: 0, z: 0 };

function runStep<M, K extends keyof M>(handlers: CueHandlers<M>, kind: K, step: CueStepMap<M>[K], ctx: CueContext): void {
  handlers[kind](step, ctx);
}

/** Helper preserving strong EventDef shape typing when declaring `EventCueRule` entries. */
export function defineEventCue<Shape extends ComponentShape>(rule: EventCueRule<Shape>): EventCueRule {
  return {
    event: rule.event,
    ...(rule.id === undefined ? {} : { id: rule.id }),
    ...(rule.minGapSec === undefined ? {} : { minGapSec: rule.minGapSec }),
    ...(rule.maxPerTick === undefined ? {} : { maxPerTick: rule.maxPerTick }),
    run: (view, idx): void => {
      rule.run(view, idx);
    },
  };
}

const isCueQueue = (cues: ReadonlyCueQueue | ReadonlyArray<CueEmission>): cues is ReadonlyCueQueue =>
  "cueIdAt" in cues;

export function makePresenter<M>(options: PresenterOptions<M>): Presenter {
  const actionsByCue = new Map(Object.entries(options.cues));
  const lastPlayedAt = new Map<string, number>();
  const readNow = options.nowSec ?? (() => performance.now() / 1000);

  function canFire(key: string, minGapSec: number | undefined, tickCount: number, maxPerTick: number | undefined, now: number): boolean {
    if (maxPerTick !== undefined && tickCount >= maxPerTick) return false;
    if (minGapSec !== undefined && minGapSec > 0) {
      const prev = lastPlayedAt.get(key);
      if (prev !== undefined && now - prev < minGapSec) return false;
    }
    lastPlayedAt.set(key, now);
    return true;
  }

  function resolveContext(
    cueId: string,
    key: string,
    source: EntityId | 0,
    target: EntityId | 0,
    raw: { readonly px: number; readonly py: number; readonly pz: number; readonly nx: number; readonly ny: number; readonly nz: number; readonly tick: SimTick },
  ): CueContext {
    const origin = options.origin ?? ZERO_ORIGIN;
    const focused =
      options.focusEntity === undefined
        ? true
        : (() => {
            const f = options.focusEntity();
            return f !== 0 && (source === f || target === f);
          })();
    const yaw = source !== 0 ? options.sourceYaw?.(source) : undefined;
    return {
      cueId,
      key,
      source,
      target,
      point: { x: raw.px - origin.x, y: raw.py - origin.y, z: raw.pz - origin.z },
      normal: { x: raw.nx, y: raw.ny, z: raw.nz },
      tick: raw.tick,
      origin,
      focused,
      ...(yaw === undefined ? {} : { sourceYaw: yaw }),
    };
  }

  function dispatchCue(cueId: string, tickCounts: Map<string, number>, now: number, makeCtx: () => CueContext): number {
    const steps = actionsByCue.get(cueId);
    if (steps === undefined) return 0;
    const lim = options.limits?.[cueId];
    const curCount = tickCounts.get(cueId) ?? 0;
    if (!canFire(`cue:${cueId}`, lim?.minGapSec, curCount, lim?.maxPerTick, now)) return 0;
    tickCounts.set(cueId, curCount + 1);
    const ctx = makeCtx();
    let applied = 0;
    for (const step of steps) {
      runStep(options.handlers, step.kind, step, ctx);
      applied += 1;
    }
    return applied;
  }

  return {
    present(cues: ReadonlyCueQueue | ReadonlyArray<CueEmission>): number {
      let applied = 0;
      const now = readNow();
      const tickCounts = new Map<string, number>();
      if (!isCueQueue(cues)) {
        for (const em of cues) {
          const p = em.payload;
          applied += dispatchCue(em.cueId, tickCounts, now, () =>
            resolveContext(em.cueId, p.key, p.source, p.target ?? 0, {
              px: p.point.x, py: p.point.y, pz: p.point.z,
              nx: p.normal.x, ny: p.normal.y, nz: p.normal.z,
              tick: p.tick,
            }),
          );
        }
        return applied;
      }
      for (let i = 0; i < cues.count; i += 1) {
        const cueId = cues.cueIdAt(i);
        applied += dispatchCue(cueId, tickCounts, now, () =>
          resolveContext(cueId, cues.keyAt(i), cues.sourceAt(i), cues.targetAt(i), {
            px: cues.pointXAt(i), py: cues.pointYAt(i), pz: cues.pointZAt(i),
            nx: cues.normalXAt(i), ny: cues.normalYAt(i), nz: cues.normalZAt(i),
            tick: cues.tickAt(i),
          }),
        );
      }
      return applied;
    },
    presentEvents(world: World): number {
      const rules = options.events;
      if (rules === undefined || rules.length === 0) return 0;
      const now = readNow();
      let applied = 0;
      for (let rIdx = 0; rIdx < rules.length; rIdx += 1) {
        const rule = rules[rIdx];
        if (rule === undefined) continue;
        const view = world.events(rule.event);
        const key = `ev:${rule.id ?? rule.event.name}:${String(rIdx)}`;
        let fired = 0;
        for (let i = 0; i < view.count; i += 1) {
          if (!canFire(key, rule.minGapSec, fired, rule.maxPerTick, now)) break;
          rule.run(view, i);
          fired += 1;
          applied += 1;
        }
      }
      return applied;
    },
  };
}
