// kairos/client/scene — First-party ECS 3D projector (`makeStage`): GLB & builder assets, automatic GPU crowd instancing (`VisualAsset.instances`),
// split-body clips, fixed PointLight pool, recoil & Fresnel-rim flash, `stage.cues` for `makePresenter`, and `makeVolumeOverlay` / `instanceStatic`.

import { Predicate } from "effect";
import {
  Box3, Color, Group, Vector3,
  type AnimationAction, type AnimationClip, type Material,
  type Mesh, type Node, type Object3D, type Scene, type SkinnedMesh,
} from "three/webgpu";
import { abs, dot, float, normalView, positionViewDirection, pow, uniform } from "three/tsl";
import { clone as cloneSkinned } from "three/addons/utils/SkeletonUtils.js";
import { entityId, isEntityId, type EntityId } from "../protocol/ids.ts";
import type { Vec3 } from "../protocol/volume.ts";
import { Attached, Transform, Visual } from "../protocol/columns.ts";
import type { World } from "../sim/world.ts";
import {
  attachGlbClips, instanceStatic, listNodeNames, makeFlashState, makeRecoilState, makeStageLightPool,
  playClipSpec, stepRecoilPivot, type AnimEntryState,
  type EntityLightCandidate, type FlashSpec, type FlashState, type RecoilSpec, type RecoilState, type StageClipSpec,
} from "./_scene_anim.ts";
import {
  assertValidStageAttachments,
  makeStageInstancedCrowd,
  prepareStageActors,
  resolveAssetRef,
  type InstancedAssetConfig,
  type ResolvedStageItem,
  type StageActor,
} from "./_scene_instances.ts";
import {
  makeVolumeOverlay,
  type OverlayScale,
  type OverlayStyle,
  type VolumeOverlay,
  type VolumeOverlaySpec,
} from "./_volume_overlay.ts";
import type { CueContext } from "./cues.ts";
import type { FxClock } from "./fx-clock.ts";

export {
  instanceStatic,
  makeVolumeOverlay,
  type FlashSpec,
  type OverlayScale,
  type OverlayStyle,
  type RecoilSpec,
  type StageActor,
  type StageClipSpec,
  type VolumeOverlay,
  type VolumeOverlaySpec,
};
export type VisualParam = "scaleX" | "scaleY" | "scaleZ" | "emissive" | "offsetY";
export interface LoadedModel { readonly scene: Object3D; readonly animations: ReadonlyArray<AnimationClip> }

export type ClipSourceSpec = string | { readonly url: string; readonly clip: string };

export interface VisualAsset {
  readonly id: string;
  readonly url?: string;
  readonly height?: number;
  readonly clips?: Readonly<Record<string, ClipSourceSpec>>;
  readonly upperBone?: string;
  readonly sockets?: ReadonlyArray<string>;
  /** Enables automatic GPU crowd instancing (`makeInstances`) for this asset up to `instances` concurrent entities (incompatible with `sockets` / `upperBone`). */
  readonly instances?: number;
  readonly shadows?: boolean;
  readonly light?: { readonly color: number; readonly intensity: number; readonly range: number; readonly y: number };
}

export interface StageFlashCueSpec extends FlashSpec {
  readonly on: "source" | "target";
}

export interface StageRecoilCueSpec extends RecoilSpec {
  readonly on: "source" | "target";
}

export interface StageParamSpringCueSpec {
  readonly on: "source" | "target";
  readonly param: VisualParam;
  readonly peak: number;
  readonly decay?: number;
}

export interface StageCues {
  readonly flash: (spec: StageFlashCueSpec, ctx: CueContext) => void;
  readonly recoil: (spec: StageRecoilCueSpec, ctx: CueContext) => void;
  readonly paramSpring: (spec: StageParamSpringCueSpec, ctx: CueContext) => void;
}

export interface StageOptions {
  readonly scene: Scene;
  readonly assets: ReadonlyArray<VisualAsset>;
  readonly builders?: Readonly<Record<string, () => Object3D>>;
  readonly load?: (url: string) => Promise<LoadedModel>;
  readonly onLoadError?: (url: string, error: unknown) => void;
  readonly clipOf?: (world: World, entity: EntityId) => StageClipSpec | undefined;
  /** Optional floating origin subtracted in f64 before assigning Three.js f32 root positions. */
  readonly origin?: Vec3;
  readonly focusPoint?: () => { readonly x: number; readonly z: number };
  /** Fixed PointLight pool size for VisualAsset.light (default 2). */
  readonly maxLights?: number;
}

