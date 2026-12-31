// kairos/client/cues — Backend-agnostic presentation Cue & Event Presenter (ZERO Three.js / ZERO PixiJS imports!).
// Drives 3D OR 2D stages, cameras, VFX, FxClock, and SoundSink from ECS `CueQueue` AND typed `EventDef` streams with `minGapSec` & `maxPerTick`.

import type { EntityId } from "../protocol/ids.ts";
import type { Vec3 } from "../protocol/volume.ts";
import type { CueQueue } from "../sim/_cues.ts";
import type { ComponentShape } from "../sim/columns.ts";
import type { EventDef, EventView } from "../sim/events.ts";
import type { World } from "../sim/world.ts";
import type { FxClock } from "./fx-clock.ts";

export type CueVisualParam = "scaleX" | "scaleY" | "scaleZ" | "emissive" | "offsetY";

export interface CueSpringSpec {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly pitch?: number;
  readonly yaw?: number;
  readonly roll?: number;
  readonly fov?: number;
  readonly stiffness?: number;
  readonly damping?: number;
}

export interface CueStagePort {
  readonly origin?: Vec3;
  root?(entity: EntityId): { readonly rotation: { readonly y: number } } | undefined;
  setParamSpring?(entity: EntityId, param: CueVisualParam, peak: number, decay?: number): void;
  triggerRecoil?(entity: EntityId, spec: { readonly dx?: number; readonly dy?: number; readonly dz?: number; readonly pitch?: number; readonly decay?: number }): void;
  triggerFlash?(entity: EntityId, spec: { readonly color: number; readonly intensity?: number; readonly decay?: number; readonly mode?: "rim" | "fill" }): void;
  flash?(entity: EntityId, opts?: { readonly color?: number; readonly durationSec?: number; readonly alpha?: number }): void;
}

export interface CueCameraPort {
  addWave?(wave: { readonly amplitude: number; readonly frequencyHz: number; readonly decay: number }): void;
  addSpringOffset?(spec: CueSpringSpec): void;
}

export interface CueVfxPort<TOp = unknown> {
  play(
    ops: ReadonlyArray<TOp>,
    at: { readonly x: number; readonly y: number; readonly z: number; readonly yaw?: number; readonly tint?: number; readonly normal?: Vec3 },
  ): void;
}

export interface CueSoundPort {
  play(
    id: string,
    opts?: { readonly gain?: number; readonly rate?: number; readonly variant?: string; readonly x?: number; readonly y?: number; readonly z?: number },
  ): void;
}

export type CueVisualAction<TOp = unknown> =
  | { readonly kind: "paramSpring"; readonly on: "source" | "target"; readonly param: CueVisualParam; readonly peak: number; readonly decay?: number }
  | { readonly kind: "recoil"; readonly on: "source" | "target"; readonly dx?: number; readonly dy?: number; readonly dz?: number; readonly pitch?: number; readonly decay?: number }
  | { readonly kind: "flash"; readonly on: "source" | "target"; readonly color: number; readonly intensity?: number; readonly decay?: number; readonly mode?: "rim" | "fill" }
  | { readonly kind: "sound"; readonly id: string; readonly gain?: number; readonly rate?: number; readonly variant?: string; readonly positional?: boolean }
  | { readonly kind: "timeScale"; readonly on: "global" | "source" | "target"; readonly scale: number; readonly durationSec: number }
  | { readonly kind: "cameraWave"; readonly amplitude: number; readonly frequencyHz: number; readonly decay: number; readonly onlyFocus?: boolean }
  | { readonly kind: "cameraSpring"; readonly spec: CueSpringSpec; readonly onlyFocus?: boolean }
  | { readonly kind: "vfx"; readonly ops: ReadonlyArray<TOp>; readonly tint?: number }
  | { readonly kind: "call"; readonly run: (cues: CueQueue, index: number) => void };

export interface EventCueRule<Shape extends ComponentShape = ComponentShape, TOp = unknown> {
  readonly event: EventDef<string, Shape>;
  readonly id?: string;
  readonly minGapSec?: number;
  readonly maxPerTick?: number;
  readonly run: (view: EventView<Shape>, index: number, targets: CuePresenterTargets<TOp>) => void;
}

