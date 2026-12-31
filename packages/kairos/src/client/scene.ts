// kairos/client/scene — First-party ECS 3D projector (`makeStage` reading Visual + Transform + Attached, replacing VisualPool),
// declarative `CuePresenter` (focusEntity filter + `{ kind: "call", run }`), and cached-geometry `VolumeOverlay` (`MeshBasicMaterial({ fog: false })`, `setPose`, `setOpacity`).

import { Predicate } from "effect";
import {
  AnimationMixer, Box3, BoxGeometry, CapsuleGeometry, CircleGeometry, CylinderGeometry, DoubleSide,
  Group, LoopOnce, LoopRepeat, Mesh, MeshBasicMaterial, PointLight, RingGeometry, SphereGeometry,
  Vector3, type AnimationAction, type AnimationClip, type BufferGeometry, type Material,
  type Object3D, type Scene, type SkinnedMesh,
} from "three/webgpu";
import { clone as cloneSkinned } from "three/addons/utils/SkeletonUtils.js";
import { entityId, isEntityId, type EntityId } from "../protocol/ids.ts";
import { isValidVolumeShape, type VolumeShape } from "../protocol/volume.ts";
import type { CueQueue } from "../sim/_cues.ts";
import { Attached, Transform, Visual } from "../sim/columns.ts";
import type { World } from "../sim/world.ts";
import type { CameraStack, SpringSpec } from "./camera.ts";
import type { FxClock } from "./fx-clock.ts";
import type { VfxOp, VfxSystem } from "./vfx.ts";

export type VisualParam = "scaleX" | "scaleY" | "scaleZ" | "emissive" | "offsetY";

export interface VisualPose { readonly x: number; readonly y: number; readonly z: number; readonly yaw: number }
export interface LoadedModel { readonly scene: Object3D; readonly animations: ReadonlyArray<AnimationClip> }
export type StageClipSpec = string | { readonly clip: string; readonly loop?: boolean };

export interface VisualAsset {
  readonly id: string;
  readonly url?: string;
  readonly height?: number;
  readonly clips?: Readonly<Record<string, string>>;
  readonly sockets?: ReadonlyArray<string>;
  readonly shared?: boolean;
  readonly light?: { readonly color: number; readonly intensity: number; readonly range: number; readonly y: number };
}

export interface StageOptions {
  readonly scene: Scene;
  readonly assets: ReadonlyArray<VisualAsset>;
  readonly builders?: Readonly<Record<string, () => Object3D>>;
  readonly load?: (url: string) => Promise<LoadedModel>;
  readonly onLoadError?: (url: string, error: unknown) => void;
  readonly clipOf?: (world: World, entity: EntityId) => StageClipSpec | undefined;
}

export interface Stage {
  bind(world: World): void;
  root(entity: EntityId): Object3D | undefined;
  readonly size: number;
  capture(): void;
  project(alpha: number, dtOf?: (entity: EntityId) => number): void;
  registerSubMesh(entity: EntityId, subMesh: Object3D, zoneBit: number): void;
  setVisibilityMask(entity: EntityId, maskU32: number): void;
  refreshMaterials(entity: EntityId): void;
  setParamSpring(entity: EntityId, param: VisualParam, peak: number, decay?: number): void;
  stepPresentation(fxClock: FxClock): void;
  dispose(): void;
}

interface ParamSpring { value: number; rest: number; decay: number }
interface ThreeColorLike { readonly isColor: true; readonly r: number; readonly g: number; readonly b: number; setRGB(r: number, g: number, b: number): unknown }
interface EmissiveMaterial { readonly emissive: ThreeColorLike; emissiveIntensity: number }
interface SharedMaterialTrack {
  readonly baseR: number;
  readonly baseG: number;
  readonly baseB: number;
  readonly baseIsBlack: boolean;
  readonly baseIntensity: number;
  readonly deltas: Map<number, number>;
}

interface StageEntry {
  readonly entity: EntityId;
  readonly asset: number;
  readonly root: Group;
  readonly own: Set<{ dispose(): void }>;
  readonly prev: { x: number; y: number; z: number; yaw: number };
  readonly subMeshes: Array<{ readonly obj: Object3D; readonly bit: number }>;
  readonly springs: Map<VisualParam, ParamSpring>;
  readonly actions: Map<string, AnimationAction>;
  mixer: AnimationMixer | undefined;
  clip: string;
  clipLoop: boolean;
  parent: number;
  baseY: number;
  materials: ReadonlyArray<EmissiveMaterial>;
}

const VISUAL_QUERY = { all: [Visual, Transform] };