export interface Stage {
  readonly origin?: Vec3;
  readonly cues: StageCues;
  bind(world: World): void;
  root(entity: EntityId): Object3D | undefined;
  /** Returns the built or loaded model Object3D inside the entity's pivot (undefined for instanced assets or while loading). */
  model(entity: EntityId): Object3D | undefined;
  readonly size: number;
  capture(): void;
  project(alpha: number, dtOf?: (entity: EntityId) => number): void;
  /** Projects an explicit list of actors without requiring a `World` (thin-client mode; unbinds any previously bound World). */
  projectActors(actors: ReadonlyArray<StageActor>, alpha?: number, dtOf?: number | ((entity: EntityId) => number)): void;
  registerSubMesh(entity: EntityId, subMesh: Object3D, zoneBit: number): void;
  setVisibilityMask(entity: EntityId, maskU32: number): void;
  setParamSpring(entity: EntityId, param: VisualParam, peak: number, decay?: number): void;
  triggerRecoil(entity: EntityId, spec: RecoilSpec): void;
  triggerFlash(entity: EntityId, spec: FlashSpec): void;
  stepPresentation(fxClock: FxClock): void;
  dispose(): void;
}

interface ParamSpring { value: number; rest: number; decay: number }
interface ThreeColorLike { readonly isColor: true; readonly r: number; readonly g: number; readonly b: number; setRGB(r: number, g: number, b: number): unknown }
interface EmissiveMaterial { readonly emissive: ThreeColorLike; emissiveIntensity: number; emissiveNode?: Node<"vec3"> | null }
interface RimTrack { readonly uColor: { value: Color }; readonly uStrength: { value: number } }
interface EmissiveSample { readonly r: number; readonly g: number; readonly b: number; readonly intensity: number; readonly tint: boolean; readonly rim: boolean }
interface SharedMaterialTrack {
  readonly baseR: number; readonly baseG: number; readonly baseB: number;
  readonly baseIsBlack: boolean; readonly baseIntensity: number;
  readonly deltas: Map<number, EmissiveSample>;
  rim: RimTrack | undefined;
}

interface StageEntry extends AnimEntryState {
  readonly entity: EntityId;
  readonly asset: number;
  readonly root: Group;
  readonly pivot: Group;
  readonly own: Set<{ dispose(): void }>;
  readonly prev: { x: number; y: number; z: number; yaw: number };
  readonly curr: { x: number; y: number; z: number; yaw: number };
  readonly subMeshes: Array<{ readonly obj: Object3D; readonly bit: number }>;
  readonly springs: Map<VisualParam, ParamSpring>;
  socketNodes: ReadonlyArray<Object3D>;
  recoil: RecoilState | undefined;
  flash: FlashState | undefined;
  loadError: unknown;
  parent: number;
  baseY: number;
  materials: EmissiveMaterial[];
}

const isThreeColor = (v: unknown): v is ThreeColorLike => Predicate.isObject(v) && v.isColor === true && typeof v.setRGB === "function";
const isThreeMesh = (v: unknown): v is Mesh => Predicate.isObject(v) && v.isMesh === true && Predicate.isObject(v.geometry) && v.material !== undefined;
const isThreeSkinnedMesh = (v: unknown): v is SkinnedMesh => isThreeMesh(v) && Predicate.isObject(v) && v.isSkinnedMesh === true;
const isEmissiveMat = (v: unknown): v is EmissiveMaterial => Predicate.isObject(v) && isThreeColor(v.emissive) && typeof v.emissiveIntensity === "number";
const isMarkedShared = (res: unknown): boolean => Predicate.isObject(res) && Predicate.isObject(res.userData) && res.userData.shared === true;

function collectEmissiveMaterials(root: Object3D): EmissiveMaterial[] {
  const out: EmissiveMaterial[] = [];
  const seen = new Set<EmissiveMaterial>();
  root.traverse((obj) => {
    if (!isThreeMesh(obj)) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (isEmissiveMat(m) && !seen.has(m)) { seen.add(m); out.push(m); }
    }
  });
  return out;
}

function enableShadows(root: Object3D, enabled: boolean): void {
  root.traverse((node) => {
    if (!isThreeMesh(node)) return;
    node.castShadow = enabled;
    node.receiveShadow = enabled;
  });
}

function cloneMaterialInstance(mat: Material, own: Set<{ dispose(): void }>): Material {
  const cloned = mat.clone();
  own.add(cloned);
  return cloned;
}

function cloneEntryMaterials(obj: Object3D, own: Set<{ dispose(): void }>): void {
  obj.traverse((node) => {
    if (!isThreeMesh(node)) return;
    if (isThreeSkinnedMesh(node) && Predicate.isObject(node.skeleton)) own.add(node.skeleton);
    const mat = node.material;
    node.material = Array.isArray(mat) ? mat.map((item) => cloneMaterialInstance(item, own)) : cloneMaterialInstance(mat, own);
  });
}

function registerOwnedResource(
  res: { dispose(): void },
  own: Set<{ dispose(): void }>,
  refs: WeakMap<{ dispose(): void }, number>,
  sharedSet: WeakSet<object>,
): void {
  if (own.has(res) || isMarkedShared(res) || sharedSet.has(res)) return;
  if ((refs.get(res) ?? 0) > 0) { sharedSet.add(res); refs.delete(res); return; }
  refs.set(res, 1);
  own.add(res);
}

const isDisposableObj = (v: unknown): v is { dispose(): void } => Predicate.isObject(v) && typeof v.dispose === "function";

