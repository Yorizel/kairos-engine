// Internal Stage helpers (not publicly exported): split-body AnimationClip filtering, play/atSec/fade/lower playback,
// boneless recoil pivot spring, validated flash specs, and fixed 8-PointLight entity pool (always visible = zero shader recompile!).

import {
  AnimationClip,
  AnimationMixer,
  BoxGeometry,
  CircleGeometry,
  Color,
  CylinderGeometry,
  LoopOnce,
  LoopRepeat,
  PointLight,
  RingGeometry,
  SphereGeometry,
  type AnimationAction,
  type BufferGeometry,
  type Group,
  type Object3D,
  type Scene,
} from "three/webgpu";
import { abs, length, max, positionLocal } from "three/tsl";
import type { EntityId } from "../protocol/ids.ts";
import type { VolumeShape } from "../protocol/volume.ts";

export type StageClipSpec =
  | string
  | {
      readonly clip: string;
      readonly loop?: boolean;
      readonly play?: number;
      readonly atSec?: number;
      readonly fade?: number;
      readonly lower?: string;
    };

export interface RecoilSpec {
  readonly dx?: number;
  readonly dy?: number;
  readonly dz?: number;
  readonly pitch?: number;
  readonly decay?: number;
}

export interface FlashSpec {
  readonly color: number;
  readonly intensity?: number;
  readonly decay?: number;
  readonly mode?: "rim" | "fill";
}

export interface RecoilState {
  dx: number; dy: number; dz: number; pitch: number; decay: number;
}

export interface FlashState {
  r: number; g: number; b: number; intensity: number; decay: number; mode: "rim" | "fill";
}

export interface AnimEntryState {
  readonly actions: Map<string, AnimationAction>;
  readonly upperActions: Map<string, AnimationAction>;
  readonly lowerActions: Map<string, AnimationAction>;
  mixer: AnimationMixer | undefined;
  activeAction: AnimationAction | undefined;
  clipLoop: boolean;
  clipPlay: number | undefined;
  lowerClip: string;
}

export function collectUpperBoneNames(root: Object3D, upperBoneName: string): ReadonlySet<string> | undefined {
  const anchor = root.getObjectByName(upperBoneName);
  if (anchor === undefined) return undefined;
  const names = new Set<string>();
  anchor.traverse((node) => {
    if (node.name.length > 0) names.add(node.name);
  });
  return names;
}

function trackTargetName(trackName: string): string {
  const dot = trackName.indexOf(".");
  return dot === -1 ? trackName : trackName.slice(0, dot);
}

export function registerClipActions(
  entry: AnimEntryState,
  key: string,
  clip: AnimationClip,
  upperBones: ReadonlySet<string> | undefined,
): void {
  const mixer = entry.mixer;
  if (mixer === undefined) return;
  entry.actions.set(key, mixer.clipAction(clip));
  if (upperBones === undefined) return;
  const upperTracks = clip.tracks.filter((tr) => upperBones.has(trackTargetName(tr.name)));
  const lowerTracks = clip.tracks.filter((tr) => !upperBones.has(trackTargetName(tr.name)));
  if (upperTracks.length > 0) entry.upperActions.set(key, mixer.clipAction(new AnimationClip(`${clip.name}__upper`, clip.duration, upperTracks)));
  if (lowerTracks.length > 0) entry.lowerActions.set(key, mixer.clipAction(new AnimationClip(`${clip.name}__lower`, clip.duration, lowerTracks)));
}

function applyClipLoop(action: AnimationAction, loop: boolean): void {
  action.setLoop(loop ? LoopRepeat : LoopOnce, loop ? Number.POSITIVE_INFINITY : 1);
  action.clampWhenFinished = !loop;
}

function switchLowerLayer(entry: AnimEntryState, lowerKey: string | undefined, fade: number): void {
  if (lowerKey === undefined) {
    if (entry.lowerClip !== "") {
      entry.lowerActions.get(entry.lowerClip)?.fadeOut(fade);
      entry.lowerClip = "";
    }
    return;
  }
  if (entry.lowerClip === lowerKey) return;
  entry.lowerActions.get(entry.lowerClip)?.fadeOut(fade);
  const nextLower = entry.lowerActions.get(lowerKey);
  if (nextLower === undefined) return;
  applyClipLoop(nextLower, true);
  nextLower.timeScale = 1;
  nextLower.reset().fadeIn(fade).play();
  entry.lowerClip = lowerKey;
}

