// kairos/client/light — First-party declarative 3D LightRig (sun + hemisphere + in-place fog + env + texel-snapped shadow follow).

import {
  DirectionalLight,
  Fog,
  HemisphereLight,
  type Scene,
  type Texture,
} from "three/webgpu";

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

export interface LightRigSpec {
  readonly sun: SunSpec;
  readonly sky: number;
  readonly ground: number;
  readonly hemiIntensity?: number;
  readonly fog?: FogSpec | null;
  readonly shadowReach?: number;
  readonly env?: Texture | null;
}

export interface LightRig {
  readonly sun: DirectionalLight;
  readonly hemi: HemisphereLight;
  set(spec: Partial<LightRigSpec>): void;
  follow(x: number, z: number): void;
  dispose(): void;
}

const SHADOW_MAP_SIZE = 2048;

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

export function makeLightRig(scene: Scene, initial?: Partial<LightRigSpec>): LightRig {
  const state: {
    sun: SunSpec;
    reach: number;
    focusX: number;
    focusZ: number;
    ownedFog: Fog | null;
    ownedEnv: Texture | null;
  } = {
    sun: initial?.sun ?? DEFAULT_SPEC.sun,
    reach: initial?.shadowReach ?? 35,
    focusX: 0,
    focusZ: 0,
    ownedFog: null,
    ownedEnv: null,
  };
  validateSun(state.sun);

  const sun = new DirectionalLight(state.sun.color, state.sun.intensity);
  sun.castShadow = true;
  sun.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.02;

  const hemi = new HemisphereLight(initial?.sky ?? DEFAULT_SPEC.sky, initial?.ground ?? DEFAULT_SPEC.ground, initial?.hemiIntensity ?? 0.75);
  scene.add(sun);
  scene.add(sun.target);
  scene.add(hemi);

  function updateSunTransform(): void {
    const r = Math.max(20, state.reach * 1.8);
    const cosEl = Math.cos(state.sun.elevation);
    const sinAz = Math.sin(state.sun.azimuth);
    const cosAz = Math.cos(state.sun.azimuth);
    const dx = sinAz * cosEl * r;
    const dy = Math.sin(state.sun.elevation) * r;
    const dz = cosAz * cosEl * r;
    // Snap focus in light-aligned texel increments (2 * reach / SHADOW_MAP_SIZE) so shadow edges never shimmer!
    const texel = (2 * state.reach) / SHADOW_MAP_SIZE;
    const rx = cosAz;
    const rz = -sinAz;
    const uProj = Math.round((state.focusX * rx + state.focusZ * rz) / texel) * texel;
    const vProj = Math.round((state.focusX * sinAz + state.focusZ * cosAz) / texel) * texel;
    const sx = uProj * rx + vProj * sinAz;
    const sz = uProj * rz + vProj * cosAz;
    sun.target.position.set(sx, 0, sz);
    sun.position.set(sx + dx, dy, sz + dz);
    sun.target.updateMatrixWorld();
  }

  function applyShadowReach(reach: number): void {
    if (!Number.isFinite(reach) || reach <= 0) throw new RangeError(`Invalid shadowReach: ${String(reach)}`);
    state.reach = reach;
    const cam = sun.shadow.camera;
    cam.left = -reach;
    cam.right = reach;
    cam.top = reach;
    cam.bottom = -reach;
    cam.near = 0.5;
    cam.far = Math.max(120, reach * 4.5);
    cam.updateProjectionMatrix();
  }

  function applyFog(fogSpec: FogSpec | null): void {
    if (fogSpec === null) {
      if (state.ownedFog !== null && scene.fog === state.ownedFog) scene.fog = null;
      state.ownedFog = null;
      return;
    }
    if (state.ownedFog !== null && scene.fog === state.ownedFog) {
      // Mutate in place to avoid shader cache recompilation!
      state.ownedFog.color.setHex(fogSpec.color);
      state.ownedFog.near = fogSpec.near;
      state.ownedFog.far = fogSpec.far;
      return;
    }
    const created = new Fog(fogSpec.color, fogSpec.near, fogSpec.far);
    state.ownedFog = created;
    scene.fog = created;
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
    if (spec.fog !== undefined) applyFog(spec.fog);
    if (spec.env !== undefined) {
      state.ownedEnv = spec.env;
      scene.environment = spec.env;
    }
    updateSunTransform();
  }

  applyShadowReach(state.reach);
  applySpec(initial ?? {});

  return {
    sun,
    hemi,
    set: applySpec,
    follow(x: number, z: number): void {
      if (!Number.isFinite(x) || !Number.isFinite(z)) return;
      state.focusX = x;
      state.focusZ = z;
      updateSunTransform();
    },
    dispose(): void {
      scene.remove(sun);
      scene.remove(sun.target);
      scene.remove(hemi);
      if (state.ownedFog !== null && scene.fog === state.ownedFog) scene.fog = null;
      if (state.ownedEnv !== null && scene.environment === state.ownedEnv) scene.environment = null;
      state.ownedFog = null;
      state.ownedEnv = null;
      sun.shadow.map?.dispose();
      sun.dispose();
      hemi.dispose();
    },
  };
}
