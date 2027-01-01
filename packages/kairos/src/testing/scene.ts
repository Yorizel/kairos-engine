// kairos/testing/scene — 100% GPU-free headless Three.js scene auditor (`auditScene`) for bun test.

import { Predicate } from "effect";
import {
  AnimationMixer,
  Bone,
  LoopOnce,
  Matrix4,
  Quaternion,
  Raycaster,
  Vector3,
  type AnimationClip,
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

export interface JointAngleStats {
  readonly minRad: number;
  readonly maxRad: number;
  readonly spanRad: number;
  readonly maxStepRad: number;
}

export interface MeasureClipJointsOptions {
  readonly frames?: number;
  readonly spine?: string;
  readonly pelvis?: string;
  readonly tip?: string;
  readonly foot?: string;
}

export interface ClipJointFrameSample {
  readonly tick: number;
  readonly sec: number;
  readonly joints: Readonly<Record<string, number>>;
  readonly spinePelvisTwistRad: number;
  readonly tipPos?: readonly [number, number, number];
  readonly footMinY?: number;
}

export interface ClipJointReport {
  readonly clip: string;
  readonly durationSec: number;
  readonly frameCount: number;
  /** Per-frame measurement series (angle delta from rest per joint, rest-pose-compensated spine/pelvis twist, tip position & foot Y). */
  readonly frames: ReadonlyArray<ClipJointFrameSample>;
  readonly joints: Readonly<Record<string, JointAngleStats>>;
  readonly maxStepDist: number;
  readonly maxAngleDeltaRad: number;
  readonly seamDist: number;
  readonly seamAngleRad: number;
  readonly maxSpinePelvisTwistRad: number;
  readonly tipArcLength: number;
  readonly minFootY: number;
  readonly maxFootY: number;
}

interface JointFrameSnap {
  readonly pos: ReadonlyArray<Vector3>;
  readonly quat: ReadonlyArray<Quaternion>;
}

function collectTrackedJoints(root: Object3D): ReadonlyArray<Object3D> {
  const bones: Object3D[] = [];
  root.traverse((obj) => {
    if (obj instanceof Bone || (obj !== root && obj.name.length > 0)) bones.push(obj);
  });
  return bones;
}

function findNamedJoint(joints: ReadonlyArray<Object3D>, explicit: string | undefined, pattern: RegExp): Object3D | undefined {
  if (explicit !== undefined) return joints.find((j) => j.name === explicit);
  return joints.find((j) => pattern.test(j.name));
}

function captureJointSnap(joints: ReadonlyArray<Object3D>): JointFrameSnap {
  const pos: Vector3[] = [];
  const quat: Quaternion[] = [];
  for (const j of joints) {
    pos.push(j.getWorldPosition(new Vector3()));
    quat.push(j.getWorldQuaternion(new Quaternion()));
  }
  return { pos, quat };
}

function compareJointSnaps(a: JointFrameSnap, b: JointFrameSnap): { readonly dist: number; readonly angle: number } {
  const res = { dist: 0, angle: 0 };
  for (let i = 0; i < a.pos.length; i += 1) {
    const pa = a.pos[i]; const pb = b.pos[i];
    const qa = a.quat[i]; const qb = b.quat[i];
    if (pa !== undefined && pb !== undefined) res.dist = Math.max(res.dist, pa.distanceTo(pb));
    if (qa !== undefined && qb !== undefined) res.angle = Math.max(res.angle, qa.angleTo(qb));
  }
  return res;
}

interface JointAcc {
  min: number;
  max: number;
  maxStep: number;
  prevQ: Quaternion | undefined;
}

interface AuxClipAcc {
  twist: number;
  tipArc: number;
  prevTip: Vector3 | undefined;
  minFoot: number;
  maxFoot: number;
}

function updatePerJointAcc(
  joints: ReadonlyArray<Object3D>,
  restLocal: ReadonlyArray<Quaternion>,
  perJoint: ReadonlyArray<JointAcc>,
): Record<string, number> {
  const frameAngles: Record<string, number> = {};
  for (let j = 0; j < joints.length; j += 1) {
    const obj = joints[j];
    const rec = perJoint[j];
    const restQ = restLocal[j];
    if (obj === undefined || rec === undefined || restQ === undefined) continue;
    const flex = obj.quaternion.angleTo(restQ);
    if (obj.name.length > 0) frameAngles[obj.name] = flex;
    if (flex < rec.min) rec.min = flex;
    if (flex > rec.max) rec.max = flex;
    if (rec.prevQ !== undefined) rec.maxStep = Math.max(rec.maxStep, obj.quaternion.angleTo(rec.prevQ));
    rec.prevQ = obj.quaternion.clone();
  }
  return frameAngles;
}

interface TwistTargets {
  readonly spine?: Object3D;
  readonly pelvis?: Object3D;
  readonly tip?: Object3D;
  readonly foot?: Object3D;
  readonly restPelvisInv?: Quaternion;
  readonly restSpineInv?: Quaternion;
}

function computeRestCompensatedTwist(
  targets: TwistTargets,
  scratch: { readonly q1: Quaternion; readonly q2: Quaternion },
): number {
  if (targets.spine === undefined || targets.pelvis === undefined || targets.restPelvisInv === undefined || targets.restSpineInv === undefined) return 0;
  // Exact 3D twist around world Y invariant to GLB rest orientation & rigid pelvis tilt:
  // D = inv(Wp * inv(Wp0)) * (Ws * inv(Ws0)), twist = 2 * atan2(|D.y|, D.w)
  const dp = targets.pelvis.getWorldQuaternion(scratch.q1).multiply(targets.restPelvisInv);
  const ds = targets.spine.getWorldQuaternion(scratch.q2).multiply(targets.restSpineInv);
  dp.invert().multiply(ds);
  if (dp.w < 0) dp.set(-dp.x, -dp.y, -dp.z, -dp.w);
  return 2 * Math.atan2(Math.abs(dp.y), dp.w);
}

function updateAuxClipAcc(
  targets: TwistTargets,
  aux: AuxClipAcc,
  scratch: { readonly q1: Quaternion; readonly q2: Quaternion },
): { readonly twist: number; readonly tipPos?: readonly [number, number, number]; readonly footMinY?: number } {
  const twist = computeRestCompensatedTwist(targets, scratch);
  if (twist > aux.twist) aux.twist = twist;
  const frameRes: { twist: number; tipPos?: readonly [number, number, number]; footMinY?: number } = { twist };
  if (targets.tip !== undefined) {
    const pt = targets.tip.getWorldPosition(new Vector3());
    frameRes.tipPos = [pt.x, pt.y, pt.z];
    if (aux.prevTip !== undefined) aux.tipArc += pt.distanceTo(aux.prevTip);
    aux.prevTip = pt;
  }
  if (targets.foot !== undefined) {
    const fy = targets.foot.getWorldPosition(new Vector3()).y;
    frameRes.footMinY = fy;
    if (fy < aux.minFoot) aux.minFoot = fy;
    if (fy > aux.maxFoot) aux.maxFoot = fy;
  }
  return frameRes;
}

function summarizeJointSnaps(snaps: ReadonlyArray<JointFrameSnap>): { readonly maxDist: number; readonly maxAngle: number; readonly seamDist: number; readonly seamAngle: number } {
  const stepMax = { dist: 0, angle: 0 };
  for (let i = 1; i < snaps.length; i += 1) {
    const a = snaps[i - 1]; const b = snaps[i];
    if (a === undefined || b === undefined) continue;
    const d = compareJointSnaps(a, b);
    if (d.dist > stepMax.dist) stepMax.dist = d.dist;
    if (d.angle > stepMax.angle) stepMax.angle = d.angle;
  }
  const first = snaps[0];
  const last = snaps[snaps.length - 1];
  const seam = first !== undefined && last !== undefined ? compareJointSnaps(first, last) : { dist: 0, angle: 0 };
  return { maxDist: stepMax.dist, maxAngle: stepMax.angle, seamDist: seam.dist, seamAngle: seam.angle };
}

function buildJointStatsMap(joints: ReadonlyArray<Object3D>, perJoint: ReadonlyArray<JointAcc>): Record<string, JointAngleStats> {
  const out: Record<string, JointAngleStats> = {};
  for (let j = 0; j < joints.length; j += 1) {
    const name = joints[j]?.name;
    const rec = perJoint[j];
    if (name !== undefined && rec !== undefined) {
      const minRad = Number.isFinite(rec.min) ? rec.min : 0;
      out[name] = { minRad, maxRad: rec.max, spanRad: Math.max(0, rec.max - minRad), maxStepRad: rec.maxStep };
    }
  }
  return out;
}

/**
 * Headless skeletal clip measurement (0 GPU, 0 Chrome): evaluates a Three.js `AnimationClip` across `frames`
 * on any `Rig.instantiate()` or `.glb` `Object3D`, reporting per-joint angle ranges, spine-vs-pelvis twist,
 * tip arc length, foot height bounds, max per-frame step/angle jump, and loop-closure seam error!
 */
function resolveClipMeasurementTargets(joints: ReadonlyArray<Object3D>, opts: MeasureClipJointsOptions): TwistTargets {
  const spine = findNamedJoint(joints, opts.spine, /spine|chest|torso/iu);
  const pelvis = findNamedJoint(joints, opts.pelvis, /pelvis|hips|root/iu);
  const tip = findNamedJoint(joints, opts.tip, /tip|blade|hand|wrist/iu);
  const foot = findNamedJoint(joints, opts.foot, /foot|ankle|toe/iu);
  return {
    ...(spine === undefined ? {} : { spine, restSpineInv: spine.getWorldQuaternion(new Quaternion()).invert() }),
    ...(pelvis === undefined ? {} : { pelvis, restPelvisInv: pelvis.getWorldQuaternion(new Quaternion()).invert() }),
    ...(tip === undefined ? {} : { tip }),
    ...(foot === undefined ? {} : { foot }),
  };
}

function restoreJointRestPose(root: Object3D, joints: ReadonlyArray<Object3D>, restLocal: ReadonlyArray<Quaternion>, restPos: ReadonlyArray<Vector3>): void {
  for (let j = 0; j < joints.length; j += 1) {
    const restQ = restLocal[j];
    const restP = restPos[j];
    if (restQ !== undefined) joints[j]?.quaternion.copy(restQ);
    if (restP !== undefined) joints[j]?.position.copy(restP);
  }
  root.updateMatrixWorld(true);
}

/**
 * Headless skeletal clip measurement (0 GPU, 0 Chrome): evaluates a Three.js `AnimationClip` across `frames`
 * on any `Rig.instantiate()` or `.glb` `Object3D`, reporting per-frame series, per-joint angle ranges,
 * rest-pose-compensated 3D spine-vs-pelvis twist, tip arc length, foot height bounds, and loop-closure seam error!
 */
export function measureClipJoints(root: Object3D, clip: AnimationClip, opts: MeasureClipJointsOptions = {}): ClipJointReport {
  const frameCount = Math.max(2, Math.floor(opts.frames ?? 24));
  root.updateMatrixWorld(true);
  const joints = collectTrackedJoints(root);
  const restLocal = joints.map((j) => j.quaternion.clone());
  const restPos = joints.map((j) => j.position.clone());
  const scratch = { q1: new Quaternion(), q2: new Quaternion() };
  const targets = resolveClipMeasurementTargets(joints, opts);

  const mixer = new AnimationMixer(root);
  const action = mixer.clipAction(clip);
  action.setLoop(LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  const perJoint: JointAcc[] = joints.map(() => ({ min: Infinity, max: 0, maxStep: 0, prevQ: undefined }));
  const snaps: JointFrameSnap[] = [];
  const series: ClipJointFrameSample[] = [];
  const aux: AuxClipAcc = { twist: 0, tipArc: 0, prevTip: undefined, minFoot: Infinity, maxFoot: -Infinity };

  for (let i = 0; i < frameCount; i += 1) {
    const sec = (i / (frameCount - 1)) * clip.duration;
    mixer.setTime(sec);
    root.updateMatrixWorld(true);
    snaps.push(captureJointSnap(joints));
    const frameJoints = updatePerJointAcc(joints, restLocal, perJoint);
    const fAux = updateAuxClipAcc(targets, aux, scratch);
    series.push({
      tick: Math.round(sec * 60),
      sec,
      joints: frameJoints,
      spinePelvisTwistRad: fAux.twist,
      ...(fAux.tipPos === undefined ? {} : { tipPos: fAux.tipPos }),
      ...(fAux.footMinY === undefined ? {} : { footMinY: fAux.footMinY }),
    });
  }
  mixer.stopAllAction();
  mixer.uncacheRoot(root);
  restoreJointRestPose(root, joints, restLocal, restPos);

  const summary = summarizeJointSnaps(snaps);
  return {
    clip: clip.name,
    durationSec: clip.duration,
    frameCount,
    frames: series,
    joints: buildJointStatsMap(joints, perJoint),
    maxStepDist: summary.maxDist,
    maxAngleDeltaRad: summary.maxAngle,
    seamDist: summary.seamDist,
    seamAngleRad: summary.seamAngle,
    maxSpinePelvisTwistRad: aux.twist,
    tipArcLength: aux.tipArc,
    minFootY: Number.isFinite(aux.minFoot) ? aux.minFoot : 0,
    maxFootY: Number.isFinite(aux.maxFoot) ? aux.maxFoot : 0,
  };
}