interface ParsedClipSpec {
  readonly key: string;
  readonly loop: boolean;
  readonly playGen: number | undefined;
  readonly atSec: number | undefined;
  readonly fade: number;
  readonly lowerKey: string | undefined;
}

function parseClipSpec(spec: StageClipSpec): ParsedClipSpec {
  if (typeof spec === "string") {
    return { key: spec, loop: true, playGen: undefined, atSec: undefined, fade: 0.12, lowerKey: undefined };
  }
  return {
    key: spec.clip,
    loop: spec.loop !== false,
    playGen: spec.play,
    atSec: spec.atSec,
    fade: Math.max(0, spec.fade ?? 0.12),
    lowerKey: spec.lower,
  };
}

function startOrUpdateAction(entry: AnimEntryState, next: AnimationAction, p: ParsedClipSpec): void {
  const restart = p.playGen !== undefined && p.playGen !== entry.clipPlay;
  if (entry.activeAction !== next || restart) {
    entry.activeAction?.fadeOut(p.fade);
    applyClipLoop(next, p.loop);
    next.reset();
    if (p.fade > 0 && !restart) next.fadeIn(p.fade);
    else next.setEffectiveWeight(1);
    next.play();
    entry.activeAction = next;
    entry.clipLoop = p.loop;
    entry.clipPlay = p.playGen;
  } else if (entry.clipLoop !== p.loop) {
    applyClipLoop(next, p.loop);
    next.paused = false;
    next.enabled = true;
    entry.clipLoop = p.loop;
  }
}

export function playClipSpec(entry: AnimEntryState, spec: StageClipSpec | undefined, assetId: string): void {
  if (spec === undefined) return;
  const p = parseClipSpec(spec);
  const useSplit = p.lowerKey !== undefined && entry.upperActions.has(p.key);
  const next = (useSplit ? entry.upperActions : entry.actions).get(p.key);
  if (next === undefined) {
    const avail = Array.from(entry.actions.keys());
    throw new RangeError(`Unknown clip "${p.key}" on asset "${assetId}". Available clips: [${avail.join(", ")}]`);
  }
  if (useSplit && !entry.lowerActions.has(p.lowerKey)) {
    const avail = Array.from(entry.lowerActions.keys());
    throw new RangeError(`Unknown lower clip "${p.lowerKey}" on asset "${assetId}". Available clips: [${avail.join(", ")}]`);
  }
  switchLowerLayer(entry, useSplit ? p.lowerKey : undefined, p.fade);
  startOrUpdateAction(entry, next, p);
  if (p.atSec !== undefined && Number.isFinite(p.atSec)) {
    const dur = next.getClip().duration;
    const clamped = p.loop && dur > 0 ? ((p.atSec % dur) + dur) % dur : Math.max(0, Math.min(dur, p.atSec));
    next.timeScale = 0;
    next.time = clamped;
  } else {
    next.timeScale = 1;
  }
}

export function makeRecoilState(spec: RecoilSpec): RecoilState {
  const dx = spec.dx ?? 0;
  const dy = spec.dy ?? 0;
  const dz = spec.dz ?? 0;
  const pitch = spec.pitch ?? 0;
  const decay = spec.decay ?? 18;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz) || !Number.isFinite(pitch) || !Number.isFinite(decay) || decay <= 0) {
    throw new RangeError("RecoilSpec values must be finite and decay > 0");
  }
  return { dx, dy, dz, pitch, decay };
}