// Official Three.js duck-checks (`isColor`, `isMesh`, `isSkinnedMesh`) never break across symlinked `link:` realms!
function isThreeColor(v: unknown): v is ThreeColorLike {
  return Predicate.isObject(v) && v.isColor === true && typeof v.r === "number" && typeof v.g === "number" && typeof v.b === "number" && typeof v.setRGB === "function";
}

function isThreeMesh(node: Object3D): node is Mesh {
  return "isMesh" in node && node.isMesh === true;
}

function isThreeSkinnedMesh(node: Object3D): node is SkinnedMesh {
  return "isSkinnedMesh" in node && node.isSkinnedMesh === true;
}

function isEmissiveMaterial(mat: unknown): mat is EmissiveMaterial {
  return Predicate.isObject(mat) && isThreeColor(mat.emissive) && typeof mat.emissiveIntensity === "number";
}

function collectEmissiveMaterials(root: Object3D): EmissiveMaterial[] {
  const seen = new Set<EmissiveMaterial>();
  root.traverse((node) => {
    if (!isThreeMesh(node)) return;
    const mat: unknown = node.material;
    if (Array.isArray(mat)) {
      for (const item of mat) {
        if (isEmissiveMaterial(item)) seen.add(item);
      }
    } else if (isEmissiveMaterial(mat)) {
      seen.add(mat);
    }
  });
  return Array.from(seen);
}

function cloneMaterialInstance(mat: Material, own: Set<{ dispose(): void }>): Material {
  const cloned = mat.clone();
  own.add(cloned);
  return cloned;
}

function cloneEntryMaterials(obj: Object3D, own: Set<{ dispose(): void }>): void {
  obj.traverse((node) => {
    if (isThreeSkinnedMesh(node)) own.add(node.skeleton);
    if (!isThreeMesh(node)) return;
    const mat = node.material;
    if (Array.isArray(mat)) {
      node.material = mat.map((item) => cloneMaterialInstance(item, own));
    } else {
      node.material = cloneMaterialInstance(mat, own);
    }
  });
}

function isMarkedShared(res: unknown): boolean {
  return Predicate.isObject(res) && Predicate.isObject(res.userData) && res.userData.shared === true;
}

function registerOwnedResource(
  res: { dispose(): void },
  own: Set<{ dispose(): void }>,
  refs: WeakMap<{ dispose(): void }, number>,
  sharedSet: WeakSet<object>,
): void {
  if (own.has(res) || isMarkedShared(res) || sharedSet.has(res)) return;
  const cur = refs.get(res) ?? 0;
  if (cur > 0) {
    // Seen on a second live instance: mark permanently shared so despawn never breaks siblings!
    sharedSet.add(res);
    refs.delete(res);
    return;
  }
  refs.set(res, 1);
  own.add(res);
}

function collectOwnedResources(
  obj: Object3D,
  own: Set<{ dispose(): void }>,
  refs: WeakMap<{ dispose(): void }, number>,
  sharedSet: WeakSet<object>,
): void {
  obj.traverse((node) => {
    if (!isThreeMesh(node)) return;
    registerOwnedResource(node.geometry, own, refs, sharedSet);
    const mat = node.material;
    if (Array.isArray(mat)) {
      for (const item of mat) registerOwnedResource(item, own, refs, sharedSet);
    } else {
      registerOwnedResource(mat, own, refs, sharedSet);
    }
  });
}

function createSharedMaterialTrack(mat: EmissiveMaterial): SharedMaterialTrack {
  const { r: baseR, g: baseG, b: baseB } = mat.emissive;
  return {
    baseR,
    baseG,
    baseB,
    baseIsBlack: baseR <= 0 && baseG <= 0 && baseB <= 0,
    baseIntensity: mat.emissiveIntensity,
    deltas: new Map<number, number>(),
  };
}

function setMaterialEmissiveDelta(
  sharedMats: WeakMap<EmissiveMaterial, SharedMaterialTrack>,
  mat: EmissiveMaterial,
  entity: EntityId,
  delta: number,
): void {
  const existing = sharedMats.get(mat);
  if (existing === undefined && delta <= 0) return;
  const track = existing ?? createSharedMaterialTrack(mat);
  sharedMats.set(mat, track);
  if (delta <= 0) track.deltas.delete(entity);
  else track.deltas.set(entity, delta);

  if (track.deltas.size === 0) {
    mat.emissive.setRGB(track.baseR, track.baseG, track.baseB);
    mat.emissiveIntensity = track.baseIntensity;
    sharedMats.delete(mat);
    return;
  }
  const maxDelta = Array.from(track.deltas.values()).reduce((best, d) => (d > best ? d : best), 0);
  if (track.baseIsBlack) {
    mat.emissive.setRGB(1, 1, 1);
    mat.emissiveIntensity = maxDelta;
  } else {
    mat.emissiveIntensity = track.baseIntensity + maxDelta;
  }
}

