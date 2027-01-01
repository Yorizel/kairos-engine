// kairos/client/light — First-party declarative 3D LightRig: sun + hemisphere + in-place fog + optional procedural studio IBL
// (64x32 HalfFloat equirectangular DataTexture, 0 KB HDRI, auto-PMREM on first render) + texel-snapped follow(x, z) or follow(pos, up?).

import { Predicate } from "effect";
import {
  Color,
  DataTexture,
  DataUtils,
  DirectionalLight,
  EquirectangularReflectionMapping,
  Fog,
  HalfFloatType,
  HemisphereLight,
  LinearFilter,
  Quaternion,
  RGBAFormat,
  Vector3,
  type Scene,
  type Texture,
} from "three/webgpu";
import { add, reference, renderGroup, texture, vec2 } from "three/tsl";
import type { Vec3 } from "../protocol/volume.ts";

export interface SunSpec {
  readonly azimuth: number;
  readonly elevation: number;
  readonly color: number;
  readonly intensity: number;
}

export interface FogSpec {
  readonly color: number;
  readonly near: number;
  readonly far: number;
}

export interface StudioEnvSpec {
  readonly sky?: number;
  readonly ground?: number;
  readonly key?: number;
  readonly intensity?: number;
}

export interface LightRigSpec {
  readonly sun: SunSpec;
  readonly sky: number;
  readonly ground: number;
  readonly hemiIntensity?: number;
  readonly fog?: FogSpec | null;
  readonly shadowReach?: number;
  /** Uses a 4-tap fixed-offset hardware PCF shadow filter (0 sin/cos/IGN per pixel, default `true`; set `false` for Three.js 5-tap Vogel PCF). */
  readonly fastShadow?: boolean;
  /** External Texture, `true` / `StudioEnvSpec` for lightweight procedural studio IBL (0 KB HDRI), or `null` to clear. */
  readonly env?: Texture | StudioEnvSpec | boolean | null;
}

export interface LightRig {
  readonly sun: DirectionalLight;
  readonly hemi: HemisphereLight;
  set(spec: Partial<LightRigSpec>): void;
  follow(x: number, z: number): void;
  follow(pos: Vec3, up?: Vec3): void;
  dispose(): void;
}

const SHADOW_MAP_SIZE = 2048;
const ENV_W = 64;
const ENV_H = 32;

const DEFAULT_SPEC: LightRigSpec = {
  sun: { azimuth: Math.PI * 0.25, elevation: Math.PI * 0.32, color: 0xfff4e0, intensity: 2.4 },
  sky: 0x9ec5ff,
  ground: 0x4c443a,
  hemiIntensity: 0.75,
  shadowReach: 35,
};

function validateSun(s: SunSpec): void {
  if (!Number.isFinite(s.azimuth) || !Number.isFinite(s.elevation) || !Number.isFinite(s.intensity) || s.intensity < 0) {
    throw new RangeError("LightRig sun requires finite azimuth, elevation, and intensity >= 0");
  }
}

