// kairos/client/scene — Genre-agnostic VisualPool (authored-rest generic parameter springs, ref-counted shared material restore, Sockets, u32 VisibilityMask),
// VolumeOverlay (MeshBasicMaterial with fog: false so lighting/fog never distort overlay colors, +Z aligned), and declarative CuePresenter.

import {
  BoxGeometry,
  CapsuleGeometry,
  CircleGeometry,
  CylinderGeometry,
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  RingGeometry,
  SphereGeometry,
  type BufferGeometry,
  type Object3D,
  type Scene,
} from "three/webgpu";
import type { EntityId, SocketId } from "../protocol/ids.ts";
import type { ReadonlySnapshot } from "../protocol/snapshot.ts";
import type { VolumeShape } from "../protocol/volume.ts";
import type { CueQueue } from "../sim/_cues.ts";
import type { CameraStack } from "./camera.ts";
import type { FxClock } from "./fx-clock.ts";

export type VisualParam = "scaleX" | "scaleY" | "scaleZ" | "emissive" | "offsetY";

export interface VisualPose {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
}

interface ParamSpring {
  value: number;
  rest: number;
  decay: number;
}

interface SharedMaterialTrack {
  readonly baseIntensity: number;
  readonly deltas: Map<number, number>;
}

interface VisualEntry {
  readonly entity: EntityId;
  readonly root: Object3D;
  readonly sockets: Map<string, Object3D>;
  readonly subMeshes: Array<{ readonly obj: Object3D; readonly bit: number }>;
  readonly springs: Map<VisualParam, ParamSpring>;
  readonly restScaleX: number;
  readonly restScaleY: number;
  readonly restScaleZ: number;
  materials: ReadonlyArray<MeshStandardMaterial> | undefined;
  baseY: number;
}

export interface VisualPool {
  attach(entity: EntityId, root: Object3D): void;
  detach(entity: EntityId): void;
  get(entity: EntityId): Object3D | undefined;
  setTransform(entity: EntityId, pose: VisualPose): void;
  syncFromSnapshot(snapshot: ReadonlySnapshot): void;
  registerSocket(entity: EntityId, socket: SocketId, anchor: Object3D): void;
  attachToSocket(entity: EntityId, socket: SocketId, child: Object3D): void;
  registerSubMesh(entity: EntityId, subMesh: Object3D, zoneBit: number): void;
  setVisibilityMask(entity: EntityId, maskU32: number): void;
  refreshMaterials(entity: EntityId): void;
  setParamSpring(entity: EntityId, param: VisualParam, peak: number, decay?: number): void;
  stepPresentation(fxClock: FxClock, frameDtSec: number): void;
  dispose(): void;
}

function collectStandardMaterials(root: Object3D): MeshStandardMaterial[] {
  const seen = new Set<MeshStandardMaterial>();
  root.traverse((node) => {
    if (node instanceof Mesh && node.material instanceof MeshStandardMaterial) seen.add(node.material);
  });
  return Array.from(seen);
}

function setMaterialEmissiveDelta(
  sharedMats: WeakMap<MeshStandardMaterial, SharedMaterialTrack>,
  mat: MeshStandardMaterial,
  entity: EntityId,
  delta: number,
): void {
  let track = sharedMats.get(mat);
  if (track === undefined) {
    track = { baseIntensity: mat.emissiveIntensity, deltas: new Map<number, number>() };
    sharedMats.set(mat, track);
  }
  if (delta === 0) track.deltas.delete(entity);
  else track.deltas.set(entity, delta);

  let maxDelta = 0;
  for (const d of track.deltas.values()) {
    if (d > maxDelta) maxDelta = d;
  }
  mat.emissiveIntensity = track.baseIntensity + maxDelta;
  if (track.deltas.size === 0) sharedMats.delete(mat);
}