function applyParamValue(
  sharedMats: WeakMap<EmissiveMaterial, SharedMaterialTrack>,
  entry: StageEntry,
  param: VisualParam,
  value: number,
): void {
  switch (param) {
    case "scaleX": entry.root.scale.x = value; return;
    case "scaleY": entry.root.scale.y = value; return;
    case "scaleZ": entry.root.scale.z = value; return;
    case "offsetY": entry.root.position.y = entry.baseY + value; return;
    case "emissive":
      for (const mat of entry.materials) setMaterialEmissiveDelta(sharedMats, mat, entry.entity, value);
  }
}

function restForParam(param: VisualParam): number {
  return param === "scaleX" || param === "scaleY" || param === "scaleZ" ? 1 : 0;
}

function stepEntrySprings(sharedMats: WeakMap<EmissiveMaterial, SharedMaterialTrack>, entry: StageEntry, dt: number): void {
  for (const [param, sp] of entry.springs) {
    sp.value = sp.rest + (sp.value - sp.rest) * Math.exp(-sp.decay * dt);
    if (Math.abs(sp.value - sp.rest) < 1e-3) {
      applyParamValue(sharedMats, entry, param, sp.rest);
      entry.springs.delete(param);
    } else {
      applyParamValue(sharedMats, entry, param, sp.value);
    }
  }
}

function normalizeHeight(model: Object3D, height: number): void {
  // Refresh world/skeleton matrices first so SkeletonUtils.clone bindMatrixInverse is up to date!
  model.updateMatrixWorld(true);
  const box = new Box3().setFromObject(model);
  const size = box.getSize(new Vector3());
  const center = box.getCenter(new Vector3());
  const s = height / Math.max(0.01, size.y);
  model.scale.multiplyScalar(s);
  model.position.set(-center.x * s, -box.min.y * s, -center.z * s);
}

const lerpYaw = (a: number, b: number, t: number): number => a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * t;

function applyClipLoop(action: AnimationAction, loop: boolean): void {
  action.setLoop(loop ? LoopRepeat : LoopOnce, loop ? Number.POSITIVE_INFINITY : 1);
  action.clampWhenFinished = !loop;
}

function playClip(entry: StageEntry, spec: StageClipSpec | undefined): void {
  if (spec === undefined) return;
  const key = typeof spec === "string" ? spec : spec.clip;
  const loop = typeof spec === "string" ? true : spec.loop !== false;
  const next = entry.actions.get(key);
  if (next === undefined) return;
  if (entry.clip === key) {
    if (entry.clipLoop !== loop) {
      applyClipLoop(next, loop);
      next.paused = false;
      next.enabled = true;
      entry.clipLoop = loop;
    }
    return;
  }
  entry.actions.get(entry.clip)?.fadeOut(0.12);
  applyClipLoop(next, loop);
  next.reset().fadeIn(0.12).play();
  entry.clip = key;
  entry.clipLoop = loop;
}

function tryReadAttached(world: World): { readonly parent: ReturnType<World["read"]>; readonly socket: ReturnType<World["read"]> } | undefined {
  try {
    return { parent: world.read(Attached.fields.parent), socket: world.read(Attached.fields.socket) };
  } catch {
    return undefined;
  }
}

