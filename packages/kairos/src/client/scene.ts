// kairos/client/scene — First-party ECS 3D projector (`makeStage`: shadow defaults, embedded & split-body GLB clips, play/atSec/fade/lower,
// fixed 8-PointLight pool, validated recoil & additive/Fresnel-rim flash), `CuePresenter` (+ sound/recoil/flash/normal), and single-mesh `VolumeOverlay` with positionLocal 0..1 `fill`.

import { Predicate } from "effect";
import {
  Box3, Color, DoubleSide, Group, Mesh, MeshBasicNodeMaterial, Vector3,
  type AnimationAction, type AnimationClip, type BufferGeometry, type Material,
  type Node, type Object3D, type Scene, type SkinnedMesh,
} from "three/webgpu";
import { abs, dot, float, normalView, positionViewDirection, pow, select, step, uniform } from "three/tsl";
import { clone as cloneSkinned } from "three/addons/utils/SkeletonUtils.js";
import { entityId, isEntityId, type EntityId } from "../protocol/ids.ts";
import { isValidVolumeShape, type VolumeShape } from "../protocol/volume.ts";
import type { CueQueue } from "../sim/_cues.ts";
import { Attached, Transform, Visual } from "../sim/columns.ts";
import type { World } from "../sim/world.ts";
import {
  attachGlbClips, geometryForShape, instanceStatic, listNodeNames, makeFlashState, makeRecoilState, makeStageLightPool,
  playClipSpec, shapeCacheKey, shapeFillMetric, stepRecoilPivot, type AnimEntryState,
  type EntityLightCandidate, type FlashSpec, type FlashState, type RecoilSpec, type RecoilState, type StageClipSpec,
} from "./_scene_anim.ts";
import type { CameraStack, SpringSpec } from "./camera.ts";
import type { FxClock } from "./fx-clock.ts";
import type { SoundBank } from "./sound.ts";
import type { VfxOp, VfxSystem } from "./vfx.ts";

export { instanceStatic, type FlashSpec, type RecoilSpec, type StageClipSpec };
export type VisualParam = "scaleX" | "scaleY" | "scaleZ" | "emissive" | "offsetY";
export interface VisualPose { readonly x: number; readonly y: number; readonly z: number; readonly yaw: number }
export interface LoadedModel { readonly scene: Object3D; readonly animations: ReadonlyArray<AnimationClip> }

export type ClipSourceSpec = string | { readonly url: string; readonly clip: string };

export interface VisualAsset {
  readonly id: string;
  readonly url?: string;
  readonly height?: number;
  readonly clips?: Readonly<Record<string, ClipSourceSpec>>;
  readonly upperBone?: string;
  readonly sockets?: ReadonlyArray<string>;
  readonly shadows?: boolean;
  readonly light?: { readonly color: number; readonly intensity: number; readonly range: number; readonly y: number };
}

export interface StageOptions {
  readonly scene: Scene;
  readonly assets: ReadonlyArray<VisualAsset>;
  readonly builders?: Readonly<Record<string, () => Object3D>>;
  readonly load?: (url: string) => Promise<LoadedModel>;
  readonly onLoadError?: (url: string, error: unknown) => void;
  readonly clipOf?: (world: World, entity: EntityId) => StageClipSpec | undefined;
  readonly focusPoint?: () => { readonly x: number; readonly z: number };
  /** Fixed PointLight pool size for VisualAsset.light (default 2 for T480 budget; 2 stage + 2 VFX = 4 total). */
  readonly maxLights?: number;
}

