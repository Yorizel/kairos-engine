// kairos/cli/doctor — Three-free GPU-free dispatcher auditing 3D scenes/models/GLBs AND 2D PixiJS v8 scenes (`view2d()` / `createScene2d()`) against configurable budgets.

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate } from "effect";
import { installPeerDedupe } from "./_dedupe.ts";

export interface DoctorBudget {
  readonly maxDraws?: number;
  readonly maxLights?: number;
  readonly maxTextureSize?: number;
  readonly audio?: boolean;
  readonly publicDir?: string;
}

export interface DoctorIssue {
  readonly code: string;
  readonly object: string;
  readonly message: string;
}

export interface DoctorAudioSoundMetrics {
  readonly id: string;
  readonly ok: boolean;
  readonly issues: ReadonlyArray<string>;
  readonly metrics?: {
    readonly rmsDb: number;
    readonly peakDb: number;
    readonly crest: number;
    readonly dc: number;
    readonly zcrHz: number;
    readonly bands: { readonly sub: number; readonly low: number; readonly mid: number; readonly high: number };
    readonly durationSec: number;
  };
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly summary: string;
  readonly issues: ReadonlyArray<DoctorIssue>;
  readonly metrics?: { readonly drawCalls: number; readonly pointLights?: number; readonly maxTextureDim: number };
  /** Per-sound structured audio metrics returned by `kairos doctor --audio` (includes clean sounds too!). */
  readonly sounds?: ReadonlyArray<DoctorAudioSoundMetrics>;
}

const DEFAULT_BUDGET: { readonly maxDraws: number; readonly maxLights: number; readonly maxTextureSize: number } = {
  maxDraws: 150,
  maxLights: 4,
  maxTextureSize: 1024,
};

async function doctorView2d(factory: () => unknown, budget: { readonly maxDraws: number; readonly maxTextureSize: number }): Promise<DoctorReport> {
  const { Container } = await import("pixi.js");
  const { auditScene2d } = await import("../testing/scene-2d.ts");
  const built: unknown = await factory();
  const root = built instanceof Container ? built : Predicate.isObject(built) && built.root instanceof Container ? built.root : undefined;
  if (root === undefined) throw new RangeError("view2d() / createScene2d() must return a PixiJS Container or { root }");
  const rep = auditScene2d(root, budget);
  const summary = `[kairos doctor 2d] nodes=${String(rep.metrics.nodes)} draws=${String(rep.metrics.drawEstimate)}/${String(budget.maxDraws)} maxTex=${String(rep.metrics.maxTextureDim)}/${String(budget.maxTextureSize)}px issues=${String(rep.issues.length)}`;
  return {
    ok: rep.ok,
    summary,
    issues: rep.issues,
    metrics: { drawCalls: rep.metrics.drawEstimate, maxTextureDim: rep.metrics.maxTextureDim },
  };
}

export async function runDoctor(filePath: string, budgetOpt: DoctorBudget = {}): Promise<DoctorReport> {
  installPeerDedupe(filePath);
  if (budgetOpt.audio === true) {
    const { runDoctorAudio } = await import("./_preview_sound.ts");
    return runDoctorAudio(filePath, budgetOpt.publicDir === undefined ? undefined : { publicDir: budgetOpt.publicDir });
  }
  const budget = {
    maxDraws: budgetOpt.maxDraws ?? DEFAULT_BUDGET.maxDraws,
    maxLights: budgetOpt.maxLights ?? DEFAULT_BUDGET.maxLights,
    maxTextureSize: budgetOpt.maxTextureSize ?? DEFAULT_BUDGET.maxTextureSize,
  };
  const abs = resolve(filePath);
  if (abs.toLowerCase().endsWith(".glb")) {
    const { doctorGlb3d } = await import("./_doctor_3d.ts");
    return doctorGlb3d(abs, budget);
  }
  const mod: unknown = await import(pathToFileURL(abs).href);
  if (!Predicate.isObject(mod)) throw new RangeError(`Doctor entry "${filePath}" must export createScene(), model(), or view2d()`);
  const fn2d = typeof mod.createScene2d === "function" ? mod.createScene2d : typeof mod.view2d === "function" ? mod.view2d : undefined;
  if (fn2d !== undefined) return doctorView2d(() => fn2d(), budget);
  const { doctorModule3d } = await import("./_doctor_3d.ts");
  return doctorModule3d({ ...mod }, filePath, budget);
}