function applyParamValue(
  sharedMats: WeakMap<MeshStandardMaterial, SharedMaterialTrack>,
  entry: VisualEntry,
  param: VisualParam,
  value: number,
): void {
  switch (param) {
    case "scaleX":
      entry.root.scale.x = value;
      return;
    case "scaleY":
      entry.root.scale.y = value;
      return;
    case "scaleZ":
      entry.root.scale.z = value;
      return;
    case "offsetY":
      entry.root.position.y = entry.baseY + value;
      return;
    case "emissive":
      entry.materials ??= collectStandardMaterials(entry.root);
      for (const mat of entry.materials) setMaterialEmissiveDelta(sharedMats, mat, entry.entity, value);
  }
}

function restForEntryParam(entry: VisualEntry, param: VisualParam): number {
  switch (param) {
    case "scaleX":
      return entry.restScaleX;
    case "scaleY":
      return entry.restScaleY;
    case "scaleZ":
      return entry.restScaleZ;
    case "offsetY":
    case "emissive":
      return 0;
  }
}

function restoreAllSprings(sharedMats: WeakMap<MeshStandardMaterial, SharedMaterialTrack>, entry: VisualEntry): void {
  for (const [param, sp] of entry.springs) applyParamValue(sharedMats, entry, param, sp.rest);
  entry.springs.clear();
}