export interface Stage {
  bind(world: World): void;
  root(entity: EntityId): Object3D | undefined;
  readonly size: number;
  capture(): void;
  project(alpha: number, dtOf?: (entity: EntityId) => number): void;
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
  readonly subMeshes: Array<{ readonly obj: Object3D; readonly bit: number }>;
  readonly springs: Map<VisualParam, ParamSpring>;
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
  // Smooth additive blend: base * baseIntensity + add * intensity (never snaps back to base!).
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

function tryReadAttached(world: World): { readonly parent: ReturnType<World["read"]>; readonly socket: ReturnType<World["read"]> } | undefined {
  try {
    return { parent: world.read(Attached.fields.parent), socket: world.read(Attached.fields.socket) };
  } catch {
    return undefined;
  }
}

function validateStageOptions(options: StageOptions): void {
  const builderKeys = Object.keys(options.builders ?? {});
  for (const asset of options.assets) {
    if (asset.url !== undefined) {
      if (options.load === undefined) {
        throw new RangeError(`Stage asset "${asset.id}" specifies url "${asset.url}" but options.load was not provided`);
      }
    } else if (options.builders?.[asset.id] === undefined) {
      throw new RangeError(`Stage asset "${asset.id}" has no url and no matching builder. Available builders: [${builderKeys.join(", ")}]`);
    }
  }
}

export function makeStage(options: StageOptions): Stage {
  validateStageOptions(options);
  const entries = new Map<EntityId, StageEntry>();
  const cache = new Map<string, Promise<LoadedModel>>();
  const sharedMats = new WeakMap<EmissiveMaterial, SharedMaterialTrack>();
  const resourceRefs = new WeakMap<{ dispose(): void }, number>();
  const sharedResources = new WeakSet<object>();
  const lightPool = makeStageLightPool(options.scene, options.maxLights);
  const lightCandidates: EntityLightCandidate[] = [];
  const tmpWorldPos = new Vector3();
  const ref: { world?: World } = {};

  const loadOnce = (url: string): Promise<LoadedModel> => {
    const existing = cache.get(url);
    if (existing !== undefined) return existing;
    if (options.load === undefined) return Promise.reject(new RangeError(`Stage requires options.load to fetch "${url}"`));
    const pending = options.load(url).catch((err: unknown) => { cache.delete(url); throw err; });
    cache.set(url, pending);
    return pending;
  };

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
      for (const sock of assetDef.sockets ?? []) {
        if (obj.getObjectByName(sock) === undefined) {
          throw new RangeError(`Missing socket "${sock}" on asset "${assetDef.id}". Available nodes: [${listNodeNames(obj).slice(0, 16).join(", ")}]`);
        }
      }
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
      prev: { x: 0, y: 0, z: 0, yaw: 0 }, subMeshes: [], springs: new Map(),
      actions: new Map<string, AnimationAction>(), upperActions: new Map<string, AnimationAction>(), lowerActions: new Map<string, AnimationAction>(),
      mixer: undefined, activeAction: undefined, clipLoop: true, clipPlay: undefined, lowerClip: "",
      recoil: undefined, flash: undefined, loadError: undefined, parent: 0, baseY: 0, materials: [],
    };
    entries.set(id, entry);
    options.scene.add(root);
    if (assetDef === undefined) return entry;
    const built = assetDef.url === undefined ? options.builders?.[assetDef.id]?.() : undefined;
    if (built !== undefined) {
      for (const sock of assetDef.sockets ?? []) {
        if (built.getObjectByName(sock) === undefined) {
          dropEntry(id, entry);
          throw new RangeError(`Missing socket "${sock}" on builder asset "${assetDef.id}". Available nodes: [${listNodeNames(built).slice(0, 16).join(", ")}]`);
        }
      }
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

  function projectDetachedPose(ctx: ProjectContext, entry: StageEntry, slot: ReturnType<World["slotOf"]> & number): void {
    if (entry.parent !== 0) { options.scene.add(entry.root); entry.parent = 0; }
    const p = entry.prev;
    const ix = p.x + (ctx.x.get(slot) - p.x) * ctx.alpha;
    const iy = p.y + (ctx.y.get(slot) - p.y) * ctx.alpha;
    const iz = p.z + (ctx.z.get(slot) - p.z) * ctx.alpha;
    entry.baseY = iy;
    const oy = entry.springs.get("offsetY")?.value ?? 0;
    entry.root.position.set(ix, iy + oy, iz);
    entry.root.rotation.y = lerpYaw(p.yaw, ctx.yaw.get(slot), ctx.alpha);
  }

  function projectOne(ctx: ProjectContext, id: EntityId, slot: ReturnType<World["slotOf"]> & number): void {
    const assetIdx = ctx.asset.get(slot);
    if (assetIdx === 0) return;
    const existing = entries.get(id);
    const entry = existing ?? spawnEntry(id, assetIdx);
    if (entry.loadError !== undefined) {
      const err = entry.loadError;
      entry.loadError = undefined;
      throw err;
    }
    if (existing === undefined) {
      entry.prev.x = ctx.x.get(slot); entry.prev.y = ctx.y.get(slot); entry.prev.z = ctx.z.get(slot); entry.prev.yaw = ctx.yaw.get(slot);
    }
    const didAttach =
      ctx.attached !== undefined &&
      ctx.world.has(id, Attached) &&
      attachEntryToSocket(entry, ctx.attached.parent.get(slot), ctx.attached.socket.get(slot));
    if (!didAttach) projectDetachedPose(ctx, entry, slot);
    pushEntityLight(entry, id, assetIdx, didAttach);
    const assetId = options.assets[assetIdx - 1]?.id ?? `#${String(assetIdx)}`;
    if (options.clipOf !== undefined && entry.mixer !== undefined) playClipSpec(entry, options.clipOf(ctx.world, id), assetId);
    if (entry.mixer !== undefined) entry.mixer.update(ctx.dtOf === undefined ? 0 : ctx.dtOf(id));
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
      const x = w.read(Transform.fields.x); const y = w.read(Transform.fields.y); const z = w.read(Transform.fields.z); const yaw = w.read(Transform.fields.yaw);
      for (const [id, entry] of entries) {
        const s = w.slotOf(id);
        if (s === undefined || !w.has(id, Transform)) continue;
        entry.prev.x = x.get(s); entry.prev.y = y.get(s); entry.prev.z = z.get(s); entry.prev.yaw = yaw.get(s);
      }
    },
    project(alpha: number, dtOf?: (entity: EntityId) => number): void {
      const w = ref.world;
      if (w === undefined) return;
      const q = w.query({ all: [Transform, Visual] });
      const ctx: ProjectContext = {
        world: w, asset: w.read(Visual.fields.asset),
        x: w.read(Transform.fields.x), y: w.read(Transform.fields.y), z: w.read(Transform.fields.z), yaw: w.read(Transform.fields.yaw),
        attached: tryReadAttached(w), alpha, dtOf,
      };
      lightCandidates.length = 0;
      const active = new Set<EntityId>();
      for (let i = 0; i < q.count; i += 1) {
        if (ctx.asset.get(q.slotAt(i)) !== 0) active.add(q.entityAt(i));
      }
      for (const [id, entry] of Array.from(entries)) {
        if (!active.has(id)) dropEntry(id, entry);
      }
      for (let i = 0; i < q.count; i += 1) {
        const s = q.slotAt(i);
        if (ctx.asset.get(s) !== 0) projectOne(ctx, q.entityAt(i), s);
      }
      const focus = options.focusPoint?.() ?? { x: 0, z: 0 };
      lightPool.sync(lightCandidates, focus.x, focus.z);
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
    setParamSpring(entity, param, peak, decay = 14): void {
      if (!Number.isFinite(peak) || !Number.isFinite(decay) || decay <= 0) throw new RangeError(`Invalid paramSpring peak=${String(peak)} decay=${String(decay)}`);
      const entry = entries.get(entity);
      if (entry === undefined) return;
      entry.springs.set(param, { value: peak, rest: restForParam(param), decay });
      applyParamValue(sharedMats, entry, param, peak);
    },
    triggerRecoil(entity, spec): void {
      const recoil = makeRecoilState(spec);
      const entry = entries.get(entity);
      if (entry === undefined) return;
      entry.recoil = recoil;
      entry.pivot.position.set(recoil.dx, recoil.dy, recoil.dz);
      entry.pivot.rotation.x = recoil.pitch;
    },
    triggerFlash(entity, spec): void {
      const flash = makeFlashState(spec);
      const entry = entries.get(entity);
      if (entry === undefined) return;
      entry.flash = flash;
      syncEntryEmissive(sharedMats, entry);
    },
    stepPresentation(fxClock): void {
      for (const entry of entries.values()) {
        const dt = fxClock.entityDt(entry.entity);
        if (dt > 0) stepEntryPresentation(sharedMats, entry, dt);
      }
    },
    dispose(): void {
      for (const [id, entry] of Array.from(entries)) dropEntry(id, entry);
      entries.clear();
      lightPool.dispose();
    },
  };
}

export type CueVisualAction =
  | { readonly kind: "paramSpring"; readonly on: "source" | "target"; readonly param: VisualParam; readonly peak: number; readonly decay?: number }
  | { readonly kind: "recoil"; readonly on: "source" | "target"; readonly dx?: number; readonly dy?: number; readonly dz?: number; readonly pitch?: number; readonly decay?: number }
  | { readonly kind: "flash"; readonly on: "source" | "target"; readonly color: number; readonly intensity?: number; readonly decay?: number; readonly mode?: "rim" | "fill" }
  | { readonly kind: "sound"; readonly id: string; readonly gain?: number; readonly positional?: boolean }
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
  readonly sound?: SoundBank;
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
  source: EntityId, target: EntityId | 0, targets: CuePresenterTargets,
): boolean {
  if (targets.camera === undefined || !matchesFocus(source, target, action.onlyFocus, targets.focusEntity)) return false;
  if (action.kind === "cameraWave") targets.camera.addWave(action);
  else targets.camera.addSpringOffset(action.spec);
  return true;
}

