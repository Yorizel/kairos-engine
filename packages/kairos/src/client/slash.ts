// kairos/client/slash — Lightweight 32x4 TSL Crescent Slash VFX (165 verts / 256 tris, shared 256x256 periodic flow map, ink outline + thin additive halo + active white core inside `contains()`!).

import {
  AdditiveBlending,
  BufferGeometry,
  Color,
  DataTexture,
  DoubleSide,
  Float32BufferAttribute,
  LinearFilter,
  LinearMipMapLinearFilter,
  Mesh,
  MeshBasicNodeMaterial,
  NormalBlending,
  RepeatWrapping,
  Vector3,
  type Texture,
} from "three/webgpu";
import { abs, float, mix, sin, smoothstep, texture, uniform, uv, vec2, vec3 } from "three/tsl";

export interface SlashPalette {
  readonly edge: number;
  readonly body: number;
  readonly hot: number;
}

export interface SlashSpec {
  readonly arcRad: number;
  readonly inner: number;
  readonly outer: number;
  readonly thickness: number;
  readonly tilt: number;
  readonly bow?: number;
  /** Optional outer-lip curl accent (explicit flag; defaults to `tilt > 0`). */
  readonly accentCurl?: boolean;
}

export interface StrikeTiming {
  readonly lead: number;
  readonly active: number;
  readonly decay: number;
}

export interface StrikeWindowState {
  readonly active: boolean;
  readonly visible: boolean;
  readonly phase: number;
  readonly progress: number;
  readonly intensity: number;
}

export const DEFAULT_STRIKE_TIMING: StrikeTiming = { lead: 3, active: 1, decay: 4 };

/** Evaluates strike presentation window for relative tick `age` (0 = contact tick; total default 8 ticks = 0.133 s @ 60 Hz!). */
export function strikeWindow(age: number, t: StrikeTiming = DEFAULT_STRIKE_TIMING): StrikeWindowState {
  if (!(t.lead >= 0 && t.active > 0 && t.decay > 0 && Number.isFinite(t.lead + t.active + t.decay))) {
    throw new RangeError("StrikeTiming requires lead >= 0, active > 0, and decay > 0");
  }
  const total = t.lead + t.active + t.decay;
  return {
    active: age >= 0 && age < t.active,
    visible: age >= -t.lead && age < t.active + t.decay,
    phase: (age + t.lead) / total,
    progress: Math.max(0.01, Math.min(1, (age + t.lead + 0.25) / (t.lead + 0.25))),
    intensity: Math.max(0, Math.min(1, (t.active + t.decay - age) / t.decay, (age + t.lead + 0.5) / 2)),
  };
}

function hashCell(x: number, y: number, n: number): number {
  const v = Math.sin(((x + n) % n) * 127.1 + ((y + n) % n) * 311.7) * 43758.5453;
  return v - Math.floor(v);
}

function periodicVoronoiF1(u: number, v: number): number {
  const x = u * 8;
  const y = v * 8;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const best = { d2: 2 };
  for (let i = ix - 1; i <= ix + 1; i += 1) {
    for (let j = iy - 1; j <= iy + 1; j += 1) {
      const dx = i + hashCell(i, j, 8) - x;
      const dy = j + hashCell(j + 4, i, 8) - y;
      const d2 = dx * dx + dy * dy;
      if (d2 < best.d2) best.d2 = d2;
    }
  }
  return Math.sqrt(best.d2);
}

function periodicValueNoise(u: number, v: number, n: number): number {
  const i = Math.floor(u * n);
  const j = Math.floor(v * n);
  const a = u * n - i;
  const b = v * n - j;
  const x = a * a * (3 - 2 * a);
  const y = b * b * (3 - 2 * b);
  return (
    (hashCell(i, j, n) * (1 - x) + hashCell(i + 1, j, n) * x) * (1 - y) +
    (hashCell(i, j + 1, n) * (1 - x) + hashCell(i + 1, j + 1, n) * x) * y
  );
}

/**
 * Generates a shared 256×256 periodic flow DataTexture (R = Voronoi F1, G = 4-octave FBM, B = fine value noise).
 * Bake once during load and share across all `makeSlashMesh` instances (caller owns `flow.dispose()`).
 */
export function createSlashFlowTexture(size = 256): DataTexture {
  const dim = Math.max(32, Math.min(512, Math.floor(size)));
  const data = new Uint8Array(dim * dim * 4);
  for (let i = 0; i < dim * dim; i += 1) {
    const u = (i % dim) / dim;
    const v = Math.floor(i / dim) / dim;
    data[i * 4] = Math.min(255, Math.round(periodicVoronoiF1(u, v) * 260));
    data[i * 4 + 1] = Math.round(
      (255 * (8 * periodicValueNoise(u, v, 4) + 4 * periodicValueNoise(u, v, 8) + 2 * periodicValueNoise(u, v, 16) + periodicValueNoise(u, v, 32))) / 15,
    );
    data[i * 4 + 2] = Math.round(255 * periodicValueNoise(u, v, 32));
    data[i * 4 + 3] = 255;
  }
  const map = new DataTexture(data, dim, dim);
  map.wrapS = RepeatWrapping;
  map.wrapT = RepeatWrapping;
  map.magFilter = LinearFilter;
  map.minFilter = LinearMipMapLinearFilter;
  map.generateMipmaps = true;
  map.needsUpdate = true;
  return map;
}

