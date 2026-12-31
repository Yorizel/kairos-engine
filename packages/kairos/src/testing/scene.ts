// kairos/testing/scene — 100% GPU-free headless Three.js scene auditor (`auditScene`) for bun test.

import { Predicate } from "effect";
import {
  Matrix4,
  Raycaster,
  Vector3,
  type BufferGeometry,
  type Camera,
  type InstancedMesh,
  type Material,
  type Mesh,
  type Object3D,
  type Scene,
} from "three/webgpu";
import type { Vec3 } from "../protocol/volume.ts";

export type SceneAuditCode =
  | "non_finite_matrix"
  | "empty_geometry"
  | "lit_material_without_light"
  | "missing_instance_color"
  | "blown_emissive"
  | "vfx_too_close"
  | "focus_offscreen"
  | "focus_occluded"
  | "budget_draws"
  | "budget_lights"
  | "budget_texture_size";

export interface SceneBudgetOptions {
  readonly maxDraws?: number;
  readonly maxLights?: number;
  readonly maxTextureSize?: number;
}

export interface SceneAuditIssue {
  readonly code: SceneAuditCode;
  readonly object: string;
  readonly message: string;
}

export interface SceneAuditOptions {
  readonly focus?: Vec3;
  readonly maxEmissive?: number;
  readonly ignoreOccluders?: ReadonlyArray<Object3D>;
  readonly budget?: SceneBudgetOptions;
}

export interface SceneAuditMetrics {
  readonly drawCalls: number;
  readonly pointLights: number;
  readonly maxTextureDim: number;
}

export interface SceneAuditReport {
  readonly ok: boolean;
  readonly issues: ReadonlyArray<SceneAuditIssue>;
  readonly metrics: SceneAuditMetrics;
}

const isMeshLike = (v: unknown): v is Mesh => Predicate.isObject(v) && v.isMesh === true && Predicate.isObject(v.geometry) && v.material !== undefined;
const isInstancedLike = (v: unknown): v is InstancedMesh => isMeshLike(v) && Predicate.isObject(v) && v.isInstancedMesh === true;
const isLightLike = (v: unknown): v is { readonly isLight: true; readonly intensity: number; readonly visible: boolean } =>
  Predicate.isObject(v) && v.isLight === true && typeof v.intensity === "number";

const LIT_MAT_TYPES = new Set([
  "MeshStandardMaterial",
  "MeshPhysicalMaterial",
  "MeshLambertMaterial",
  "MeshPhongMaterial",
  "MeshToonMaterial",
  "MeshStandardNodeMaterial",
  "MeshPhysicalNodeMaterial",
  "MeshLambertNodeMaterial",
  "MeshPhongNodeMaterial",
  "MeshToonNodeMaterial",
]);

function isVisibleInTree(obj: Object3D): boolean {
  for (let cur: Object3D | null = obj; cur !== null; cur = cur.parent) {
    if (!cur.visible) return false;
  }
  return true;
}

function labelOf(obj: Object3D): string {
  return obj.name.length > 0 ? `${obj.type}("${obj.name}")` : obj.type;
}

function hasNonFiniteElements(els: ArrayLike<number>, start = 0): boolean {
  for (let i = 0; i < 16; i += 1) {
    if (!Number.isFinite(els[start + i])) return true;
  }
  return false;
}

function isEmptyGeometry(geo: BufferGeometry): boolean {
  if (!geo.hasAttribute("position")) return true;
  const pos = geo.getAttribute("position");
  if (pos.count === 0) return true;
  for (let i = 0; i < pos.count; i += 1) {
    if (!Number.isFinite(pos.getX(i)) || !Number.isFinite(pos.getY(i)) || !Number.isFinite(pos.getZ(i))) return true;
  }
  return false;
}

function checkMaterialIssues(
  mat: Material,
  objLabel: string,
  hasLight: boolean,
  maxEmissive: number,
  issues: SceneAuditIssue[],
): void {
  if (!mat.visible) return;
  if (!hasLight && LIT_MAT_TYPES.has(mat.type)) {
    issues.push({ code: "lit_material_without_light", object: objLabel, message: `Lit material ${mat.type} rendered with 0 active scene lights and no environment` });
  }
  if (Predicate.isObject(mat) && Predicate.isObject(mat.emissive) && typeof mat.emissiveIntensity === "number") {
    const r = typeof mat.emissive.r === "number" ? mat.emissive.r : 0;
    const g = typeof mat.emissive.g === "number" ? mat.emissive.g : 0;
    const b = typeof mat.emissive.b === "number" ? mat.emissive.b : 0;
    const peak = Math.max(r, g, b) * mat.emissiveIntensity;
    if (!Number.isFinite(peak) || peak > maxEmissive) {
      issues.push({ code: "blown_emissive", object: objLabel, message: `Material emissive peak ${peak.toFixed(2)} exceeds limit ${String(maxEmissive)}` });
    }
  }
}