export interface CuePresenterTargets<TOp = unknown> {
  readonly stage?: CueStagePort;
  readonly fxClock?: FxClock;
  readonly camera?: CueCameraPort;
  readonly vfx?: CueVfxPort<TOp>;
  readonly sound?: CueSoundPort;
  /** Optional floating origin (defaults to `stage.origin`) subtracted from cue world coordinates before spawning VFX & positional sound. */
  readonly origin?: Vec3;
  readonly focusEntity?: () => EntityId | 0;
  /** Optional monotonic clock in seconds (defaults to `performance.now() / 1000`) used for `minGapSec` throttling. */
  readonly nowSec?: () => number;
  /** Optional declarative `EventDef` rules evaluated via `presentEvents(world)`. */
  readonly events?: ReadonlyArray<EventCueRule<ComponentShape, TOp>>;
  /** Optional per-cue rate limits (`minGapSec` and/or `maxPerTick`). */
  readonly limits?: Readonly<Record<string, { readonly minGapSec?: number; readonly maxPerTick?: number }>>;
}

export interface CuePresenter {
  present(cues: CueQueue): number;
  /** Evaluates registered `EventCueRule` entries against `world.events(...)` (call once per fixed sim step!). */
  presentEvents(world: World): number;
}

function matchesFocus(source: EntityId, target: EntityId | 0, onlyFocus: boolean | undefined, focusEntity: (() => EntityId | 0) | undefined): boolean {
  if (onlyFocus !== true || focusEntity === undefined) return true;
  const focused = focusEntity();
  return focused !== 0 && (source === focused || target === focused);
}

function runCameraCueAction<TOp>(
  action: Extract<CueVisualAction<TOp>, { readonly kind: "cameraWave" | "cameraSpring" }>,
  source: EntityId,
  target: EntityId | 0,
  targets: CuePresenterTargets<TOp>,
): boolean {
  if (targets.camera === undefined || !matchesFocus(source, target, action.onlyFocus, targets.focusEntity)) return false;
  if (action.kind === "cameraWave") { targets.camera.addWave?.(action); return targets.camera.addWave !== undefined; }
  targets.camera.addSpringOffset?.(action.spec);
  return targets.camera.addSpringOffset !== undefined;
}

function runEntityCueAction<TOp>(
  action: Extract<CueVisualAction<TOp>, { readonly kind: "paramSpring" | "recoil" | "flash" | "timeScale" }>,
  entity: EntityId,
  targets: CuePresenterTargets<TOp>,
): boolean {
  if (action.kind === "timeScale") {
    if (targets.fxClock === undefined) return false;
    targets.fxClock.setEntityScale(entity, action.scale, action.durationSec);
    return true;
  }
  const stage = targets.stage;
  if (stage === undefined) return false;
  if (action.kind === "paramSpring") { stage.setParamSpring?.(entity, action.param, action.peak, action.decay); return stage.setParamSpring !== undefined; }
  if (action.kind === "recoil") { stage.triggerRecoil?.(entity, action); return stage.triggerRecoil !== undefined; }
  if (stage.triggerFlash !== undefined) { stage.triggerFlash(entity, action); return true; }
  if (stage.flash !== undefined) { stage.flash(entity, { color: action.color }); return true; }
  return false;
}

function runVfxCue<TOp>(action: Extract<CueVisualAction<TOp>, { readonly kind: "vfx" }>, cues: CueQueue, index: number, targets: CuePresenterTargets<TOp>): boolean {
  if (targets.vfx === undefined) return false;
  const srcRoot = targets.stage?.root?.(cues.sourceAt(index));
  const orig = targets.origin ?? targets.stage?.origin;
  targets.vfx.play(action.ops, {
    x: cues.pointXAt(index) - (orig?.x ?? 0),
    y: cues.pointYAt(index) - (orig?.y ?? 0),
    z: cues.pointZAt(index) - (orig?.z ?? 0),
    normal: { x: cues.normalXAt(index), y: cues.normalYAt(index), z: cues.normalZAt(index) },
    ...(srcRoot === undefined ? {} : { yaw: srcRoot.rotation.y }),
    ...(action.tint === undefined ? {} : { tint: action.tint }),
  });
  return true;
}

function runSoundCue<TOp>(action: Extract<CueVisualAction<TOp>, { readonly kind: "sound" }>, cues: CueQueue, index: number, targets: CuePresenterTargets<TOp>): boolean {
  if (targets.sound === undefined) return false;
  const orig = targets.origin ?? targets.stage?.origin;
  targets.sound.play(action.id, {
    ...(action.gain === undefined ? {} : { gain: action.gain }),
    ...(action.rate === undefined ? {} : { rate: action.rate }),
    ...(action.variant === undefined ? {} : { variant: action.variant }),
    ...(action.positional === true
      ? { x: cues.pointXAt(index) - (orig?.x ?? 0), y: cues.pointYAt(index) - (orig?.y ?? 0), z: cues.pointZAt(index) - (orig?.z ?? 0) }
      : {}),
  });
  return true;
}