function stepEntrySprings(sharedMats: WeakMap<MeshStandardMaterial, SharedMaterialTrack>, entry: VisualEntry, dt: number): void {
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

export function makeVisualPool(scene: Scene): VisualPool {
  const entries = new Map<number, VisualEntry>();
  const sharedMats = new WeakMap<MeshStandardMaterial, SharedMaterialTrack>();

  return {
    attach(entity: EntityId, root: Object3D): void {
      this.detach(entity);
      scene.add(root);
      entries.set(entity, {
        entity,
        root,
        sockets: new Map(),
        subMeshes: [],
        springs: new Map(),
        restScaleX: root.scale.x,
        restScaleY: root.scale.y,
        restScaleZ: root.scale.z,
        materials: undefined,
        baseY: root.position.y,
      });
    },
    detach(entity: EntityId): void {
      const existing = entries.get(entity);
      if (existing === undefined) return;
      restoreAllSprings(sharedMats, existing);
      scene.remove(existing.root);
      entries.delete(entity);
    },
    get: (entity) => entries.get(entity)?.root,
    setTransform(entity, pose): void {
      const entry = entries.get(entity);
      if (entry === undefined) return;
      entry.baseY = pose.y;
      const oy = entry.springs.get("offsetY")?.value ?? 0;
      entry.root.position.set(pose.x, pose.y + oy, pose.z);
      entry.root.rotation.y = pose.yaw;
    },
    syncFromSnapshot(snapshot): void {
      const xs = snapshot.columns["transform.x"];
      const ys = snapshot.columns["transform.y"];
      const zs = snapshot.columns["transform.z"];
      const yaws = snapshot.columns["transform.yaw"];
      if (xs === undefined || ys === undefined || zs === undefined || yaws === undefined) return;
      for (let i = 0; i < snapshot.entityCount; i += 1) {
        const entry = entries.get(snapshot.entities.get(i));
        if (entry === undefined) continue;
        const y = ys.get(i);
        entry.baseY = y;
        const oy = entry.springs.get("offsetY")?.value ?? 0;
        entry.root.position.set(xs.get(i), y + oy, zs.get(i));
        entry.root.rotation.y = yaws.get(i);
      }
    },
    registerSocket(entity, socket, anchor): void {
      const entry = entries.get(entity);
      if (entry === undefined) throw new RangeError(`Unknown visual entity: ${String(entity)}`);
      entry.sockets.set(socket, anchor);
    },
    attachToSocket(entity, socket, child): void {
      const anchor = entries.get(entity)?.sockets.get(socket);
      if (anchor === undefined) throw new RangeError(`Unknown socket "${socket}" on visual entity ${String(entity)}`);
      anchor.add(child);
    },
    registerSubMesh(entity, subMesh, zoneBit): void {
      const entry = entries.get(entity);
      if (entry === undefined) throw new RangeError(`Unknown visual entity: ${String(entity)}`);
      if (!Number.isInteger(zoneBit) || zoneBit < 0 || zoneBit > 31) {
        throw new RangeError(`Invalid visibility zoneBit: ${String(zoneBit)}`);
      }
      entry.subMeshes.push({ obj: subMesh, bit: zoneBit });
    },
    setVisibilityMask(entity, maskU32): void {
      const entry = entries.get(entity);
      if (entry === undefined) return;
      for (const sub of entry.subMeshes) sub.obj.visible = ((maskU32 >>> sub.bit) & 1) === 1;
    },
    refreshMaterials(entity): void {
      const entry = entries.get(entity);
      if (entry === undefined) return;
      if (entry.materials !== undefined) {
        for (const mat of entry.materials) setMaterialEmissiveDelta(sharedMats, mat, entry.entity, 0);
      }
      entry.materials = collectStandardMaterials(entry.root);
      const activeEmissive = entry.springs.get("emissive");
      if (activeEmissive !== undefined) {
        for (const mat of entry.materials) setMaterialEmissiveDelta(sharedMats, mat, entry.entity, activeEmissive.value);
      }
    },
    setParamSpring(entity, param, peak, decay = 16): void {
      if (!Number.isFinite(peak) || !Number.isFinite(decay) || decay < 0) {
        throw new RangeError(`Invalid spring parameters on "${param}"`);
      }
      const entry = entries.get(entity);
      if (entry === undefined) return;
      const rest = restForEntryParam(entry, param);
      entry.springs.set(param, { value: peak, rest, decay });
      applyParamValue(sharedMats, entry, param, peak);
    },
    stepPresentation(fxClock: FxClock, frameDtSec: number): void {
      for (const entry of entries.values()) stepEntrySprings(sharedMats, entry, fxClock.entityDt(entry.entity, frameDtSec));
    },
    dispose(): void {
      for (const entry of Array.from(entries.values())) this.detach(entry.entity);
      entries.clear();
    },
  };
}

export type CueVisualAction =
  | { readonly kind: "paramSpring"; readonly on: "source" | "target"; readonly param: VisualParam; readonly peak: number; readonly decay?: number }
  | { readonly kind: "timeScale"; readonly on: "global" | "source" | "target"; readonly scale: number; readonly durationSec: number }
  | { readonly kind: "cameraWave"; readonly amplitude: number; readonly frequencyHz: number; readonly decay: number };

export interface CuePresenterTargets {
  readonly visuals: VisualPool;
  readonly fxClock?: FxClock;
  readonly camera?: CameraStack;
}

export interface CuePresenter {
  present(cues: CueQueue, snapshot: ReadonlySnapshot): number;
}

function runCueVisualAction(
  action: CueVisualAction,
  source: EntityId,
  target: EntityId | 0,
  targets: CuePresenterTargets,
): void {
  if (action.kind === "paramSpring") {
    const entity = action.on === "source" ? source : target;
    if (entity !== 0) targets.visuals.setParamSpring(entity, action.param, action.peak, action.decay);
  } else if (action.kind === "timeScale" && targets.fxClock !== undefined) {
    if (action.on === "global") targets.fxClock.setGlobalScale(action.scale, action.durationSec);
    else {
      const entity = action.on === "source" ? source : target;
      if (entity !== 0) targets.fxClock.setEntityScale(entity, action.scale, action.durationSec);
    }
  } else if (action.kind === "cameraWave" && targets.camera !== undefined) {
    targets.camera.addWave({ amplitude: action.amplitude, frequencyHz: action.frequencyHz, decay: action.decay });
  }
}

export function makeCuePresenter(
  table: Readonly<Record<string, ReadonlyArray<CueVisualAction>>>,
  targets: CuePresenterTargets,
): CuePresenter {
  return {
    present(cues: CueQueue, snapshot: ReadonlySnapshot): number {
      targets.visuals.syncFromSnapshot(snapshot);
      let applied = 0;
      for (let i = 0; i < cues.count; i += 1) {
        const actions = table[cues.cueIdAt(i)];
        if (actions === undefined) continue;
        const source = cues.sourceAt(i);
        const target = cues.targetAt(i);
        for (const action of actions) {
          runCueVisualAction(action, source, target, targets);
          applied += 1;
        }
      }
      return applied;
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
  hide(id: string): void;
  clear(): void;
  readonly activeCount: number;
}

function geometryForShape(shape: VolumeShape): BufferGeometry {
  switch (shape.shape) {
    case "sphere":
      return new SphereGeometry(shape.radius, 24, 16);
    case "cylinder":
      return new CylinderGeometry(shape.radius, shape.radius, shape.halfHeight * 2, 24);
    case "annulus": {
      const g = new RingGeometry(shape.innerRadius, shape.outerRadius, 32);
      g.rotateX(-Math.PI / 2);
      return g;
    }
    case "obb":
      return new BoxGeometry(shape.halfX * 2, shape.halfY * 2, shape.halfZ * 2);
    case "corridor": {
      const g = new BoxGeometry(shape.halfWidth * 2, shape.halfHeight * 2, shape.length);
      g.translate(0, 0, shape.length / 2);
      return g;
    }
    case "cone": {
      const g = new CircleGeometry(shape.radius, 24, -Math.PI / 2 - shape.halfAngleRad, shape.halfAngleRad * 2);
      g.rotateX(-Math.PI / 2);
      return g;
    }
    case "capsule": {
      const g = new CapsuleGeometry(shape.radius, shape.halfHeight * 2, 8, 16);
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

function applyOverlayScale(mesh: Mesh, scale: OverlayScale | undefined): void {
  if (scale === undefined) return;
  if (typeof scale === "number") mesh.scale.set(scale, scale, scale);
  else mesh.scale.set(scale.x, scale.y, scale.z);
}

export function makeVolumeOverlay(scene: Scene): VolumeOverlay {
  const overlays = new Map<string, { readonly mesh: Mesh; readonly elevationY: number }>();

  return {
    show(spec): void {
      this.hide(spec.id);
      const geom = geometryForShape(spec.shape);
      // MeshBasicMaterial with fog: false guarantees scene lighting/fog NEVER distort overlay colors!
      const mat = new MeshBasicMaterial({
        color: spec.style.color,
        opacity: spec.style.opacity,
        transparent: true,
        depthWrite: false,
        fog: false,
        side: DoubleSide,
      });
      const elevationY = spec.style.elevationY ?? 0.04;
      const mesh = new Mesh(geom, mat);
      mesh.position.set(spec.pose.x, spec.pose.y + elevationY, spec.pose.z);
      mesh.rotation.y = spec.pose.yaw;
      scene.add(mesh);
      overlays.set(spec.id, { mesh, elevationY });
    },
    setPose(id, pose, scale): void {
      const existing = overlays.get(id);
      if (existing === undefined) return;
      if (!Number.isFinite(pose.x) || !Number.isFinite(pose.y) || !Number.isFinite(pose.z) || !Number.isFinite(pose.yaw)) {
        throw new RangeError("Overlay pose coordinates must be finite");
      }
      validateOverlayScale(scale);
      existing.mesh.position.set(pose.x, pose.y + existing.elevationY, pose.z);
      existing.mesh.rotation.y = pose.yaw;
      applyOverlayScale(existing.mesh, scale);
    },
    hide(id: string): void {
      const existing = overlays.get(id);
      if (existing === undefined) return;
      scene.remove(existing.mesh);
      existing.mesh.geometry.dispose();
      if (existing.mesh.material instanceof MeshBasicMaterial) existing.mesh.material.dispose();
      overlays.delete(id);
    },
    clear(): void {
      for (const id of Array.from(overlays.keys())) this.hide(id);
    },
    get activeCount(): number {
      return overlays.size;
    },
  };
}