export function makeStage(options: StageOptions): Stage {
  const entries = new Map<EntityId, StageEntry>();
  const cache = new Map<string, Promise<LoadedModel>>();
  const sharedMats = new WeakMap<EmissiveMaterial, SharedMaterialTrack>();
  const resourceRefs = new WeakMap<{ dispose(): void }, number>();
  const sharedResources = new WeakSet<object>();
  const ref: { world?: World } = {};

  const loadOnce = (url: string): Promise<LoadedModel> => {
    const existing = cache.get(url);
    if (existing !== undefined) return existing;
    if (options.load === undefined) throw new RangeError(`StageOptions.load is required to load GLB "${url}"`);
    const pending = options.load(url).catch((err: unknown) => {
      cache.delete(url);
      throw err;
    });
    cache.set(url, pending);
    return pending;
  };

  function rescanMaterials(entry: StageEntry): void {
    for (const mat of entry.materials) setMaterialEmissiveDelta(sharedMats, mat, entry.entity, 0);
    entry.materials = collectEmissiveMaterials(entry.root);
    const activeEmissive = entry.springs.get("emissive");
    if (activeEmissive !== undefined) {
      for (const mat of entry.materials) setMaterialEmissiveDelta(sharedMats, mat, entry.entity, activeEmissive.value);
    }
  }

  function dropEntry(id: EntityId, entry: StageEntry): void {
    for (const [param, sp] of entry.springs) applyParamValue(sharedMats, entry, param, sp.rest);
    entry.springs.clear();
    entry.mixer?.stopAllAction();
    entry.root.removeFromParent();
    // Dispose ONLY non-shared per-entity resources (shared/cached geometries & materials survive!).
    for (const d of entry.own) {
      if (sharedResources.has(d) || isMarkedShared(d)) continue;
      resourceRefs.delete(d);
      d.dispose();
    }
    entries.delete(id);
  }

  async function fillGlb(entry: StageEntry, assetDef: VisualAsset, alive: () => boolean): Promise<void> {
    if (assetDef.url === undefined) return;
    try {
      const [model, ...clips] = await Promise.all([
        loadOnce(assetDef.url),
        ...Object.entries(assetDef.clips ?? {}).map(async ([key, url]) => ({ key, loaded: await loadOnce(url) })),
      ]);
      if (!alive()) return;
      const obj = cloneSkinned(model.scene);
      if (assetDef.height !== undefined) normalizeHeight(obj, assetDef.height);
      cloneEntryMaterials(obj, entry.own);
      entry.root.add(obj);
      rescanMaterials(entry);
      if (clips.length === 0) return;
      entry.mixer = new AnimationMixer(obj);
      for (const { key, loaded } of clips) {
        const first = loaded.animations[0];
        if (first !== undefined) entry.actions.set(key, entry.mixer.clipAction(first));
      }
    } catch (error: unknown) {
      options.onLoadError?.(assetDef.url, error);
    }
  }

  function spawnEntry(id: EntityId, assetIndex: number): StageEntry {
    const assetDef = options.assets[assetIndex - 1];
    const root = new Group();
    const entry: StageEntry = {
      entity: id,
      asset: assetIndex,
      root,
      own: new Set(),
      prev: { x: 0, y: 0, z: 0, yaw: 0 },
      subMeshes: [],
      springs: new Map(),
      actions: new Map(),
      mixer: undefined,
      clip: "",
      clipLoop: true,
      parent: 0,
      baseY: 0,
      materials: [],
    };
    entries.set(id, entry);
    options.scene.add(root);
    if (assetDef === undefined) return entry;
    const built = assetDef.url === undefined ? options.builders?.[assetDef.id]?.() : undefined;
    if (built !== undefined) {
      if (assetDef.shared !== true) collectOwnedResources(built, entry.own, resourceRefs, sharedResources);
      root.add(built);
    }
    if (assetDef.light !== undefined) {
      const light = new PointLight(assetDef.light.color, assetDef.light.intensity, assetDef.light.range);
      light.position.y = assetDef.light.y;
      root.add(light);
    }
    entry.materials = collectEmissiveMaterials(root);
    void fillGlb(entry, assetDef, () => entries.get(id) === entry);
    return entry;
  }

  function attachEntryToSocket(entry: StageEntry, parentId: number, socketRow: number): boolean {
    if (!isEntityId(parentId)) return false;
    const parentEntry = entries.get(entityId(parentId));
    if (parentEntry === undefined) return false;
    const socketName = options.assets[parentEntry.asset - 1]?.sockets?.[socketRow];
    const anchor = socketName === undefined ? undefined : parentEntry.root.getObjectByName(socketName);
    if (anchor === undefined) return false;
    if (entry.root.parent !== anchor) {
      anchor.add(entry.root);
      entry.baseY = 0;
      const oy = entry.springs.get("offsetY")?.value ?? 0;
      entry.root.position.set(0, oy, 0);
      entry.root.rotation.set(0, 0, 0);
    }
    entry.parent = parentId;
    return true;
  }

  interface ProjectContext {
    readonly world: World;
    readonly asset: ReturnType<World["read"]>;
    readonly x: ReturnType<World["read"]>;
    readonly y: ReturnType<World["read"]>;
    readonly z: ReturnType<World["read"]>;
    readonly yaw: ReturnType<World["read"]>;
    readonly attached: { readonly parent: ReturnType<World["read"]>; readonly socket: ReturnType<World["read"]> } | undefined;
    readonly alpha: number;
    readonly dtOf: ((entity: EntityId) => number) | undefined;
  }

  function projectOne(ctx: ProjectContext, id: EntityId, slot: ReturnType<World["slotOf"]> & number): void {
    const assetIdx = ctx.asset.get(slot);
    if (assetIdx === 0) return;
    const existing = entries.get(id);
    const entry = existing ?? spawnEntry(id, assetIdx);
    if (existing === undefined) {
      entry.prev.x = ctx.x.get(slot);
      entry.prev.y = ctx.y.get(slot);
      entry.prev.z = ctx.z.get(slot);
      entry.prev.yaw = ctx.yaw.get(slot);
    }
    const didAttach =
      ctx.attached !== undefined &&
      ctx.world.has(id, Attached) &&
      attachEntryToSocket(entry, ctx.attached.parent.get(slot), ctx.attached.socket.get(slot));
    if (!didAttach) {
      if (entry.parent !== 0) {
        options.scene.add(entry.root);
        entry.parent = 0;
      }
      const p = entry.prev;
      const iy = p.y + (ctx.y.get(slot) - p.y) * ctx.alpha;
      entry.baseY = iy;
      const oy = entry.springs.get("offsetY")?.value ?? 0;
      entry.root.position.set(p.x + (ctx.x.get(slot) - p.x) * ctx.alpha, iy + oy, p.z + (ctx.z.get(slot) - p.z) * ctx.alpha);
      entry.root.rotation.y = lerpYaw(p.yaw, ctx.yaw.get(slot), ctx.alpha);
    }
    if (options.clipOf !== undefined && entry.mixer !== undefined) playClip(entry, options.clipOf(ctx.world, id));
    if (ctx.dtOf !== undefined && entry.mixer !== undefined) entry.mixer.update(ctx.dtOf(id));
  }

  return {
    bind(nextWorld: World): void {
      for (const [id, entry] of Array.from(entries)) dropEntry(id, entry);
      ref.world = nextWorld;
    },
    root: (id) => entries.get(id)?.root,
    get size(): number { return entries.size; },
    capture(): void {
      const w = ref.world;
      if (w === undefined) return;
      const x = w.read(Transform.fields.x);
      const y = w.read(Transform.fields.y);
      const z = w.read(Transform.fields.z);
      const yaw = w.read(Transform.fields.yaw);
      const q = w.query(VISUAL_QUERY);
      for (let i = 0; i < q.count; i += 1) {
        const entry = entries.get(q.entityAt(i));
        if (entry === undefined) continue;
        const s = q.slotAt(i);
        entry.prev.x = x.get(s);
        entry.prev.y = y.get(s);
        entry.prev.z = z.get(s);
        entry.prev.yaw = yaw.get(s);
      }
    },
    project(alpha: number, dtOf?: (entity: EntityId) => number): void {
      const w = ref.world;
      if (w === undefined) return;
      const ctx: ProjectContext = {
        world: w,
        asset: w.read(Visual.fields.asset),
        x: w.read(Transform.fields.x),
        y: w.read(Transform.fields.y),
        z: w.read(Transform.fields.z),
        yaw: w.read(Transform.fields.yaw),
        attached: tryReadAttached(w),
        alpha,
        dtOf,
      };
      for (const [id, entry] of Array.from(entries)) {
        const s = w.slotOf(id);
        if (s === undefined || !w.has(id, Visual) || !w.has(id, Transform) || ctx.asset.get(s) !== entry.asset) dropEntry(id, entry);
      }
      const q = w.query(VISUAL_QUERY);
      for (let i = 0; i < q.count; i += 1) projectOne(ctx, q.entityAt(i), q.slotAt(i));
    },
    registerSubMesh(entity, subMesh, zoneBit): void {
      const entry = entries.get(entity);
      if (entry === undefined) throw new RangeError(`Unknown stage entity: ${String(entity)}`);
      if (!Number.isInteger(zoneBit) || zoneBit < 0 || zoneBit > 31) {
        throw new RangeError(`Invalid visibility zoneBit: ${String(zoneBit)}`);
      }
      entry.subMeshes.push({ obj: subMesh, bit: zoneBit });
      rescanMaterials(entry);
    },
    setVisibilityMask(entity, maskU32): void {
      const entry = entries.get(entity);
      if (entry === undefined) return;
      for (const sub of entry.subMeshes) sub.obj.visible = ((maskU32 >>> sub.bit) & 1) === 1;
    },
    refreshMaterials(entity): void {
      const entry = entries.get(entity);
      if (entry !== undefined) rescanMaterials(entry);
    },
    setParamSpring(entity, param, peak, decay = 16): void {
      if (!Number.isFinite(peak) || !Number.isFinite(decay) || decay < 0) {
        throw new RangeError(`Invalid spring parameters on "${param}"`);
      }
      const entry = entries.get(entity);
      if (entry === undefined) return;
      const rest = restForParam(param);
      entry.springs.set(param, { value: peak, rest, decay });
      applyParamValue(sharedMats, entry, param, peak);
    },
    stepPresentation(fxClock: FxClock): void {
      for (const entry of entries.values()) {
        if (entry.springs.size === 0) continue;
        stepEntrySprings(sharedMats, entry, fxClock.entityDt(entry.entity));
      }
    },
    dispose(): void {
      for (const [id, entry] of Array.from(entries)) dropEntry(id, entry);
      entries.clear();
    },
  };
}