function runEntityCueAction(
  action: Extract<CueVisualAction, { readonly kind: "paramSpring" | "recoil" | "flash" | "timeScale" }>,
  entity: EntityId,
  targets: CuePresenterTargets,
): boolean {
  if (action.kind === "timeScale") {
    if (targets.fxClock === undefined) return false;
    targets.fxClock.setEntityScale(entity, action.scale, action.durationSec);
    return true;
  }
  if (targets.stage === undefined) return false;
  if (action.kind === "paramSpring") targets.stage.setParamSpring(entity, action.param, action.peak, action.decay);
  else if (action.kind === "recoil") targets.stage.triggerRecoil(entity, action);
  else targets.stage.triggerFlash(entity, action);
  return true;
}

function runVfxCue(action: Extract<CueVisualAction, { readonly kind: "vfx" }>, cues: CueQueue, index: number, targets: CuePresenterTargets): boolean {
  if (targets.vfx === undefined) return false;
  const srcRoot = targets.stage?.root(cues.sourceAt(index));
  targets.vfx.play(action.ops, {
    x: cues.pointXAt(index), y: cues.pointYAt(index), z: cues.pointZAt(index),
    normal: { x: cues.normalXAt(index), y: cues.normalYAt(index), z: cues.normalZAt(index) },
    ...(srcRoot === undefined ? {} : { yaw: srcRoot.rotation.y }),
    ...(action.tint === undefined ? {} : { tint: action.tint }),
  });
  return true;
}

