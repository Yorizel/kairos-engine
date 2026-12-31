// kairos/cli/doctor — Fast (<2s) GPU-free single command auditing GLBs (`inspectGlb`) & scenes (`auditScene` + T480 budget).

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate } from "effect";
import { Box3, PerspectiveCamera, Scene, Vector3, type Object3D } from "three/webgpu";
import { makeLightRig } from "../client/light.ts";
import { auditScene, type SceneAuditIssue, type SceneAuditMetrics } from "../testing/scene.ts";
import { formatGlbInspection, inspectGlb } from "./inspect.ts";
import { installPeerDedupe, loadGlbHeadless } from "./_dawn.ts";

export interface DoctorReport {
  readonly ok: boolean;
  readonly summary: string;
  readonly issues: ReadonlyArray<SceneAuditIssue>;
  readonly metrics?: SceneAuditMetrics;
}

const T480_BUDGET = { maxDraws: 150, maxLights: 4, maxTextureSize: 1024 } as const;

function isObject3DLike(v: unknown): v is Object3D {
  return Predicate.isObject(v) && "isObject3D" in v && v.isObject3D === true;
}

function isSceneLike(v: unknown): v is Scene {
  return isObject3DLike(v) && "isScene" in v && v.isScene === true;
}

function isCameraLike(v: unknown): v is PerspectiveCamera {
  return isObject3DLike(v) && "isPerspectiveCamera" in v && v.isPerspectiveCamera === true;
}

async function doctorGlb(abs: string): Promise<DoctorReport> {
  const info = inspectGlb(abs);
  const glb = await loadGlbHeadless(abs);
  const modelRep = doctorModel(glb.scene);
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

function formatSummary(metrics: SceneAuditMetrics, issueCount: number): string {
  return `[kairos doctor] draws=${String(metrics.drawCalls)}/${String(T480_BUDGET.maxDraws)} pointLights=${String(metrics.pointLights)}/${String(T480_BUDGET.maxLights)} maxTex=${String(metrics.maxTextureDim)}px issues=${String(issueCount)}`;
}

function doctorModel(obj: Object3D): DoctorReport {
  const scene = new Scene();
  const rig = makeLightRig(scene);
  scene.add(obj);
  obj.updateMatrixWorld(true);
  const box = new Box3().setFromObject(obj);
  const center = box.getCenter(new Vector3());
  const radius = Math.max(0.5, box.getSize(new Vector3()).length() * 0.5);
  const camera = new PerspectiveCamera(45, 16 / 9, 0.05, 200);
  camera.position.set(center.x + radius * 2, center.y + radius, center.z + radius * 2);
  camera.lookAt(center);
  const report = auditScene(scene, camera, { focus: { x: center.x, y: center.y, z: center.z }, ignoreOccluders: [obj], budget: T480_BUDGET });
  rig.dispose();
  return { ok: report.ok, summary: formatSummary(report.metrics, report.issues.length), issues: report.issues, metrics: report.metrics };
}

async function doctorSceneFn(createScene: () => unknown): Promise<DoctorReport> {
  const built: unknown = await createScene();
  if (!Predicate.isObject(built) || !isSceneLike(built.scene) || !isCameraLike(built.camera)) {
    throw new RangeError("createScene() must return { scene, camera, focus? }");
  }
  const f = built.focus;
  const focus = Predicate.isObject(f) && typeof f.x === "number" && typeof f.y === "number" && typeof f.z === "number" ? { x: f.x, y: f.y, z: f.z } : undefined;
  const report = auditScene(built.scene, built.camera, { budget: T480_BUDGET, ...(focus === undefined ? {} : { focus }) });
  return { ok: report.ok, summary: formatSummary(report.metrics, report.issues.length), issues: report.issues, metrics: report.metrics };
}

export async function runDoctor(filePath: string): Promise<DoctorReport> {
  installPeerDedupe(filePath);
  const abs = resolve(filePath);
  if (abs.toLowerCase().endsWith(".glb")) return doctorGlb(abs);
  const mod: unknown = await import(pathToFileURL(abs).href);
  if (!Predicate.isObject(mod)) throw new RangeError(`Doctor entry "${filePath}" must export createScene() or model()`);
  if (typeof mod.createScene === "function") {
    const createScene = mod.createScene;
    return doctorSceneFn(() => createScene());
  }
  const modelFn = typeof mod.model === "function" ? mod.model : typeof mod.default === "function" ? mod.default : undefined;
  if (modelFn === undefined) throw new RangeError(`Doctor entry "${filePath}" must export createScene() or model()`);
  const obj: unknown = modelFn();
  if (!isObject3DLike(obj)) throw new RangeError("model() must return a Three.js Object3D");
  return doctorModel(obj);
}