export type CueVisualAction =
  | { readonly kind: "paramSpring"; readonly on: "source" | "target"; readonly param: VisualParam; readonly peak: number; readonly decay?: number }
  | { readonly kind: "timeScale"; readonly on: "global" | "source" | "target"; readonly scale: number; readonly durationSec: number }
  | { readonly kind: "cameraWave"; readonly amplitude: number; readonly frequencyHz: number; readonly decay: number; readonly onlyFocus?: boolean }
  | { readonly kind: "cameraSpring"; readonly spec: SpringSpec; readonly onlyFocus?: boolean }
  | { readonly kind: "vfx"; readonly ops: ReadonlyArray<VfxOp>; readonly tint?: number }
  | { readonly kind: "call"; readonly run: (cues: CueQueue, index: number) => void };

export interface CuePresenterTargets {
  readonly stage?: Stage;
  readonly fxClock?: FxClock;
  readonly camera?: CameraStack;
  readonly vfx?: VfxSystem;
  readonly focusEntity?: () => EntityId | 0;
}

export interface CuePresenter {
  present(cues: CueQueue): number;
}

function matchesFocus(source: EntityId, target: EntityId | 0, onlyFocus: boolean | undefined, focusEntity: (() => EntityId | 0) | undefined): boolean {
  if (onlyFocus !== true || focusEntity === undefined) return true;
  const focused = focusEntity();
  return focused !== 0 && (source === focused || target === focused);
}