function runCueVisualAction<TOp>(action: CueVisualAction<TOp>, cues: CueQueue, index: number, targets: CuePresenterTargets<TOp>): boolean {
  if (action.kind === "call") { action.run(cues, index); return true; }
  if (action.kind === "vfx") return runVfxCue(action, cues, index, targets);
  if (action.kind === "sound") return runSoundCue(action, cues, index, targets);
  const source = cues.sourceAt(index);
  const target = cues.targetAt(index);
  if (action.kind === "cameraWave" || action.kind === "cameraSpring") return runCameraCueAction(action, source, target, targets);
  if (action.kind === "timeScale" && action.on === "global") {
    targets.fxClock?.setGlobalScale(action.scale, action.durationSec);
    return targets.fxClock !== undefined;
  }
  const entity = action.on === "source" ? source : target;
  return entity !== 0 && runEntityCueAction(action, entity, targets);
}

/** Helper preserving strong EventDef shape typing when declaring `EventCueRule` entries. */
export function defineEventCue<Shape extends ComponentShape, TOp = unknown>(
  rule: EventCueRule<Shape, TOp>,
): EventCueRule<ComponentShape, TOp> {
  return {
    event: rule.event,
    ...(rule.id === undefined ? {} : { id: rule.id }),
    ...(rule.minGapSec === undefined ? {} : { minGapSec: rule.minGapSec }),
    ...(rule.maxPerTick === undefined ? {} : { maxPerTick: rule.maxPerTick }),
    run: (view, idx, targets): void => {
      rule.run(view, idx, targets);
    },
  };
}

export function makeCuePresenter<TOp = unknown>(
  table: Readonly<Record<string, ReadonlyArray<CueVisualAction<TOp>>>>,
  targets: CuePresenterTargets<TOp>,
): CuePresenter {
  const actionsByCue = new Map(Object.entries(table));
  const lastPlayedAt = new Map<string, number>();
  const readNow = targets.nowSec ?? (() => performance.now() / 1000);

  function canFire(key: string, minGapSec: number | undefined, tickCount: number, maxPerTick: number | undefined, now: number): boolean {
    if (maxPerTick !== undefined && tickCount >= maxPerTick) return false;
    if (minGapSec !== undefined && minGapSec > 0) {
      const prev = lastPlayedAt.get(key);
      if (prev !== undefined && now - prev < minGapSec) return false;
    }
    lastPlayedAt.set(key, now);
    return true;
  }

  return {
    present(cues: CueQueue): number {
      const applied = { count: 0 };
      const now = readNow();
      const tickCounts = new Map<string, number>();
      for (let i = 0; i < cues.count; i += 1) {
        const cueId = cues.cueIdAt(i);
        const actions = actionsByCue.get(cueId);
        if (actions === undefined) continue;
        const lim = targets.limits?.[cueId];
        const curCount = tickCounts.get(cueId) ?? 0;
        if (!canFire(`cue:${cueId}`, lim?.minGapSec, curCount, lim?.maxPerTick, now)) continue;
        tickCounts.set(cueId, curCount + 1);
        for (const action of actions) {
          if (runCueVisualAction(action, cues, i, targets)) applied.count += 1;
        }
      }
      return applied.count;
    },
    presentEvents(world: World): number {
      const rules = targets.events;
      if (rules === undefined || rules.length === 0) return 0;
      const now = readNow();
      const applied = { count: 0 };
      for (let rIdx = 0; rIdx < rules.length; rIdx += 1) {
        const rule = rules[rIdx];
        if (rule === undefined) continue;
        const view = world.events(rule.event);
        const key = `ev:${rule.id ?? rule.event.name}:${String(rIdx)}`;
        const fired = { n: 0 };
        for (let i = 0; i < view.count; i += 1) {
          if (!canFire(key, rule.minGapSec, fired.n, rule.maxPerTick, now)) break;
          rule.run(view, i, targets);
          fired.n += 1;
          applied.count += 1;
        }
      }
      return applied.count;
    },
  };
}
