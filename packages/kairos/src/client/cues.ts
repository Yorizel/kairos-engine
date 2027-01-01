// kairos/client/cues — Extensible, 100% typed presentation Presenter (`makePresenter` + `defineEventCue`, ZERO Three.js / ZERO PixiJS!).
// Plug subsystem `.cues` records directly into `handlers: { ...stage.cues, ...vfx.cues, ...sound.cues, ...camera.cues, ...fxClock.cues, custom }`.

import type { EntityId, SimTick } from "../protocol/ids.ts";
import type { Vec3 } from "../protocol/volume.ts";
import type { CueQueue } from "../sim/_cues.ts";
import type { ComponentShape } from "../sim/columns.ts";
import type { EventDef, EventView } from "../sim/events.ts";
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
  /** Presents cues emitted during the current fixed sim step (call ONCE per sim step!). */
  present(cues: CueQueue): number;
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

  function buildContext(cues: CueQueue, i: number, cueId: string): CueContext {
    const origin = options.origin ?? ZERO_ORIGIN;
    const source = cues.sourceAt(i);
    const target = cues.targetAt(i);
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
      key: cues.keyAt(i),
      source,
      target,
      point: { x: cues.pointXAt(i) - origin.x, y: cues.pointYAt(i) - origin.y, z: cues.pointZAt(i) - origin.z },
      normal: { x: cues.normalXAt(i), y: cues.normalYAt(i), z: cues.normalZAt(i) },
      tick: cues.tickAt(i),
      origin,
      focused,
      ...(yaw === undefined ? {} : { sourceYaw: yaw }),
    };
  }

  return {
    present(cues: CueQueue): number {
      let applied = 0;
      const now = readNow();
      const tickCounts = new Map<string, number>();
      for (let i = 0; i < cues.count; i += 1) {
        const cueId = cues.cueIdAt(i);
        const steps = actionsByCue.get(cueId);
        if (steps === undefined) continue;
        const lim = options.limits?.[cueId];
        const curCount = tickCounts.get(cueId) ?? 0;
        if (!canFire(`cue:${cueId}`, lim?.minGapSec, curCount, lim?.maxPerTick, now)) continue;
        tickCounts.set(cueId, curCount + 1);
        const ctx = buildContext(cues, i, cueId);
        for (const step of steps) {
          runStep(options.handlers, step.kind, step, ctx);
          applied += 1;
        }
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