function runCameraCueAction(
  action: Extract<CueVisualAction, { readonly kind: "cameraWave" | "cameraSpring" }>,
  source: EntityId,
  target: EntityId | 0,
  targets: CuePresenterTargets,
): boolean {
  if (targets.camera === undefined || !matchesFocus(source, target, action.onlyFocus, targets.focusEntity)) return false;
  if (action.kind === "cameraWave") targets.camera.addWave(action);
  else targets.camera.addSpringOffset(action.spec);
  return true;
}

function runVfxCueAction(
  action: Extract<CueVisualAction, { readonly kind: "vfx" }>,
  cues: CueQueue,
  index: number,
  targets: CuePresenterTargets,
): boolean {
  if (targets.vfx === undefined) return false;
  const srcRoot = targets.stage?.root(cues.sourceAt(index));
  targets.vfx.play(action.ops, {
    x: cues.pointXAt(index),
    y: cues.pointYAt(index),
    z: cues.pointZAt(index),
    ...(srcRoot === undefined ? {} : { yaw: srcRoot.rotation.y }),
    ...(action.tint === undefined ? {} : { tint: action.tint }),
  });
  return true;
}

function runCueVisualAction(
  action: CueVisualAction,
  cues: CueQueue,
  index: number,
  targets: CuePresenterTargets,
): boolean {
  if (action.kind === "call") {
    action.run(cues, index);
    return true;
  }
  if (action.kind === "vfx") return runVfxCueAction(action, cues, index, targets);
  const source = cues.sourceAt(index);
  const target = cues.targetAt(index);
  if (action.kind === "cameraWave" || action.kind === "cameraSpring") return runCameraCueAction(action, source, target, targets);
  if (action.kind === "timeScale" && action.on === "global") {
    targets.fxClock?.setGlobalScale(action.scale, action.durationSec);
    return targets.fxClock !== undefined;
  }
  const entity = action.on === "source" ? source : target;
  if (entity === 0) return false;
  if (action.kind === "paramSpring") {
    if (targets.stage === undefined) return false;
    targets.stage.setParamSpring(entity, action.param, action.peak, action.decay);
    return true;
  }
  targets.fxClock?.setEntityScale(entity, action.scale, action.durationSec);
  return targets.fxClock !== undefined;
}