/** Builds a lightweight 64x32 HalfFloat equirectangular studio IBL DataTexture (Three.js generates PMREM automatically on first render). */
export function buildStudioEnvTexture(spec: StudioEnvSpec = {}): DataTexture {
  const sky = new Color(spec.sky ?? 0x9dc7ff);
  const ground = new Color(spec.ground ?? 0x3a342e);
  const key = new Color(spec.key ?? 0xfff2dc);
  const data = new Uint16Array(ENV_W * ENV_H * 4);
  const keyDir = new Vector3(0.55, 0.72, 0.42).normalize();
  const dir = new Vector3();

  for (let y = 0; y < ENV_H; y += 1) {
    const v = (y + 0.5) / ENV_H;
    const phi = (1 - v) * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let x = 0; x < ENV_W; x += 1) {
      const u = (x + 0.5) / ENV_W;
      // Match Three.js equirectUV (`u = atan2(z, x)/(2*PI) + 0.5`) so keyDir aligns without 180deg flip!
      const theta = (u - 0.5) * Math.PI * 2;
      dir.set(Math.cos(theta) * sinPhi, cosPhi, Math.sin(theta) * sinPhi);
      const hemiT = Math.max(0, Math.min(1, dir.y * 0.5 + 0.5));
      const specLobe = Math.pow(Math.max(0, dir.dot(keyDir)), 18) * 3.2;
      const fillLobe = Math.pow(Math.max(0, -dir.x * 0.6 + dir.y * 0.5 - dir.z * 0.6), 6) * 0.65;
      const r = ground.r + (sky.r - ground.r) * hemiT + key.r * specLobe + sky.r * fillLobe;
      const g = ground.g + (sky.g - ground.g) * hemiT + key.g * specLobe + sky.g * fillLobe;
      const b = ground.b + (sky.b - ground.b) * hemiT + key.b * specLobe + sky.b * fillLobe;
      const o = (y * ENV_W + x) * 4;
      data[o] = DataUtils.toHalfFloat(r);
      data[o + 1] = DataUtils.toHalfFloat(g);
      data[o + 2] = DataUtils.toHalfFloat(b);
      data[o + 3] = DataUtils.toHalfFloat(1);
    }
  }
  const tex = new DataTexture(data, ENV_W, ENV_H, RGBAFormat, HalfFloatType);
  tex.mapping = EquirectangularReflectionMapping;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

const isTextureLike = (v: unknown): v is Texture => Predicate.isObject(v) && "isTexture" in v && v.isTexture === true;

// Built once per light so all scene materials share the same renderGroup shadow uniforms (4 hardware-PCF compares, 0 sin/cos/IGN per pixel!).
function makeFastShadowFilter(shadow: DirectionalLight["shadow"]): NonNullable<DirectionalLight["shadow"]["filterNode"]> {
  const radius = reference("radius", "float", shadow).setGroup(renderGroup);
  const mapSize = reference("mapSize", "vec2", shadow).setGroup(renderGroup);
  return ({ depthTexture, shadowCoord }) => {
    const step = radius.div(mapSize);
    const tap = (ox: number, oy: number) =>
      texture(depthTexture, shadowCoord.xy.add(vec2(ox, oy).mul(step))).compare(shadowCoord.z);
    return add(tap(-0.5, -0.5), tap(0.5, -0.5), tap(-0.5, 0.5), tap(0.5, 0.5)).mul(0.25);
  };
}