export function stepRecoilPivot(pivot: Group, recoil: RecoilState | undefined, dt: number): RecoilState | undefined {
  if (recoil === undefined) return undefined;
  const factor = Math.exp(-recoil.decay * dt);
  recoil.dx *= factor;
  recoil.dy *= factor;
  recoil.dz *= factor;
  recoil.pitch *= factor;
  const mag = Math.abs(recoil.dx) + Math.abs(recoil.dy) + Math.abs(recoil.dz) + Math.abs(recoil.pitch);
  if (mag < 1e-4) {
    pivot.position.set(0, 0, 0);
    pivot.rotation.set(0, 0, 0);
    return undefined;
  }
  pivot.position.set(recoil.dx, recoil.dy, recoil.dz);
  pivot.rotation.x = recoil.pitch;
  return recoil;
}

export function makeFlashState(spec: FlashSpec): FlashState {
  const intensity = spec.intensity ?? 1.5;
  const decay = spec.decay ?? 14;
  if (!Number.isInteger(spec.color) || spec.color < 0 || spec.color > 0xffffff) {
    throw new RangeError(`Invalid FlashSpec color: ${String(spec.color)}`);
  }
  if (!Number.isFinite(intensity) || intensity < 0 || !Number.isFinite(decay) || decay <= 0) {
    throw new RangeError("FlashSpec requires finite intensity >= 0 and decay > 0");
  }
  const c = new Color(spec.color);
  return { r: c.r, g: c.g, b: c.b, intensity, decay, mode: spec.mode ?? "fill" };
}

export interface EntityLightCandidate {
  readonly entity: EntityId;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly color: number;
  readonly intensity: number;
  readonly range: number;
}

export interface StageLightPool {
  sync(candidates: ReadonlyArray<EntityLightCandidate>, focusX: number, focusZ: number): void;
  dispose(): void;
}

const FIXED_STAGE_LIGHTS = 8;

export interface ExternalClipLoaded {
  readonly key: string;
  readonly clipName: string | undefined;
  readonly animations: ReadonlyArray<AnimationClip>;
}

export function listNodeNames(root: Object3D): string[] {
  const names: string[] = [];
  root.traverse((n) => {
    if (n.name.length > 0) names.push(n.name);
  });
  return names;
}

export interface AttachGlbClipsSpec {
  readonly entry: AnimEntryState;
  readonly obj: Object3D;
  readonly assetId: string;
  readonly upperBone: string | undefined;
  readonly embedded: ReadonlyArray<AnimationClip>;
  readonly external: ReadonlyArray<ExternalClipLoaded>;
}

export function attachGlbClips(spec: AttachGlbClipsSpec): void {
  const { entry, obj, assetId, upperBone, embedded, external } = spec;
  // Validate upperBone & ALL external clip picks BEFORE creating AnimationMixer or mutating entry!
  const upperBones = upperBone === undefined ? undefined : collectUpperBoneNames(obj, upperBone);
  if (upperBone !== undefined && upperBones === undefined) {
    throw new RangeError(`Missing upperBone "${upperBone}" on asset "${assetId}". Available nodes: [${listNodeNames(obj).slice(0, 16).join(", ")}]`);
  }
  const resolvedExternal: Array<{ readonly key: string; readonly clip: AnimationClip }> = [];
  for (const ext of external) {
    const picked = ext.clipName === undefined ? ext.animations[0] : ext.animations.find((a) => a.name === ext.clipName);
    if (picked === undefined) {
      const avail = ext.animations.map((a) => a.name);
      throw new RangeError(`Missing clip "${ext.clipName ?? "(index 0)"}" for key "${ext.key}" on asset "${assetId}". Available clips: [${avail.join(", ")}]`);
    }
    resolvedExternal.push({ key: ext.key, clip: picked });
  }
  if (embedded.length === 0 && resolvedExternal.length === 0) return;
  entry.mixer = new AnimationMixer(obj);
  for (const clip of embedded) {
    if (clip.name.length > 0) registerClipActions(entry, clip.name, clip, upperBones);
  }
  for (const { key, clip } of resolvedExternal) registerClipActions(entry, key, clip, upperBones);
}

