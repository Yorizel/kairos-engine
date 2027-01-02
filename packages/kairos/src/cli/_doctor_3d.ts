// Internal 3D GPU-free scene/model/GLB doctor (isolated from 2D so 2D doctor audits load 0 bytes of Three.js!).

import { Predicate } from "effect";
import { Box3, PerspectiveCamera, Scene, Vector3, type Camera, type Object3D } from "three/webgpu";
import { makeLightRig } from "../client/light.ts";
import { auditScene, type SceneAuditIssue, type SceneAuditMetrics } from "../testing/scene.ts";
import { loadGlbHeadless } from "./_glb.ts";
import { formatGlbInspection, inspectGlb } from "./inspect.ts";

export interface Doctor3dBudget {
  readonly maxDraws: number;
  readonly maxLights: number;
  readonly maxTextureSize: number;
}

export interface Doctor3dReport {
  readonly ok: boolean;
  readonly summary: string;
  readonly issues: ReadonlyArray<SceneAuditIssue>;
  readonly metrics?: SceneAuditMetrics;
}

const isObject3DLike = (v: unknown): v is Object3D => Predicate.isObject(v) && "isObject3D" in v && v.isObject3D === true;
const isSceneLike = (v: unknown): v is Scene => isObject3DLike(v) && "isScene" in v && v.isScene === true;
const isCameraLike = (v: unknown): v is Camera => isObject3DLike(v) && "isCamera" in v && v.isCamera === true;

function formatSummary3d(metrics: SceneAuditMetrics, budget: Doctor3dBudget, issueCount: number): string {
  return `[kairos doctor] draws=${String(metrics.drawCalls)}/${String(budget.maxDraws)} pointLights=${String(metrics.pointLights)}/${String(budget.maxLights)} maxTex=${String(metrics.maxTextureDim)}/${String(budget.maxTextureSize)}px issues=${String(issueCount)}`;
}

function doctorModel(obj: Object3D, budget: Doctor3dBudget): Doctor3dReport {
  const scene = new Scene();
  const rig = makeLightRig(scene);
  scene.add(obj);
  obj.updateMatrixWorld(true);
  const box = new Box3().setFromObject(obj);
  const center = box.getCenter(new Vector3());
  const radius = Math.max(0.5, box.getSize(new Vector3()).length() * 0.5);
  const near = Math.max(0.05, radius * 0.005);
  const far = Math.max(200, radius * 12);
  const camera = new PerspectiveCamera(45, 16 / 9, near, far);
  camera.position.set(center.x + radius * 2, center.y + radius, center.z + radius * 2);
  camera.lookAt(center);
  camera.updateProjectionMatrix();
  const report = auditScene(scene, camera, { focus: { x: center.x, y: center.y, z: center.z }, ignoreOccluders: [obj], budget });
  rig.dispose();
  return { ok: report.ok, summary: formatSummary3d(report.metrics, budget, report.issues.length), issues: report.issues, metrics: report.metrics };
}

export async function doctorGlb3d(abs: string, budget: Doctor3dBudget): Promise<Doctor3dReport> {
  const info = inspectGlb(abs);
  const glb = await loadGlbHeadless(abs);
  const modelRep = doctorModel(glb.scene, budget);
  const issues: SceneAuditIssue[] = [...modelRep.issues];
  if (info.triangles === 0 && info.clips.length === 0 && !issues.some((i) => i.code === "empty_geometry")) {
    issues.push({ code: "empty_geometry", object: abs, message: "GLB contains 0 triangles" });
  }
  return {
    ok: issues.length === 0,
    summary: `${formatGlbInspection(info)}\n${modelRep.summary}`,
    issues,
    ...(modelRep.metrics === undefined ? {} : { metrics: modelRep.metrics }),
  };
}

export async function doctorModule3d(mod: Record<string, unknown>, filePath: string, budget: Doctor3dBudget): Promise<Doctor3dReport> {
  if (typeof mod.createScene === "function") {
    const built: unknown = await mod.createScene();
    if (!Predicate.isObject(built) || !isSceneLike(built.scene) || !isCameraLike(built.camera)) {
      throw new RangeError("createScene() must return { scene, camera, focus? }");
    }
    const f = built.focus;
    const focus = Predicate.isObject(f) && typeof f.x === "number" && typeof f.y === "number" && typeof f.z === "number" ? { x: f.x, y: f.y, z: f.z } : undefined;
    const report = auditScene(built.scene, built.camera, { budget, ...(focus === undefined ? {} : { focus }) });
    return { ok: report.ok, summary: formatSummary3d(report.metrics, budget, report.issues.length), issues: report.issues, metrics: report.metrics };
  }
  const modelFn = typeof mod.model === "function" ? mod.model : typeof mod.default === "function" ? mod.default : undefined;
  if (modelFn === undefined) throw new RangeError(`Doctor entry "${filePath}" must export createScene(), model(), or view2d()`);
  const obj: unknown = modelFn();
  if (!isObject3DLike(obj)) throw new RangeError("model() must return a Three.js Object3D");
  return doctorModel(obj, budget);
}