export function makeCuePresenter(
  table: Readonly<Record<string, ReadonlyArray<CueVisualAction>>>,
  targets: CuePresenterTargets,
): CuePresenter {
  const actionsByCue = new Map(Object.entries(table));
  return {
    present(cues: CueQueue): number {
      const applied = { count: 0 };
      for (let i = 0; i < cues.count; i += 1) {
        const actions = actionsByCue.get(cues.cueIdAt(i));
        if (actions === undefined) continue;
        for (const action of actions) {
          if (runCueVisualAction(action, cues, i, targets)) applied.count += 1;
        }
      }
      return applied.count;
    },
  };
}

export interface OverlayStyle {
  readonly color: number;
  readonly opacity: number;
  readonly elevationY?: number;
}

export interface VolumeOverlaySpec {
  readonly id: string;
  readonly shape: VolumeShape;
  readonly pose: VisualPose;
  readonly style: OverlayStyle;
}

export type OverlayScale = number | { readonly x: number; readonly y: number; readonly z: number };

export interface VolumeOverlay {
  show(spec: VolumeOverlaySpec): void;
  setPose(id: string, pose: VisualPose, scale?: OverlayScale): void;
  setOpacity(id: string, opacity: number): void;
  setVisible(id: string, visible: boolean): void;
  hide(id: string): void;
  clear(): void;
  dispose(): void;
  readonly activeCount: number;
}

function shapeCacheKey(shape: VolumeShape): string {
  switch (shape.shape) {
    case "sphere": return `sphere:${String(shape.radius)}`;
    case "cylinder": return `cyl:${String(shape.radius)}:${String(shape.halfHeight)}`;
    case "annulus": return `ann:${String(shape.innerRadius)}:${String(shape.outerRadius)}:${String(shape.halfHeight)}`;
    case "obb": return `obb:${String(shape.halfX)}:${String(shape.halfY)}:${String(shape.halfZ)}`;
    case "corridor": return `cor:${String(shape.length)}:${String(shape.halfWidth)}:${String(shape.halfHeight)}`;
    case "cone": return `cone:${String(shape.radius)}:${String(shape.halfAngleRad)}:${String(shape.halfHeight)}`;
    case "capsule": return `cap:${String(shape.radius)}:${String(shape.halfHeight)}:${String(shape.pitch)}`;
  }
}

const clampDim = (v: number): number => Math.min(1e15, Math.max(1e-4, v));

function geometryForShape(shape: VolumeShape): BufferGeometry {
  switch (shape.shape) {
    case "sphere": return new SphereGeometry(clampDim(shape.radius), 24, 16);
    case "cylinder": return new CylinderGeometry(clampDim(shape.radius), clampDim(shape.radius), clampDim(shape.halfHeight) * 2, 24);
    case "annulus": {
      const inner = clampDim(shape.innerRadius);
      const outer = Math.max(inner + 1e-4, clampDim(shape.outerRadius));
      const g = new RingGeometry(inner, outer, 32);
      g.rotateX(-Math.PI / 2);
      return g;
    }
    case "obb": return new BoxGeometry(clampDim(shape.halfX) * 2, clampDim(shape.halfY) * 2, clampDim(shape.halfZ) * 2);
    case "corridor": {
      const len = clampDim(shape.length);
      const g = new BoxGeometry(clampDim(shape.halfWidth) * 2, clampDim(shape.halfHeight) * 2, len);
      g.translate(0, 0, len / 2);
      return g;
    }
    case "cone": {
      const half = Math.max(1e-4, Math.min(Math.PI, shape.halfAngleRad));
      const g = new CircleGeometry(clampDim(shape.radius), 24, -Math.PI / 2 - half, half * 2);
      g.rotateX(-Math.PI / 2);
      return g;
    }
    case "capsule": {
      const g = new CapsuleGeometry(clampDim(shape.radius), clampDim(shape.halfHeight) * 2, 8, 16);
      g.rotateX(shape.pitch);
      return g;
    }
  }
}

function validateOverlayScale(scale: OverlayScale | undefined): void {
  if (scale === undefined) return;
  if (typeof scale === "number") {
    if (!Number.isFinite(scale) || scale <= 0) throw new RangeError(`Invalid overlay scale: ${String(scale)}`);
    return;
  }
  if (!Number.isFinite(scale.x) || !Number.isFinite(scale.y) || !Number.isFinite(scale.z) || scale.x <= 0 || scale.y <= 0 || scale.z <= 0) {
    throw new RangeError("Invalid overlay scale vector");
  }
}