function scanInstancedMatrices(
  mesh: InstancedMesh,
  objLabel: string,
  cameraWorldPos: Vector3,
  minCameraDist: number,
  issues: SceneAuditIssue[],
): boolean {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const isTransparent = mats.some((m) => m.transparent);
  const instMat = new Matrix4();
  const worldMat = new Matrix4();
  const arr = mesh.instanceMatrix.array;
  const flags = { nonFinite: false, tooClose: false };
  for (let i = 0; i < mesh.count; i += 1) {
    if (hasNonFiniteElements(arr, i * 16)) {
      if (!flags.nonFinite) {
        flags.nonFinite = true;
        issues.push({ code: "non_finite_matrix", object: objLabel, message: `InstancedMesh instance #${String(i)} has NaN or Infinity in instanceMatrix` });
      }
      continue;
    }
    if (!isTransparent || flags.tooClose) continue;
    mesh.getMatrixAt(i, instMat);
    worldMat.multiplyMatrices(mesh.matrixWorld, instMat);
    const e = worldMat.elements;
    const dist = Math.hypot(e[12] - cameraWorldPos.x, e[13] - cameraWorldPos.y, e[14] - cameraWorldPos.z);
    if (dist < minCameraDist) {
      flags.tooClose = true;
      issues.push({ code: "vfx_too_close", object: objLabel, message: `Instance #${String(i)} is ${dist.toFixed(3)}m from camera (< ${String(minCameraDist)}m)` });
    }
  }
  return flags.nonFinite;
}

function checkInstancedMesh(
  mesh: InstancedMesh,
  objLabel: string,
  cameraWorldPos: Vector3,
  minCameraDist: number,
  issues: SceneAuditIssue[],
): void {
  if (mesh.count <= 0) return;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  if (mats.some((m) => m.vertexColors) && mesh.instanceColor === null && !mesh.geometry.hasAttribute("color")) {
    issues.push({ code: "missing_instance_color", object: objLabel, message: `InstancedMesh has vertexColors enabled with count=${String(mesh.count)} but instanceColor and geometry color are missing` });
  }
  if (!scanInstancedMatrices(mesh, objLabel, cameraWorldPos, minCameraDist, issues)) mesh.computeBoundingSphere();
}

function isDescendantOfAny(obj: Object3D, roots: ReadonlyArray<Object3D>): boolean {
  for (let cur: Object3D | null = obj; cur !== null; cur = cur.parent) {
    if (roots.includes(cur)) return true;
  }
  return false;
}

interface FocusAuditCtx {
  readonly scene: Scene;
  readonly camera: Camera;
  readonly camWorldPos: Vector3;
  readonly focus: Vec3;
  readonly ignoreOccluders: ReadonlyArray<Object3D>;
}

const isNdcInBounds = (ndc: Vector3): boolean =>
  Number.isFinite(ndc.x) && Number.isFinite(ndc.y) && Number.isFinite(ndc.z) &&
  Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1 && ndc.z >= -1 && ndc.z <= 1;

function checkFocusVisibility(ctx: FocusAuditCtx, issues: SceneAuditIssue[]): void {
  const { scene, camera, camWorldPos, focus, ignoreOccluders } = ctx;
  const focusVec = new Vector3(focus.x, focus.y, focus.z);
  const ndc = focusVec.clone().project(camera);
  if (!isNdcInBounds(ndc)) {
    issues.push({ code: "focus_offscreen", object: "Camera", message: `Focus point projected offscreen at NDC (${ndc.x.toFixed(2)}, ${ndc.y.toFixed(2)}, ${ndc.z.toFixed(2)})` });
    return;
  }
  const dir = focusVec.clone().sub(camWorldPos);
  const totalDist = dir.length();
  if (totalDist <= 0.65) return;
  dir.divideScalar(totalDist);
  const raycaster = new Raycaster(camWorldPos, dir, 0.05, totalDist - 0.6);
  raycaster.camera = camera;
  const intersections = raycaster.intersectObjects(scene.children, true);
  for (const ray of intersections) {
    const obj = ray.object;
    if (!isVisibleInTree(obj) || !obj.layers.test(camera.layers) || isDescendantOfAny(obj, ignoreOccluders) || !isMeshLike(obj)) continue;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    if (!mats.some((m) => m.visible && !m.transparent)) continue;
    issues.push({ code: "focus_occluded", object: labelOf(obj), message: `Opaque mesh blocks camera->focus ray at distance ${ray.distance.toFixed(2)}m (focus at ${totalDist.toFixed(2)}m)` });
    return;
  }
}