function registerMaterialResources(
  mat: Material,
  own: Set<{ dispose(): void }>,
  refs: WeakMap<{ dispose(): void }, number>,
  sharedSet: WeakSet<object>,
): void {
  registerOwnedResource(mat, own, refs, sharedSet);
  for (const texKey of ["map", "roughnessMap", "normalMap", "emissiveMap", "metalnessMap", "aoMap"]) {
    if (!Predicate.isObject(mat) || !(texKey in mat)) continue;
    const tex: unknown = Reflect.get(mat, texKey);
    if (isDisposableObj(tex)) registerOwnedResource(tex, own, refs, sharedSet);
  }
}

function collectOwnedResources(
  obj: Object3D,
  own: Set<{ dispose(): void }>,
  refs: WeakMap<{ dispose(): void }, number>,
  sharedSet: WeakSet<object>,
): void {
  obj.traverse((node) => {
    if (!isThreeMesh(node)) return;
    if (isThreeSkinnedMesh(node) && Predicate.isObject(node.skeleton)) own.add(node.skeleton);
    registerOwnedResource(node.geometry, own, refs, sharedSet);
    const mat = node.material;
    if (Array.isArray(mat)) for (const item of mat) registerMaterialResources(item, own, refs, sharedSet);
    else registerMaterialResources(mat, own, refs, sharedSet);
  });
}

function ensureRimNode(mat: EmissiveMaterial, track: SharedMaterialTrack): RimTrack | undefined {
  if (!("emissiveNode" in mat)) return undefined;
  if (track.rim !== undefined) return track.rim;
  const uColor = uniform(new Color(1, 1, 1));
  const uStrength = uniform(0);
  const fresnel = pow(float(1).sub(abs(dot(normalView, positionViewDirection))).clamp(0, 1), 3);
  const rimTerm = uColor.mul(uStrength).mul(fresnel);
  const prev = mat.emissiveNode ?? null;
  mat.emissiveNode = prev === null ? rimTerm : rimTerm.add(prev);
  track.rim = { uColor, uStrength };
  return track.rim;
}

function applyEmissiveBest(mat: EmissiveMaterial, track: SharedMaterialTrack, best: EmissiveSample): void {
  const rimTrack = best.rim ? ensureRimNode(mat, track) : track.rim;
  if (best.rim && rimTrack !== undefined) {
    rimTrack.uColor.value.setRGB(best.r, best.g, best.b);
    rimTrack.uStrength.value = best.intensity;
    mat.emissive.setRGB(track.baseR, track.baseG, track.baseB);
    mat.emissiveIntensity = track.baseIntensity;
    return;
  }
  if (rimTrack !== undefined) rimTrack.uStrength.value = 0;
  if (best.tint && !track.baseIsBlack) {
    const sr = track.baseR * track.baseIntensity + best.r * best.intensity;
    const sg = track.baseG * track.baseIntensity + best.g * best.intensity;
    const sb = track.baseB * track.baseIntensity + best.b * best.intensity;
    const peak = Math.max(sr, sg, sb, 1e-6);
    mat.emissive.setRGB(sr / peak, sg / peak, sb / peak);
    mat.emissiveIntensity = peak;
  } else {
    if (best.tint || track.baseIsBlack) mat.emissive.setRGB(best.r, best.g, best.b);
    else mat.emissive.setRGB(track.baseR, track.baseG, track.baseB);
    mat.emissiveIntensity = track.baseIsBlack ? best.intensity : track.baseIntensity + best.intensity;
  }
}

function setMaterialEmissive(
  sharedMats: WeakMap<EmissiveMaterial, SharedMaterialTrack>,
  mat: EmissiveMaterial,
  entity: EntityId,
  sample: EmissiveSample,
): void {
  const existing = sharedMats.get(mat);
  if (existing === undefined && sample.intensity <= 0) return;
  const track: SharedMaterialTrack = existing ?? {
    baseR: mat.emissive.r, baseG: mat.emissive.g, baseB: mat.emissive.b,
    baseIsBlack: mat.emissive.r <= 0 && mat.emissive.g <= 0 && mat.emissive.b <= 0,
    baseIntensity: mat.emissiveIntensity,
    deltas: new Map(),
    rim: undefined,
  };
  sharedMats.set(mat, track);
  if (sample.intensity <= 0) track.deltas.delete(entity);
  else track.deltas.set(entity, sample);

  if (track.deltas.size === 0) {
    mat.emissive.setRGB(track.baseR, track.baseG, track.baseB);
    mat.emissiveIntensity = track.baseIntensity;
    if (track.rim !== undefined) track.rim.uStrength.value = 0;
    else sharedMats.delete(mat);
    return;
  }
  const best = { r: 1, g: 1, b: 1, intensity: 0, tint: false, rim: false };
  for (const d of track.deltas.values()) {
    if (d.intensity > best.intensity) {
      best.r = d.r; best.g = d.g; best.b = d.b; best.intensity = d.intensity; best.tint = d.tint; best.rim = d.rim;
    }
  }
  applyEmissiveBest(mat, track, best);
}