function assertFinitePose(pose: VisualPose): void {
  if (!Number.isFinite(pose.x) || !Number.isFinite(pose.y) || !Number.isFinite(pose.z) || !Number.isFinite(pose.yaw)) {
    throw new RangeError("Overlay pose coordinates must be finite");
  }
}

function assertValidOpacity(opacity: number): void {
  if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
    throw new RangeError(`Invalid overlay opacity: ${String(opacity)}`);
  }
}

const MAX_OVERLAY_GEOM_CACHE = 64;

function evictUnusedGeoms(geomCache: Map<string, { readonly geom: BufferGeometry; refs: number }>): void {
  for (const [k, entry] of geomCache) {
    if (entry.refs !== 0) continue;
    entry.geom.dispose();
    geomCache.delete(k);
    if (geomCache.size < MAX_OVERLAY_GEOM_CACHE) return;
  }
}

export function makeVolumeOverlay(scene: Scene): VolumeOverlay {
  const overlays = new Map<string, { readonly mesh: Mesh; readonly material: MeshBasicMaterial; readonly key: string; readonly elevationY: number }>();
  const geomCache = new Map<string, { readonly geom: BufferGeometry; refs: number }>();

  function acquireGeometry(shape: VolumeShape): { readonly key: string; readonly geom: BufferGeometry } {
    const key = shapeCacheKey(shape);
    const existing = geomCache.get(key);
    if (existing !== undefined) {
      existing.refs += 1;
      return { key, geom: existing.geom };
    }
    if (geomCache.size >= MAX_OVERLAY_GEOM_CACHE) evictUnusedGeoms(geomCache);
    const created = geometryForShape(shape);
    geomCache.set(key, { geom: created, refs: 1 });
    return { key, geom: created };
  }

  return {
    show(spec): void {
      if (!isValidVolumeShape(spec.shape)) throw new RangeError(`Invalid overlay VolumeShape "${spec.shape.shape}"`);
      assertFinitePose(spec.pose);
      assertValidOpacity(spec.style.opacity);
      if (!Number.isInteger(spec.style.color) || spec.style.color < 0 || spec.style.color > 0xffffff) {
        throw new RangeError(`Invalid overlay color: ${String(spec.style.color)}`);
      }
      const elevationY = spec.style.elevationY ?? 0.04;
      if (!Number.isFinite(elevationY)) throw new RangeError(`Invalid overlay elevationY: ${String(elevationY)}`);
      this.hide(spec.id);
      const mat = new MeshBasicMaterial({
        color: spec.style.color,
        opacity: spec.style.opacity,
        transparent: true,
        depthWrite: false,
        fog: false,
        side: DoubleSide,
      });
      const { key, geom } = acquireGeometry(spec.shape);
      const mesh = new Mesh(geom, mat);
      mesh.position.set(spec.pose.x, spec.pose.y + elevationY, spec.pose.z);
      mesh.rotation.y = spec.pose.yaw;
      scene.add(mesh);
      overlays.set(spec.id, { mesh, material: mat, key, elevationY });
    },
    setPose(id, pose, scale): void {
      const existing = overlays.get(id);
      if (existing === undefined) return;
      assertFinitePose(pose);
      validateOverlayScale(scale);
      existing.mesh.position.set(pose.x, pose.y + existing.elevationY, pose.z);
      existing.mesh.rotation.y = pose.yaw;
      if (scale !== undefined) {
        if (typeof scale === "number") existing.mesh.scale.set(scale, scale, scale);
        else existing.mesh.scale.set(scale.x, scale.y, scale.z);
      }
    },
    setOpacity(id, opacity): void {
      assertValidOpacity(opacity);
      const existing = overlays.get(id);
      if (existing !== undefined) existing.material.opacity = opacity;
    },
    setVisible(id, visible): void {
      const existing = overlays.get(id);
      if (existing !== undefined) existing.mesh.visible = visible;
    },
    hide(id: string): void {
      const existing = overlays.get(id);
      if (existing === undefined) return;
      scene.remove(existing.mesh);
      existing.material.dispose();
      const cached = geomCache.get(existing.key);
      if (cached !== undefined && cached.refs > 0) cached.refs -= 1;
      overlays.delete(id);
    },
    clear(): void {
      for (const id of Array.from(overlays.keys())) this.hide(id);
    },
    dispose(): void {
      this.clear();
      for (const entry of geomCache.values()) entry.geom.dispose();
      geomCache.clear();
    },
    get activeCount(): number { return overlays.size; },
  };
}