export function shapeCacheKey(shape: VolumeShape): string {
  switch (shape.shape) {
    case "sphere": return `sphere:${String(shape.radius)}`;
    case "cylinder": return `cyl:${String(shape.radius)}:${String(shape.halfHeight)}`;
    case "annulus": return `ann:${String(shape.innerRadius)}:${String(shape.outerRadius)}:${String(shape.halfHeight)}`;
    case "obb": return `obb:${String(shape.halfX)}:${String(shape.halfY)}:${String(shape.halfZ)}`;
    case "corridor": return `cor:${String(shape.length)}:${String(shape.halfWidth)}:${String(shape.halfHeight)}`;
    case "cone": return `cone:${String(shape.radius)}:${String(shape.halfAngleRad)}:${String(shape.halfHeight)}`;
  }
}

const clampDim = (v: number): number => Math.min(1e15, Math.max(1e-4, v));

export function geometryForShape(shape: VolumeShape): BufferGeometry {
  switch (shape.shape) {
    case "sphere": return new SphereGeometry(clampDim(shape.radius), 24, 16);
    case "cylinder": return new CylinderGeometry(clampDim(shape.radius), clampDim(shape.radius), clampDim(shape.halfHeight) * 2, 24);
    case "annulus": {
      const inner = clampDim(shape.innerRadius);
      const outer = Math.max(inner + 1e-4, clampDim(shape.outerRadius));
      return new RingGeometry(inner, outer, 32).rotateX(-Math.PI / 2);
    }
    case "obb": return new BoxGeometry(clampDim(shape.halfX) * 2, clampDim(shape.halfY) * 2, clampDim(shape.halfZ) * 2);
    case "corridor": {
      const len = clampDim(shape.length);
      return new BoxGeometry(clampDim(shape.halfWidth) * 2, clampDim(shape.halfHeight) * 2, len).translate(0, 0, len / 2);
    }
    case "cone": {
      const half = Math.max(1e-4, Math.min(Math.PI, shape.halfAngleRad));
      return new CircleGeometry(clampDim(shape.radius), 24, -Math.PI / 2 - half, half * 2).rotateX(-Math.PI / 2);
    }
  }
}

export function shapeFillMetric(shape: VolumeShape) {
  switch (shape.shape) {
    case "sphere": return length(positionLocal).div(clampDim(shape.radius)).clamp(0, 1);
    case "cylinder":
    case "cone":
      return length(positionLocal.xz).div(clampDim(shape.radius)).clamp(0, 1);
    case "annulus": {
      const inner = clampDim(shape.innerRadius);
      const span = Math.max(1e-4, clampDim(shape.outerRadius) - inner);
      return length(positionLocal.xz).sub(inner).div(span).clamp(0, 1);
    }
    case "obb":
      return max(abs(positionLocal.x).div(clampDim(shape.halfX)), abs(positionLocal.z).div(clampDim(shape.halfZ))).clamp(0, 1);
    case "corridor":
      return positionLocal.z.div(clampDim(shape.length)).clamp(0, 1);
  }
}

export function makeStageLightPool(scene: Scene): StageLightPool {
  // Always keep visible = true and drive only intensity so Three.js LightsNode never invalidates shader caches!
  const lights: PointLight[] = Array.from({ length: FIXED_STAGE_LIGHTS }, () => {
    const l = new PointLight(0xffffff, 0, 10);
    l.visible = true;
    scene.add(l);
    return l;
  });

  return {
    sync(candidates, focusX, focusZ): void {
      const sorted = candidates.length <= FIXED_STAGE_LIGHTS
        ? candidates
        : candidates.toSorted((a, b) => {
            const da = (a.x - focusX) ** 2 + (a.z - focusZ) ** 2;
            const db = (b.x - focusX) ** 2 + (b.z - focusZ) ** 2;
            return da === db ? a.entity - b.entity : da - db;
          });
      for (let i = 0; i < FIXED_STAGE_LIGHTS; i += 1) {
        const l = lights[i];
        if (l === undefined) continue;
        const c = sorted[i];
        if (c === undefined) {
          l.intensity = 0;
        } else {
          l.position.set(c.x, c.y, c.z);
          l.color.setHex(c.color);
          l.intensity = c.intensity;
          l.distance = c.range;
        }
      }
    },
    dispose(): void {
      for (const l of lights) {
        scene.remove(l);
        l.dispose();
      }
    },
  };
}