const ZERO_EMISSIVE: EmissiveSample = { r: 1, g: 1, b: 1, intensity: 0, tint: false, rim: false };

function syncEntryEmissive(sharedMats: WeakMap<EmissiveMaterial, SharedMaterialTrack>, entry: StageEntry): void {
  const springVal = entry.springs.get("emissive")?.value ?? 0;
  const flash = entry.flash;
  const useFlash = flash !== undefined && flash.intensity >= springVal;
  const sample: EmissiveSample = useFlash
    ? { r: flash.r, g: flash.g, b: flash.b, intensity: flash.intensity, tint: true, rim: flash.mode === "rim" }
    : { r: 1, g: 1, b: 1, intensity: springVal, tint: false, rim: false };
  for (const mat of entry.materials) setMaterialEmissive(sharedMats, mat, entry.entity, sample);
}

function applyParamValue(sharedMats: WeakMap<EmissiveMaterial, SharedMaterialTrack>, entry: StageEntry, param: VisualParam, value: number): void {
  switch (param) {
    case "scaleX": entry.root.scale.x = value; return;
    case "scaleY": entry.root.scale.y = value; return;
    case "scaleZ": entry.root.scale.z = value; return;
    case "offsetY": entry.root.position.y = entry.baseY + value; return;
    case "emissive": syncEntryEmissive(sharedMats, entry);
  }
}

const restForParam = (param: VisualParam): number => (param === "scaleX" || param === "scaleY" || param === "scaleZ" ? 1 : 0);

function stepEntryPresentation(sharedMats: WeakMap<EmissiveMaterial, SharedMaterialTrack>, entry: StageEntry, dt: number): void {
  for (const [param, sp] of entry.springs) {
    sp.value = sp.rest + (sp.value - sp.rest) * Math.exp(-sp.decay * dt);
    if (Math.abs(sp.value - sp.rest) < 1e-3) {
      entry.springs.delete(param);
      applyParamValue(sharedMats, entry, param, sp.rest);
    } else {
      applyParamValue(sharedMats, entry, param, sp.value);
    }
  }
  entry.recoil = stepRecoilPivot(entry.pivot, entry.recoil, dt);
  if (entry.flash !== undefined) {
    entry.flash.intensity *= Math.exp(-entry.flash.decay * dt);
    if (entry.flash.intensity < 1e-3) entry.flash = undefined;
    syncEntryEmissive(sharedMats, entry);
  }
}

function normalizeHeight(model: Object3D, height: number): void {
  model.updateMatrixWorld(true);
  const box = new Box3().setFromObject(model);
  const size = box.getSize(new Vector3());
  const center = box.getCenter(new Vector3());
  const s = height / Math.max(0.01, size.y);
  model.scale.multiplyScalar(s);
  model.position.set(-center.x * s, -box.min.y * s, -center.z * s);
}

const lerpYaw = (a: number, b: number, t: number): number => a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * t;

function readAttachedIfRegistered(world: World): { readonly parent: ReturnType<World["read"]>; readonly socket: ReturnType<World["read"]> } | undefined {
  if (!world.isRegistered(Attached)) return undefined;
  return { parent: world.read(Attached.fields.parent), socket: world.read(Attached.fields.socket) };
}

function resolveActorDt(dtOf: number | ((entity: EntityId) => number) | undefined, id: EntityId): number {
  if (dtOf === undefined) return 0;
  return typeof dtOf === "number" ? dtOf : dtOf(id);
}

function validateInstancedAsset(asset: VisualAsset, index: number, out: InstancedAssetConfig[]): void {
  if (asset.instances === undefined) return;
  if (!Number.isInteger(asset.instances) || asset.instances <= 0) {
    throw new RangeError(`Stage asset "${asset.id}" invalid instances capacity: ${String(asset.instances)}`);
  }
  if ((asset.sockets?.length ?? 0) > 0 || asset.upperBone !== undefined) {
    throw new RangeError(`Stage asset "${asset.id}" cannot combine instances with sockets or upperBone`);
  }
  out.push({ assetIndex: index + 1, assetId: asset.id, capacity: asset.instances, shadows: asset.shadows !== false });
}

function validateStageOptions(
  options: StageOptions,
): { readonly instConfigs: ReadonlyArray<InstancedAssetConfig>; readonly assetIndexById: ReadonlyMap<string, number> } {
  const builderKeys = Object.keys(options.builders ?? {});
  const instConfigs: InstancedAssetConfig[] = [];
  const assetIndexById = new Map<string, number>();
  for (let i = 0; i < options.assets.length; i += 1) {
    const asset = options.assets[i];
    if (asset === undefined) continue;
    if (assetIndexById.has(asset.id)) throw new RangeError(`Duplicate VisualAsset id "${asset.id}"`);
    assetIndexById.set(asset.id, i + 1);
    if (asset.url !== undefined) {
      if (options.load === undefined) {
        throw new RangeError(`Stage asset "${asset.id}" specifies url "${asset.url}" but options.load was not provided`);
      }
    } else if (options.builders?.[asset.id] === undefined) {
      throw new RangeError(`Stage asset "${asset.id}" has no url and no matching builder. Available builders: [${builderKeys.join(", ")}]`);
    }
    validateInstancedAsset(asset, i, instConfigs);
  }
  return { instConfigs, assetIndexById };
}