function slashRadiusAt(spec: SlashSpec, u: number, v: number): number {
  const bow = spec.bow ?? 0;
  const sweep = bow > 0 ? bow * Math.sin(u * Math.PI) : bow * (1 - u);
  return spec.inner + (spec.outer - spec.inner) * (v + (1 - v) * u * u * 0.68) + sweep * v;
}

function buildCrescentGeometry(spec: SlashSpec): BufferGeometry {
  const { arcRad, inner, outer, thickness, tilt } = spec;
  if (
    !(
      arcRad > 0 &&
      arcRad <= Math.PI * 2 &&
      inner >= 0 &&
      outer > inner &&
      thickness > 0 &&
      Number.isFinite(tilt + outer + thickness + (spec.bow ?? 0)) &&
      slashRadiusAt(spec, 0, 1) > inner
    )
  ) {
    throw new RangeError("Invalid SlashSpec dimensions (require 0 < arcRad <= 2π, 0 <= inner < outer, thickness > 0)");
  }
  const segments = 32;
  const rows = 4;
  const positions: number[] = [];
  const coords: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const u = i / segments;
    const a = u * arcRad;
    for (let j = 0; j <= rows; j += 1) {
      const v = (j / rows) * 1.5 - 0.16;
      const r = slashRadiusAt(spec, u, v);
      const z = thickness * Math.sin(v * Math.PI) * Math.sin(u * Math.PI) + tilt * u;
      positions.push(-Math.sin(a) * r, Math.cos(a) * r, z);
      coords.push(u, v);
      const k = i * (rows + 1) + j;
      if (i < segments && j < rows) indices.push(k, k + 1, k + rows + 1, k + 1, k + rows + 2, k + rows + 1);
    }
  }
  const geo = new BufferGeometry();
  geo.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new Float32BufferAttribute(coords, 2));
  geo.setIndex(indices);
  return geo;
}

export interface SlashMesh {
  readonly mesh: Mesh;
  readonly controls: {
    readonly scroll: { value: number };
    readonly dissolve: { value: number };
    readonly halo: { value: number };
    readonly inkWidth: { value: number };
  };
  /** Updates slash color palette & presentation state for relative tick `age` (0 = active contact tick). */
  sample(palette: SlashPalette, age: number, timing?: StrikeTiming): void;
  /** Client visual-sector probe matching the active window (`v in [0, 1]`, excludes optical halo; sim stays authoritative!). */
  contains(worldPoint: Vector3): boolean;
  dispose(): void;
}

/**
 * Builds a 32×4 TSL crescent slash mesh (165 verts / 256 tris): dark ink outline in `NormalBlending`,
 * thin `AdditiveBlending` halo (`fog: false`), and white peak core strictly inside `contains()`.
 * Starts visible at intensity 0 so `kr.warm()` compiles its WebGPU pipeline with zero first-swing hitch!
 */