function maxTextureDimension(mat: Material): number {
  const keys = ["map", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "aoMap", "alphaMap"];
  const best = { dim: 0 };
  for (const k of keys) {
    if (!Predicate.isObject(mat) || !(k in mat)) continue;
    const tex: unknown = Reflect.get(mat, k);
    if (!Predicate.isObject(tex) || !Predicate.isObject(tex.image)) continue;
    const w = typeof tex.image.width === "number" ? tex.image.width : 0;
    const h = typeof tex.image.height === "number" ? tex.image.height : 0;
    best.dim = Math.max(best.dim, w, h);
  }
  return best.dim;
}

export function auditScene(scene: Scene, camera: Camera, opts: SceneAuditOptions = {}): SceneAuditReport {
  const issues: SceneAuditIssue[] = [];
  const maxEmissive = opts.maxEmissive ?? 8.0;
  const minCameraDist = 0.35;

  scene.updateMatrixWorld(true);
  camera.updateMatrixWorld(true);
  if ("updateProjectionMatrix" in camera && typeof camera.updateProjectionMatrix === "function") camera.updateProjectionMatrix();
  const camWorldPos = camera.getWorldPosition(new Vector3());

  const lightState = { active: scene.environment !== null, pointLights: 0 };
  scene.traverse((obj) => {
    if (!isLightLike(obj) || !isVisibleInTree(obj) || !obj.layers.test(camera.layers)) return;
    if (obj.intensity > 0) lightState.active = true;
    if ("isPointLight" in obj && obj.isPointLight === true && obj.intensity > 0) lightState.pointLights += 1;
  });

  const stats = { draws: 0, maxTex: 0 };
  scene.traverse((obj) => {
    if (!isVisibleInTree(obj) || !obj.layers.test(camera.layers)) return;
    const label = labelOf(obj);
    if (hasNonFiniteElements(obj.matrixWorld.elements)) {
      issues.push({ code: "non_finite_matrix", object: label, message: "Object has NaN or Infinity in matrixWorld" });
      return;
    }
    if (!isMeshLike(obj)) return;
    const instCount = isInstancedLike(obj) ? obj.count : 1;
    if (instCount > 0) stats.draws += 1;
    if (isEmptyGeometry(obj.geometry)) {
      issues.push({ code: "empty_geometry", object: label, message: "Mesh has empty or non-finite position geometry" });
    }
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      checkMaterialIssues(mat, label, lightState.active, maxEmissive, issues);
      const texDim = maxTextureDimension(mat);
      if (texDim > stats.maxTex) stats.maxTex = texDim;
      if (opts.budget?.maxTextureSize !== undefined && texDim > opts.budget.maxTextureSize) {
        issues.push({ code: "budget_texture_size", object: label, message: `Texture ${String(texDim)}px exceeds budget ${String(opts.budget.maxTextureSize)}px` });
      }
    }
    if (isInstancedLike(obj)) checkInstancedMesh(obj, label, camWorldPos, minCameraDist, issues);
  });

  if (opts.budget?.maxDraws !== undefined && stats.draws > opts.budget.maxDraws) {
    issues.push({ code: "budget_draws", object: "Scene", message: `Visible draw calls (${String(stats.draws)}) exceed budget (${String(opts.budget.maxDraws)})` });
  }
  if (opts.budget?.maxLights !== undefined && lightState.pointLights > opts.budget.maxLights) {
    issues.push({ code: "budget_lights", object: "Scene", message: `Active PointLights (${String(lightState.pointLights)}) exceed budget (${String(opts.budget.maxLights)})` });
  }

  if (opts.focus !== undefined) {
    checkFocusVisibility({ scene, camera, camWorldPos, focus: opts.focus, ignoreOccluders: opts.ignoreOccluders ?? [] }, issues);
  }

  return { ok: issues.length === 0, issues, metrics: { drawCalls: stats.draws, pointLights: lightState.pointLights, maxTextureDim: stats.maxTex } };
}