export function makeStage(options: StageOptions): Stage {
  const { instConfigs, assetIndexById } = validateStageOptions(options);
  const crowd = makeStageInstancedCrowd(options.scene, instConfigs);
  const entries = new Map<EntityId, StageEntry>();
  const cache = new Map<string, Promise<LoadedModel>>();
  const sharedMats = new WeakMap<EmissiveMaterial, SharedMaterialTrack>();
  const resourceRefs = new WeakMap<{ dispose(): void }, number>();
  const sharedResources = new WeakSet<object>();
  const lightPool = makeStageLightPool(options.scene, options.maxLights);
  const lightCandidates: EntityLightCandidate[] = [];
  const tmpWorldPos = new Vector3();
  let worldRef: World | undefined;
  let disposed = false;

  const loadOnce = (url: string): Promise<LoadedModel> => {
    const existing = cache.get(url);
    if (existing !== undefined) return existing;
    if (options.load === undefined) return Promise.reject(new RangeError(`Stage requires options.load to fetch "${url}"`));
    const pending = options.load(url).catch((err: unknown) => { cache.delete(url); throw err; });
    cache.set(url, pending);
    return pending;
  };

  async function loadInstancedGlb(cfg: InstancedAssetConfig, assetDef: VisualAsset, url: string): Promise<void> {
    try {
      const clipSpecs = Object.entries(assetDef.clips ?? {}).map(([key, src]) => ({
        key,
        url: typeof src === "string" ? src : src.url,
        clipName: typeof src === "string" ? undefined : src.clip,
      }));
      const [loaded, ...extLoaded] = await Promise.all([
        loadOnce(url),
        ...clipSpecs.map(async (c) => ({ key: c.key, clipName: c.clipName, animations: (await loadOnce(c.url)).animations })),
      ]);
      if (disposed) return;
      const obj = cloneSkinned(loaded.scene);
      if (assetDef.height !== undefined) normalizeHeight(obj, assetDef.height);
      // Put explicit `VisualAsset.clips` overrides FIRST so they win over embedded clips with the same name (matches non-instanced Stage!).
      const resolvedClips: AnimationClip[] = [];
      for (const ext of extLoaded) {
        const picked = ext.clipName === undefined ? ext.animations[0] : ext.animations.find((a) => a.name === ext.clipName);
        if (picked === undefined) {
          throw new RangeError(`Missing clip "${ext.clipName ?? "(index 0)"}" for key "${ext.key}" on instanced asset "${assetDef.id}"`);
        }
        const renamed = picked.clone();
        renamed.name = ext.key;
        resolvedClips.push(renamed);
      }
      for (const emb of loaded.animations) resolvedClips.push(emb);
      crowd.bindAssetModel(cfg.assetIndex, obj, resolvedClips);
    } catch (err: unknown) {
      if (options.onLoadError !== undefined) options.onLoadError(url, err);
      else crowd.setLoadError(cfg.assetIndex, err);
    }
  }

  for (const cfg of instConfigs) {
    const assetDef = options.assets[cfg.assetIndex - 1];
    if (assetDef === undefined) continue;
    if (assetDef.url === undefined) {
      const built = options.builders?.[assetDef.id]?.();
      if (built !== undefined) crowd.bindAssetModel(cfg.assetIndex, built, built.animations);
    } else {
      void loadInstancedGlb(cfg, assetDef, assetDef.url);
    }
  }

  function rescanMaterials(entry: StageEntry): void {
    for (const mat of entry.materials) setMaterialEmissive(sharedMats, mat, entry.entity, ZERO_EMISSIVE);
    entry.materials = collectEmissiveMaterials(entry.root);
    syncEntryEmissive(sharedMats, entry);
  }

  function dropEntry(id: EntityId, entry: StageEntry): void {
    entry.flash = undefined;
    for (const [param, sp] of entry.springs) applyParamValue(sharedMats, entry, param, sp.rest);
    entry.springs.clear();
    syncEntryEmissive(sharedMats, entry);
    entry.mixer?.stopAllAction();
    entry.root.removeFromParent();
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
      const clipSpecs = Object.entries(assetDef.clips ?? {}).map(([key, src]) => ({
        key,
        url: typeof src === "string" ? src : src.url,
        clipName: typeof src === "string" ? undefined : src.clip,
      }));
      const [model, ...extClips] = await Promise.all([
        loadOnce(assetDef.url),
        ...clipSpecs.map(async (c) => ({ key: c.key, clipName: c.clipName, animations: (await loadOnce(c.url)).animations })),
      ]);
      if (!alive()) return;
      const obj = cloneSkinned(model.scene);
      if (assetDef.height !== undefined) normalizeHeight(obj, assetDef.height);
      cloneEntryMaterials(obj, entry.own);
      if (assetDef.shadows !== false) enableShadows(obj, true);
      entry.pivot.add(obj);
      rescanMaterials(entry);
      const resolvedSockets: Object3D[] = [];
      for (const sock of assetDef.sockets ?? []) {
        const node = obj.getObjectByName(sock);
        if (node === undefined) {
          throw new RangeError(`Missing socket "${sock}" on asset "${assetDef.id}". Available nodes: [${listNodeNames(obj).slice(0, 16).join(", ")}]`);
        }
        resolvedSockets.push(node);
      }
      entry.socketNodes = resolvedSockets;
      attachGlbClips({ entry, obj, assetId: assetDef.id, upperBone: assetDef.upperBone, embedded: model.animations, external: extClips });
    } catch (error: unknown) {
      if (options.onLoadError !== undefined) options.onLoadError(assetDef.url, error);
      else entry.loadError = error;
    }
  }

  function spawnEntry(id: EntityId, assetIndex: number): StageEntry {
    const assetDef = options.assets[assetIndex - 1];
    const root = new Group();
    const pivot = new Group();
    root.add(pivot);
    const entry: StageEntry = {
      entity: id, asset: assetIndex, root, pivot, own: new Set(),
      prev: { x: 0, y: 0, z: 0, yaw: 0 }, curr: { x: 0, y: 0, z: 0, yaw: 0 }, subMeshes: [], springs: new Map(), socketNodes: [],
      actions: new Map<string, AnimationAction>(), upperActions: new Map<string, AnimationAction>(), lowerActions: new Map<string, AnimationAction>(),
      mixer: undefined, activeAction: undefined, clipLoop: true, clipPlay: undefined, lowerClip: "",
      recoil: undefined, flash: undefined, loadError: undefined, parent: 0, baseY: 0, materials: [],
    };
    entries.set(id, entry);
    options.scene.add(root);
    if (assetDef === undefined) return entry;
    const built = assetDef.url === undefined ? options.builders?.[assetDef.id]?.() : undefined;
    if (built !== undefined) {
      const resolvedSockets: Object3D[] = [];
      for (const sock of assetDef.sockets ?? []) {
        const node = built.getObjectByName(sock);
        if (node === undefined) {
          dropEntry(id, entry);
          throw new RangeError(`Missing socket "${sock}" on builder asset "${assetDef.id}". Available nodes: [${listNodeNames(built).slice(0, 16).join(", ")}]`);
        }
        resolvedSockets.push(node);
      }
      entry.socketNodes = resolvedSockets;
      if (assetDef.shadows !== false) enableShadows(built, true);
      collectOwnedResources(built, entry.own, resourceRefs, sharedResources);
      pivot.add(built);
      if (built.animations.length > 0 || assetDef.upperBone !== undefined) {
        try {
          attachGlbClips({ entry, obj: built, assetId: assetDef.id, upperBone: assetDef.upperBone, embedded: built.animations, external: [] });
        } catch (err) {
          dropEntry(id, entry);
          throw err;
        }
      }
    }
    entry.materials = collectEmissiveMaterials(root);
    void fillGlb(entry, assetDef, () => entries.get(id) === entry);
    return entry;
  }

  function attachEntryToSocket(entry: StageEntry, parentId: number, socketRow: number): boolean {
    if (!isEntityId(parentId)) return false;
    const parentEntry = entries.get(entityId(parentId));
    if (parentEntry === undefined) return false;
    // Use pre-resolved socket references captured from the original model (never searches inside attached children!).
    const anchor = parentEntry.socketNodes[socketRow];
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

  function pushEntityLight(entry: StageEntry, id: EntityId, assetIdx: number, didAttach: boolean): void {
    const lDef = options.assets[assetIdx - 1]?.light;
    if (lDef === undefined) return;
    if (didAttach) {
      entry.root.updateWorldMatrix(true, false);
      entry.root.getWorldPosition(tmpWorldPos);
      lightCandidates.push({ entity: id, x: tmpWorldPos.x, y: tmpWorldPos.y + lDef.y, z: tmpWorldPos.z, color: lDef.color, intensity: lDef.intensity, range: lDef.range });
    } else {
      lightCandidates.push({ entity: id, x: entry.root.position.x, y: entry.baseY + lDef.y, z: entry.root.position.z, color: lDef.color, intensity: lDef.intensity, range: lDef.range });
    }
  }

  function applyDetachedPose(entry: StageEntry, item: ResolvedStageItem, alpha: number): void {
    if (entry.parent !== 0) { options.scene.add(entry.root); entry.parent = 0; }
    const p = entry.prev;
    const orig = options.origin;
    const ix = p.x + (item.x - p.x) * alpha - (orig?.x ?? 0);
    const iy = p.y + (item.y - p.y) * alpha - (orig?.y ?? 0);
    const iz = p.z + (item.z - p.z) * alpha - (orig?.z ?? 0);
    entry.baseY = iy;
    const oy = entry.springs.get("offsetY")?.value ?? 0;
    entry.root.position.set(ix, iy + oy, iz);
    entry.root.rotation.y = lerpYaw(p.yaw, item.yaw, alpha);
  }

  function pruneChangedEntries(desiredAssets: ReadonlyMap<EntityId, number>): void {
    for (const [id, entry] of Array.from(entries)) {
      const nextAsset = desiredAssets.get(id);
      if (nextAsset === undefined || nextAsset !== entry.asset || crowd.isInstanced(nextAsset)) dropEntry(id, entry);
    }
    crowd.pruneOrChanged(desiredAssets);
  }

  function finalizeAttachmentsAndLights(
    nonInstanced: ReadonlyArray<{ readonly item: ResolvedStageItem; readonly entry: StageEntry }>,
    alpha: number,
  ): void {
    const attachedFlags: boolean[] = [];
    for (let i = 0; i < nonInstanced.length; i += 1) {
      const row = nonInstanced[i];
      if (row === undefined) continue;
      const att = row.item.attach;
      const didAttach = att !== undefined && attachEntryToSocket(row.entry, att.parent, att.socket);
      if (!didAttach && row.entry.parent !== 0) applyDetachedPose(row.entry, row.item, alpha);
      attachedFlags[i] = didAttach;
    }
    lightCandidates.length = 0;
    for (let i = 0; i < nonInstanced.length; i += 1) {
      const row = nonInstanced[i];
      if (row !== undefined) pushEntityLight(row.entry, row.item.id, row.item.assetIndex, attachedFlags[i] === true);
    }
    crowd.flushAll();
    const focus = options.focusPoint?.() ?? { x: 0, z: 0 };
    const orig = options.origin;
    lightPool.sync(lightCandidates, focus.x - (orig?.x ?? 0), focus.z - (orig?.z ?? 0));
  }

  function syncSingleItemPose(item: ResolvedStageItem, alpha: number, dt: number): StageEntry {
    const existing = entries.get(item.id);
    const entry = existing ?? spawnEntry(item.id, item.assetIndex);
    if (entry.loadError !== undefined) {
      const err = entry.loadError;
      entry.loadError = undefined;
      throw err;
    }
    if (existing === undefined) {
      entry.prev.x = item.x; entry.prev.y = item.y; entry.prev.z = item.z; entry.prev.yaw = item.yaw;
    }
    entry.curr.x = item.x; entry.curr.y = item.y; entry.curr.z = item.z; entry.curr.yaw = item.yaw;
    applyDetachedPose(entry, item, alpha);
    if (entry.mixer !== undefined) {
      const assetId = options.assets[item.assetIndex - 1]?.id ?? `#${String(item.assetIndex)}`;
      if (item.clipSpec !== undefined) playClipSpec(entry, item.clipSpec, assetId);
      entry.mixer.update(dt);
    }
    return entry;
  }

  function reconcileItems(
    items: ReadonlyArray<ResolvedStageItem>,
    desiredAssets: ReadonlyMap<EntityId, number>,
    alpha: number,
    dtOf: number | ((entity: EntityId) => number) | undefined,
  ): void {
    const a = Math.max(0, Math.min(1, alpha));
    pruneChangedEntries(desiredAssets);
    const nonInstanced: Array<{ readonly item: ResolvedStageItem; readonly entry: StageEntry }> = [];
    for (const item of items) {
      const dt = resolveActorDt(dtOf, item.id);
      if (crowd.isInstanced(item.assetIndex)) {
        crowd.syncEntity({
          id: item.id, assetIndex: item.assetIndex,
          pose: { x: item.x, y: item.y, z: item.z, yaw: item.yaw },
          alpha: a, dt, clipSpec: item.clipSpec, origin: options.origin,
          ...(item.tint === undefined ? {} : { tint: item.tint }),
        });
      } else {
        nonInstanced.push({ item, entry: syncSingleItemPose(item, a, dt) });
      }
    }
    finalizeAttachmentsAndLights(nonInstanced, a);
  }

  function clearAllActors(): void {
    for (const [id, entry] of Array.from(entries)) dropEntry(id, entry);
    crowd.clear();
    lightCandidates.length = 0;
    lightPool.sync([], 0, 0);
  }

  function setParamSpring(entity: EntityId, param: VisualParam, peak: number, decay = 14): void {
    if (!Number.isFinite(peak) || !Number.isFinite(decay) || decay <= 0) throw new RangeError(`Invalid paramSpring peak=${String(peak)} decay=${String(decay)}`);
    const entry = entries.get(entity);
    if (entry === undefined) return;
    entry.springs.set(param, { value: peak, rest: restForParam(param), decay });
    applyParamValue(sharedMats, entry, param, peak);
  }

  function triggerRecoil(entity: EntityId, spec: RecoilSpec): void {
    const recoil = makeRecoilState(spec);
    const entry = entries.get(entity);
    if (entry === undefined) return;
    entry.recoil = recoil;
    entry.pivot.position.set(recoil.dx, recoil.dy, recoil.dz);
    entry.pivot.rotation.x = recoil.pitch;
  }

  function triggerFlash(entity: EntityId, spec: FlashSpec): void {
    if (crowd.triggerFlash(entity, spec)) return;
    const flash = makeFlashState(spec);
    const entry = entries.get(entity);
    if (entry === undefined) return;
    entry.flash = flash;
    syncEntryEmissive(sharedMats, entry);
  }

  return {
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    cues: {
      flash(spec, ctx): void {
        const entity = spec.on === "source" ? ctx.source : ctx.target;
        if (entity !== 0) triggerFlash(entity, spec);
      },
      recoil(spec, ctx): void {
        const entity = spec.on === "source" ? ctx.source : ctx.target;
        if (entity !== 0) triggerRecoil(entity, spec);
      },
      paramSpring(spec, ctx): void {
        const entity = spec.on === "source" ? ctx.source : ctx.target;
        if (entity !== 0) setParamSpring(entity, spec.param, spec.peak, spec.decay);
      },
    },
    bind(nextWorld: World): void {
      clearAllActors();
      worldRef = nextWorld;
    },
    root: (id) => entries.get(id)?.root,
    model: (id) => entries.get(id)?.pivot.children[0],
    get size(): number { return entries.size + crowd.size; },
    capture(): void {
      const w = worldRef;
      if (w === undefined) {
        for (const entry of entries.values()) {
          entry.prev.x = entry.curr.x; entry.prev.y = entry.curr.y; entry.prev.z = entry.curr.z; entry.prev.yaw = entry.curr.yaw;
        }
        crowd.captureLast();
        return;
      }
      const x = w.read(Transform.fields.x); const y = w.read(Transform.fields.y); const z = w.read(Transform.fields.z); const yaw = w.read(Transform.fields.yaw);
      for (const [id, entry] of entries) {
        const s = w.slotOf(id);
        if (s === undefined || !w.has(id, Transform)) continue;
        entry.prev.x = x.get(s); entry.prev.y = y.get(s); entry.prev.z = z.get(s); entry.prev.yaw = yaw.get(s);
      }
      crowd.capture(w, { x, y, z, yaw });
    },
    project(alpha: number, dtOf?: (entity: EntityId) => number): void {
      const w = worldRef;
      if (w === undefined) return;
      const q = w.query({ all: [Transform, Visual] });
      const assetCol = w.read(Visual.fields.asset);
      const xCol = w.read(Transform.fields.x); const yCol = w.read(Transform.fields.y);
      const zCol = w.read(Transform.fields.z); const yawCol = w.read(Transform.fields.yaw);
      const attached = readAttachedIfRegistered(w);
      const desiredAssets = new Map<EntityId, number>();
      const items: ResolvedStageItem[] = [];
      for (let i = 0; i < q.count; i += 1) {
        const id = q.entityAt(i);
        const s = q.slotAt(i);
        const assetIndex = resolveAssetRef(assetCol.get(s), options.assets.length, assetIndexById);
        if (assetIndex === 0) continue;
        desiredAssets.set(id, assetIndex);
        const pId = attached !== undefined && w.has(id, Attached) ? attached.parent.get(s) : 0;
        items.push({
          id, assetIndex,
          x: xCol.get(s), y: yCol.get(s), z: zCol.get(s), yaw: yawCol.get(s),
          clipSpec: options.clipOf?.(w, id),
          attach: isEntityId(pId) ? { parent: entityId(pId), socket: attached?.socket.get(s) ?? 0 } : undefined,
          tint: undefined,
        });
      }
      assertValidStageAttachments(items, (idx) => crowd.isInstanced(idx));
      reconcileItems(items, desiredAssets, alpha, dtOf);
    },
    projectActors(actors: ReadonlyArray<StageActor>, alpha = 1, dtOf?: number | ((entity: EntityId) => number)): void {
      const { items, desiredAssets } = prepareStageActors(actors, options.assets.length, assetIndexById, (idx) => crowd.isInstanced(idx));
      if (worldRef !== undefined) {
        worldRef = undefined;
        clearAllActors();
      }
      reconcileItems(items, desiredAssets, alpha, dtOf);
    },
    registerSubMesh(entity, subMesh, zoneBit): void {
      if (!Number.isInteger(zoneBit) || zoneBit < 0 || zoneBit > 31) throw new RangeError(`Invalid zoneBit: ${String(zoneBit)}`);
      entries.get(entity)?.subMeshes.push({ obj: subMesh, bit: zoneBit });
    },
    setVisibilityMask(entity, maskU32): void {
      const entry = entries.get(entity);
      if (entry === undefined) return;
      for (const sub of entry.subMeshes) sub.obj.visible = (((maskU32 >>> sub.bit) & 1) === 1);
    },
    setParamSpring,
    triggerRecoil,
    triggerFlash,
    stepPresentation(fxClock): void {
      for (const entry of entries.values()) {
        const dt = fxClock.entityDt(entry.entity);
        if (dt > 0) stepEntryPresentation(sharedMats, entry, dt);
      }
      crowd.stepPresentation(fxClock);
    },
    dispose(): void {
      disposed = true;
      for (const [id, entry] of Array.from(entries)) dropEntry(id, entry);
      entries.clear();
      crowd.dispose();
      lightPool.dispose();
    },
  };
}