function runSoundCue(action: Extract<CueVisualAction, { readonly kind: "sound" }>, cues: CueQueue, index: number, targets: CuePresenterTargets): boolean {
  if (targets.sound === undefined) return false;
  targets.sound.play(action.id, {
    ...(action.gain === undefined ? {} : { gain: action.gain }),
    ...(action.positional === true ? { x: cues.pointXAt(index), y: cues.pointYAt(index), z: cues.pointZAt(index) } : {}),
  });
  return true;
}

function runCueVisualAction(action: CueVisualAction, cues: CueQueue, index: number, targets: CuePresenterTargets): boolean {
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

export function makeCuePresenter(table: Readonly<Record<string, ReadonlyArray<CueVisualAction>>>, targets: CuePresenterTargets): CuePresenter {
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

export interface OverlayStyle { readonly color: number; readonly opacity: number; readonly fill?: number; readonly elevationY?: number }
export interface VolumeOverlaySpec { readonly id: string; readonly shape: VolumeShape; readonly pose: VisualPose; readonly style: OverlayStyle }
export type OverlayScale = number | { readonly x: number; readonly y: number; readonly z: number };

export interface VolumeOverlay {
  show(spec: VolumeOverlaySpec): void;
  setPose(id: string, pose: VisualPose, scale?: OverlayScale): void;
  setOpacity(id: string, opacity: number): void;
  setFill(id: string, fill: number): void;
  setVisible(id: string, visible: boolean): void;
  hide(id: string): void;
  clear(): void;
  dispose(): void;
  readonly activeCount: number;
}

const assertUnit = (v: number, label: string): void => {
  if (!Number.isFinite(v) || v < 0 || v > 1) throw new RangeError(`Invalid overlay ${label}: ${String(v)}`);
};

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
  const overlays = new Map<string, { readonly mesh: Mesh; readonly material: MeshBasicNodeMaterial; readonly uOpacity: { value: number }; readonly uFill: { value: number }; readonly key: string; readonly elevationY: number }>();
  const geomCache = new Map<string, { readonly geom: BufferGeometry; refs: number }>();

  function acquireGeometry(shape: VolumeShape): { readonly key: string; readonly geom: BufferGeometry } {
    const key = shapeCacheKey(shape);
    const existing = geomCache.get(key);
    if (existing !== undefined) { existing.refs += 1; return { key, geom: existing.geom }; }
    if (geomCache.size >= MAX_OVERLAY_GEOM_CACHE) evictUnusedGeoms(geomCache);
    const created = geometryForShape(shape);
    geomCache.set(key, { geom: created, refs: 1 });
    return { key, geom: created };
  }

  return {
    show(spec): void {
      if (!isValidVolumeShape(spec.shape)) throw new RangeError(`Invalid overlay VolumeShape "${spec.shape.shape}"`);
      if (!Number.isFinite(spec.pose.x) || !Number.isFinite(spec.pose.y) || !Number.isFinite(spec.pose.z) || !Number.isFinite(spec.pose.yaw)) {
        throw new RangeError("Overlay pose coordinates must be finite");
      }
      assertUnit(spec.style.opacity, "opacity");
      const fill = spec.style.fill ?? 1;
      assertUnit(fill, "fill");
      if (!Number.isInteger(spec.style.color) || spec.style.color < 0 || spec.style.color > 0xffffff) {
        throw new RangeError(`Invalid overlay color: ${String(spec.style.color)}`);
      }
      const elevationY = spec.style.elevationY ?? 0.04;
      if (!Number.isFinite(elevationY)) throw new RangeError(`Invalid overlay elevationY: ${String(elevationY)}`);
      this.hide(spec.id);
      const uOpacity = uniform(spec.style.opacity);
      const uFill = uniform(fill);
      const mat = new MeshBasicNodeMaterial({
        color: spec.style.color,
        transparent: true,
        opacity: spec.style.opacity,
        depthWrite: false,
        side: DoubleSide,
        fog: false,
      });
      // Single-mesh 0..1 progress fill + outer border rim using local-space shape metric (exact for all 6 VolumeShapes).
      const metric = shapeFillMetric(spec.shape);
      const insideFill = step(metric, uFill);
      const rim = step(float(0.92), metric);
      mat.opacityNode = select(uFill.greaterThanEqual(0.999), uOpacity, uOpacity.mul(insideFill.mul(0.85).add(rim.mul(0.9)).add(0.15).clamp(0, 1)));
      const { key, geom } = acquireGeometry(spec.shape);
      const mesh = new Mesh(geom, mat);
      mesh.position.set(spec.pose.x, spec.pose.y + elevationY, spec.pose.z);
      mesh.rotation.y = spec.pose.yaw;
      mesh.renderOrder = 10;
      scene.add(mesh);
      overlays.set(spec.id, { mesh, material: mat, uOpacity, uFill, key, elevationY });
    },
    setPose(id, pose, scale): void {
      if (!Number.isFinite(pose.x) || !Number.isFinite(pose.y) || !Number.isFinite(pose.z) || !Number.isFinite(pose.yaw)) {
        throw new RangeError("Overlay pose coordinates must be finite");
      }
      validateOverlayScale(scale);
      const existing = overlays.get(id);
      if (existing === undefined) return;
      existing.mesh.position.set(pose.x, pose.y + existing.elevationY, pose.z);
      existing.mesh.rotation.y = pose.yaw;
      if (scale === undefined) return;
      if (typeof scale === "number") existing.mesh.scale.set(scale, scale, scale);
      else existing.mesh.scale.set(scale.x, scale.y, scale.z);
    },
    setOpacity(id, opacity): void {
      assertUnit(opacity, "opacity");
      const existing = overlays.get(id);
      if (existing !== undefined) { existing.material.opacity = opacity; existing.uOpacity.value = opacity; }
    },
    setFill(id, fill): void {
      assertUnit(fill, "fill");
      const existing = overlays.get(id);
      if (existing !== undefined) existing.uFill.value = fill;
    },
    setVisible(id, visible): void {
      const existing = overlays.get(id);
      if (existing !== undefined) existing.mesh.visible = visible;
    },
    hide(id): void {
      const existing = overlays.get(id);
      if (existing === undefined) return;
      scene.remove(existing.mesh);
      existing.material.dispose();
      const cached = geomCache.get(existing.key);
      if (cached !== undefined && cached.refs > 0) cached.refs -= 1;
      overlays.delete(id);
    },
    clear(): void { for (const id of Array.from(overlays.keys())) this.hide(id); },
    dispose(): void {
      this.clear();
      for (const entry of geomCache.values()) entry.geom.dispose();
      geomCache.clear();
    },
    get activeCount(): number { return overlays.size; },
  };
}