export function makeLightRig(scene: Scene, initial?: Partial<LightRigSpec>): LightRig {
  const state: {
    sun: SunSpec;
    reach: number;
    focusX: number; focusY: number; focusZ: number;
    upX: number; upY: number; upZ: number;
    ownedFog: Fog | null;
    appliedEnv: Texture | null;
    generatedEnv: DataTexture | null;
    envKey: string;
    savedEnvIntensity: number | undefined;
  } = {
    sun: initial?.sun ?? DEFAULT_SPEC.sun,
    reach: initial?.shadowReach ?? 35,
    focusX: 0, focusY: 0, focusZ: 0,
    upX: 0, upY: 1, upZ: 0,
    ownedFog: null,
    appliedEnv: null,
    generatedEnv: null,
    envKey: "",
    savedEnvIntensity: undefined,
  };
  validateSun(state.sun);

  const sun = new DirectionalLight(state.sun.color, state.sun.intensity);
  sun.castShadow = true;
  sun.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.02;
  const fastFilter = makeFastShadowFilter(sun.shadow);
  if (initial?.fastShadow !== false) sun.shadow.filterNode = fastFilter;

  const hemi = new HemisphereLight(initial?.sky ?? DEFAULT_SPEC.sky, initial?.ground ?? DEFAULT_SPEC.ground, initial?.hemiIntensity ?? 0.75);
  scene.add(sun);
  scene.add(sun.target);
  scene.add(hemi);

  const yAxis = new Vector3(0, 1, 0);
  const tmpUp = new Vector3();
  const tmpDir = new Vector3();
  const tmpRight = new Vector3();
  const tmpLightUp = new Vector3();
  const tmpQuat = new Quaternion();

  function updateSunTransform(): void {
    const r = Math.max(20, state.reach * 1.8);
    const cosEl = Math.cos(state.sun.elevation);
    const sinAz = Math.sin(state.sun.azimuth);
    const cosAz = Math.cos(state.sun.azimuth);
    tmpDir.set(sinAz * cosEl, Math.sin(state.sun.elevation), cosAz * cosEl);
    tmpUp.set(state.upX, state.upY, state.upZ).normalize();
    if (Math.abs(tmpUp.x) > 1e-4 || Math.abs(tmpUp.z) > 1e-4 || tmpUp.y < 0.9999) {
      tmpQuat.setFromUnitVectors(yAxis, tmpUp);
      tmpDir.applyQuaternion(tmpQuat);
    }
    tmpDir.normalize();
    // Align Three.js shadow camera `up` with our snap basis (use Z fallback if dir is near ±X to avoid collinearity at 90deg!).
    const fallbackUp = Math.abs(tmpDir.x) > 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
    const refUp = Math.abs(tmpDir.dot(tmpUp)) > 0.99 ? fallbackUp : tmpUp;
    sun.shadow.camera.up.copy(refUp);
    tmpRight.crossVectors(refUp, tmpDir).normalize();
    tmpLightUp.crossVectors(tmpDir, tmpRight).normalize();
    const texel = (2 * state.reach) / SHADOW_MAP_SIZE;
    const uSnap = Math.round((state.focusX * tmpRight.x + state.focusY * tmpRight.y + state.focusZ * tmpRight.z) / texel) * texel;
    const vSnap = Math.round((state.focusX * tmpLightUp.x + state.focusY * tmpLightUp.y + state.focusZ * tmpLightUp.z) / texel) * texel;
    // Slide along lightDir (invariant for orthographic shadow projection!) so target stays on the focus plane when well-conditioned and bit-identical across sub-texel moves!
    const dProj = state.focusX * tmpDir.x + state.focusY * tmpDir.y + state.focusZ * tmpDir.z;
    const dVal =
      Math.abs(tmpDir.y) > 0.05
        ? (state.focusY - tmpRight.y * uSnap - tmpLightUp.y * vSnap) / tmpDir.y
        : Math.round(dProj / texel) * texel;
    const sx = tmpRight.x * uSnap + tmpLightUp.x * vSnap + tmpDir.x * dVal;
    const sy = tmpRight.y * uSnap + tmpLightUp.y * vSnap + tmpDir.y * dVal;
    const sz = tmpRight.z * uSnap + tmpLightUp.z * vSnap + tmpDir.z * dVal;
    sun.target.position.set(sx, sy, sz);
    sun.position.set(sx + tmpDir.x * r, sy + tmpDir.y * r, sz + tmpDir.z * r);
    sun.target.updateMatrixWorld();
  }

  function applyShadowReach(reach: number): void {
    if (!Number.isFinite(reach) || reach <= 0) throw new RangeError(`Invalid shadowReach: ${String(reach)}`);
    state.reach = reach;
    const cam = sun.shadow.camera;
    cam.left = -reach; cam.right = reach; cam.top = reach; cam.bottom = -reach;
    cam.near = 0.5; cam.far = Math.max(120, reach * 4.5);
    cam.updateProjectionMatrix();
  }

  function applyFog(fogSpec: FogSpec | null): void {
    if (fogSpec === null) {
      if (state.ownedFog !== null && scene.fog === state.ownedFog) scene.fog = null;
      state.ownedFog = null;
      return;
    }
    if (state.ownedFog !== null && scene.fog === state.ownedFog) {
      state.ownedFog.color.setHex(fogSpec.color);
      state.ownedFog.near = fogSpec.near;
      state.ownedFog.far = fogSpec.far;
      return;
    }
    const created = new Fog(fogSpec.color, fogSpec.near, fogSpec.far);
    state.ownedFog = created;
    scene.fog = created;
  }

  function restoreEnvIntensity(): void {
    if (state.savedEnvIntensity !== undefined) {
      scene.environmentIntensity = state.savedEnvIntensity;
      state.savedEnvIntensity = undefined;
    }
  }

  function disposeGeneratedEnv(): void {
    if (state.generatedEnv !== null) {
      if (scene.environment === state.generatedEnv) scene.environment = null;
      state.generatedEnv.dispose();
      state.generatedEnv = null;
      state.envKey = "";
    }
    restoreEnvIntensity();
  }

  function applyStudioEnv(cfg: StudioEnvSpec): void {
    const key = `${String(cfg.sky ?? "")}|${String(cfg.ground ?? "")}|${String(cfg.key ?? "")}`;
    if (state.generatedEnv === null || state.envKey !== key) {
      const prevSaved = state.savedEnvIntensity;
      disposeGeneratedEnv();
      state.savedEnvIntensity = prevSaved ?? scene.environmentIntensity;
      state.generatedEnv = buildStudioEnvTexture(cfg);
      state.envKey = key;
    } else if (state.savedEnvIntensity === undefined) {
      state.savedEnvIntensity = scene.environmentIntensity;
    }
    state.appliedEnv = state.generatedEnv;
    scene.environment = state.generatedEnv;
    scene.environmentIntensity = cfg.intensity ?? 0.55;
  }

  function applyEnv(env: LightRigSpec["env"]): void {
    if (env === undefined) return;
    if (env === null || env === false) {
      disposeGeneratedEnv();
      if (state.appliedEnv !== null && scene.environment === state.appliedEnv) scene.environment = null;
      state.appliedEnv = null;
      return;
    }
    if (isTextureLike(env)) {
      disposeGeneratedEnv();
      state.appliedEnv = env;
      scene.environment = env;
      return;
    }
    applyStudioEnv(env === true ? {} : env);
  }

  function applySpec(spec: Partial<LightRigSpec>): void {
    if (spec.sun !== undefined) {
      validateSun(spec.sun);
      state.sun = spec.sun;
      sun.color.setHex(spec.sun.color);
      sun.intensity = spec.sun.intensity;
    }
    if (spec.sky !== undefined) hemi.color.setHex(spec.sky);
    if (spec.ground !== undefined) hemi.groundColor.setHex(spec.ground);
    if (spec.hemiIntensity !== undefined) {
      if (!Number.isFinite(spec.hemiIntensity) || spec.hemiIntensity < 0) throw new RangeError(`Invalid hemiIntensity: ${String(spec.hemiIntensity)}`);
      hemi.intensity = spec.hemiIntensity;
    }
    if (spec.shadowReach !== undefined) applyShadowReach(spec.shadowReach);
    if (spec.fastShadow !== undefined) sun.shadow.filterNode = spec.fastShadow ? fastFilter : null;
    if (spec.fog !== undefined) applyFog(spec.fog);
    applyEnv(spec.env);
    updateSunTransform();
  }

  applyShadowReach(state.reach);
  applySpec(initial ?? {});

  function follow(a: number | Vec3, b?: number | Vec3): void {
    if (typeof a === "number") {
      if (typeof b !== "number" || !Number.isFinite(a) || !Number.isFinite(b)) return;
      state.focusX = a; state.focusY = 0; state.focusZ = b;
      state.upX = 0; state.upY = 1; state.upZ = 0;
    } else {
      if (!Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)) return;
      state.focusX = a.x; state.focusY = a.y; state.focusZ = a.z;
      if (b !== undefined && typeof b !== "number" && Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.z)) {
        const len = Math.hypot(b.x, b.y, b.z);
        if (len > 1e-5) { state.upX = b.x / len; state.upY = b.y / len; state.upZ = b.z / len; }
      } else {
        state.upX = 0; state.upY = 1; state.upZ = 0;
      }
    }
    updateSunTransform();
  }

  return {
    sun,
    hemi,
    set: applySpec,
    follow,
    dispose(): void {
      scene.remove(sun);
      scene.remove(sun.target);
      scene.remove(hemi);
      if (state.ownedFog !== null && scene.fog === state.ownedFog) scene.fog = null;
      disposeGeneratedEnv();
      if (state.appliedEnv !== null && scene.environment === state.appliedEnv) scene.environment = null;
      state.ownedFog = null;
      state.appliedEnv = null;
      sun.shadow.map?.dispose();
      sun.dispose();
      hemi.dispose();
    },
  };
}