export function makeSlashMesh(spec: SlashSpec, flow: Texture): SlashMesh {
  const edge = uniform(new Color());
  const body = uniform(new Color());
  const hot = uniform(new Color());
  const phase = uniform(0);
  const active = uniform(0);
  const span = uniform(1);
  const intensity = uniform(0);
  const controls = {
    scroll: uniform(0.17),
    dissolve: uniform(1),
    halo: uniform(0.16),
    inkWidth: uniform(0.021),
  };

  const u = uv().x;
  const v = uv().y;
  const scroll = u.add(phase.mul(controls.scroll));
  const broad = texture(flow, vec2(scroll.mul(1.85).add(v.mul(0.33)), v.mul(0.67).sub(phase.mul(0.18))));
  const warp = broad.g.sub(0.5);
  const fine = texture(flow, vec2(scroll.mul(2.3).sub(v.mul(0.4)).add(warp.mul(0.21)), v.mul(2.1).add(u.mul(0.4)).add(phase.mul(0.22))));
  const cuts = texture(flow, vec2(scroll.mul(0.91), v.mul(3.6).add(warp.mul(0.51)).add(phase.mul(0.19))));
  const spur = texture(flow, vec2(scroll.mul(3.4).add(v.mul(0.26)), v.mul(0.83).sub(phase.mul(0.21))));

  const accent = spec.accentCurl ?? spec.tilt > 0;
  const tongue = broad.r.sub(0.46).mul(0.26).add(fine.g.sub(0.5).mul(0.42)).add(warp.mul(0.18)).add(fine.r.sub(0.58).mul(0.24));
  const taper = smoothstep(0.08, 1, u.div(span));
  const inside = v.sub(float(accent ? -0.046 : 0.115).add(taper.mul(0.51)).add(warp.mul(0.31)).add(fine.r.mul(0.13)));
  const outside = float(0.94).add(tongue.mul(controls.dissolve).mul(taper.oneMinus())).sub(v);
  const flecks = fine.r.sub(0.58).mul(0.64).add(broad.g.sub(0.5).mul(0.28)).sub(abs(v.sub(1.11).add(warp.mul(0.23))).mul(1.55)).sub(u.mul(0.29));
  const lace = broad.g.add(fine.r.mul(0.54)).add(broad.r.mul(0.36)).sub(1.03).sub(abs(v.sub(1.06).add(warp.mul(0.42))).mul(1.25)).sub(u.mul(0.24));
  const curl = spur.r.mul(0.61).add(broad.g.mul(0.3)).add(fine.g.mul(0.32)).sub(0.493).sub(abs(v.sub(1.145).add(warp.mul(0.26))).mul(1.39)).sub(u.mul(0.23));
  const margin = inside.min(outside).max(flecks).max(lace).max(accent ? curl : curl.sub(0.32)).min(span.sub(u).mul(1.7));

  const strokes = sin(v.mul(27).add(warp.mul(3)).add(cuts.g.mul(1.8)).add(u.mul(11)));
  const paint = smoothstep(0.55, 0.81, strokes.mul(0.5).add(0.5).mul(smoothstep(0.47, 0.7, cuts.g)));
  const streak = strokes.mul(0.058).add(cuts.r.mul(0.126)).add(warp.mul(0.1));
  const heat = abs(v.sub(0.51).add(streak).sub(u.mul(0.28))).add(u.mul(0.231)).add(paint.mul(0.29)).min(smoothstep(0.98, 1.1, v).mul(-0.39).add(0.56));
  const rim = smoothstep(0.006, controls.inkWidth, margin);
  const chroma = mix(body.mul(1.08), hot.mul(1.46), smoothstep(0.185, 0.486, heat).oneMinus());
  const core = smoothstep(0.065, 0.102, heat).oneMinus().mul(active);
  const flare = smoothstep(0, 0.15, u.mul(2).add(abs(v.sub(0.66)).mul(0.28))).oneMinus().mul(active);

  const coverage = smoothstep(-0.006, 0.005, margin);
  const haloMask = smoothstep(-0.16, 0.015, margin).mul(controls.halo);

  const mat = new MeshBasicNodeMaterial({
    alphaTest: 0.004,
    blending: NormalBlending,
    transparent: true,
    side: DoubleSide,
    depthWrite: false,
    forceSinglePass: true,
  });
  mat.colorNode = mix(edge, chroma, rim.mul(paint.mul(0.49).oneMinus())).add(vec3(4, 4, 4).mul(core)).add(vec3(1, 1, 1).mul(flare.mul(1.4)));
  mat.opacityNode = coverage.mul(intensity).mul(smoothstep(0.54, 1, u.div(span)).mul(0.95).oneMinus());

  const geo = buildCrescentGeometry(spec);
  const mesh = new Mesh(geo, mat);
  const glow = new MeshBasicNodeMaterial({
    alphaTest: 0.004,
    blending: AdditiveBlending,
    transparent: true,
    side: DoubleSide,
    depthWrite: false,
    fog: false,
    forceSinglePass: true,
  });
  glow.colorNode = hot.mul(1.5);
  glow.opacityNode = haloMask.mul(coverage.oneMinus()).mul(intensity).mul(u.oneMinus());
  const aura = new Mesh(geo, glow);
  aura.renderOrder = 2;
  mesh.add(aura);
  // Start visible with intensity 0 so kr.warm(scene, camera) compiles WebGPU pipelines up front (zero first-swing hitch!).
  mesh.visible = true;

  const local = new Vector3();
  return {
    mesh,
    controls,
    sample(palette, age, timing = DEFAULT_STRIKE_TIMING): void {
      const win = strikeWindow(age, timing);
      active.value = win.active ? 1 : 0;
      mesh.visible = win.visible;
      if (!win.visible) { intensity.value = 0; return; }
      edge.value.setHex(palette.edge);
      body.value.setHex(palette.body);
      hot.value.setHex(palette.hot);
      const total = timing.lead + timing.active + timing.decay;
      phase.value = win.active ? timing.lead / total : win.phase;
      span.value = win.progress;
      intensity.value = win.intensity;
    },
    contains(worldPoint): boolean {
      if (active.value === 0) return false;
      mesh.worldToLocal(local.copy(worldPoint));
      const a = (Math.atan2(-local.x, local.y) + Math.PI * 2) % (Math.PI * 2);
      const r = Math.hypot(local.x, local.y);
      const t = a / spec.arcRad;
      return (
        t <= span.value &&
        r >= slashRadiusAt(spec, t, 0) &&
        r <= slashRadiusAt(spec, t, 1) &&
        Math.abs(local.z - spec.tilt * t) <= spec.thickness
      );
    },
    dispose(): void {
      geo.dispose();
      mat.dispose();
      glow.dispose();
    },
  };
}
