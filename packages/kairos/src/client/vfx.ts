// kairos/client/vfx — First-party declarative GPU VFX pool (burst with cone/velocity-aligned stretch/relative floor/per-instance opacity,
// mesh with yaw-composed tilt/hold/align:normal, light, trails, age+strength-fading ribbon trails, custom shapes, warm).

import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  CircleGeometry,
  Color,
  CylinderGeometry,
  DoubleSide,
  DynamicDrawUsage,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  NormalBlending,
  PlaneGeometry,
  PointLight,
  Quaternion,
  RingGeometry,
  Vector3,
  type Material,
  type PerspectiveCamera,
  type Scene,
  type Texture,
  type WebGPURenderer,
} from "three/webgpu";
import { attribute, float, instancedBufferAttribute, uv } from "three/tsl";
import type { EntityId } from "../protocol/ids.ts";
import type { Vec3 } from "../protocol/volume.ts";
import { Transform, type AnyComponentDef } from "../sim/columns.ts";
import type { World } from "../sim/world.ts";

export type VfxCurve = readonly [from: number, to: number];
export type VfxBuiltInGeo = "disc" | "ring" | "arc" | "tube";
export type VfxMeshGeo = VfxBuiltInGeo | (string & {});
export type VfxBlend = "additive" | "normal";

interface VfxLook {
  readonly color: number | "tint";
  readonly tex?: string;
  readonly blend?: VfxBlend;
  readonly intensity?: number;
  readonly opacity?: VfxCurve;
  readonly yOffset?: number;
  readonly life: number;
}

export type VfxOp =
  | (VfxLook & {
      readonly kind: "burst";
      readonly count: number;
      readonly speed: number;
      readonly size: VfxCurve;
      readonly up?: number;
      readonly gravity?: number;
      readonly drag?: number;
      readonly cone?: number;
      readonly stretch?: number;
      /** Ground bounce offset relative to spawn Y (e.g., 0 bounces at spawn height, -1 bounces 1m below spawn). */
      readonly floor?: number;
    })
  | (VfxLook & {
      readonly kind: "mesh";
      readonly geo: VfxMeshGeo;
      readonly radius: number;
      readonly grow: VfxCurve;
      readonly height?: VfxCurve;
      readonly spin?: number;
      readonly tilt?: number;
      readonly hold?: number;
      readonly align?: "up" | "normal";
    })
  | {
      readonly kind: "light";
      readonly color: number | "tint";
      readonly intensity: number;
      readonly range: number;
      readonly yOffset?: number;
      readonly life: number;
    };

export interface VfxAt {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw?: number;
  readonly tint?: number;
  readonly normal?: Vec3;
}

export interface VfxTrailRule {
  readonly tag?: string;
  readonly component?: AnyComponentDef;
  readonly everySec: number;
  readonly yOffset?: number;
  readonly ops: ReadonlyArray<VfxOp>;
  readonly tint?: number | ((world: World, entity: EntityId) => number);
}

export interface VfxRibbonSpec {
  readonly life: number;
  readonly minStep?: number;
  readonly maxPoints?: number;
  readonly color: number;
  readonly intensity?: number;
  readonly blend?: VfxBlend;
  readonly material?: Material;
}

export interface VfxRibbon {
  step(a: Vec3, b: Vec3, strength: number, dtSec: number): void;
  clear(): void;
  dispose(): void;
  readonly pointCount: number;
}

export interface VfxOptions {
  readonly scene: Scene;
  readonly textures?: Readonly<Record<string, Texture>>;
  readonly shapes?: Readonly<Record<string, BufferGeometry>>;
  readonly capacityPerBatch?: number;
  /** Fixed PointLight pool size (default 2 for Intel UHD 620 / low-end GPU efficiency). */
  readonly maxLights?: number;
  readonly seed?: number;
}

export interface VfxSystem {
  play(ops: ReadonlyArray<VfxOp>, at: VfxAt): void;
  step(dtSec: number, camera: PerspectiveCamera): void;
  stepTrails(world: World, dtSec: number, rules: ReadonlyArray<VfxTrailRule>): void;
  ribbon(spec: VfxRibbonSpec): VfxRibbon;
  warm(renderer: WebGPURenderer, scene: Scene, camera: PerspectiveCamera, tables: ReadonlyArray<ReadonlyArray<VfxOp>>): Promise<void>;
  readonly live: number;
  clear(): void;
  dispose(): void;
}

interface Particle {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  readonly yaw: number; spinAngle: number; age: number; life: number;
  readonly r: number; readonly g: number; readonly b: number;
  readonly s0: number; readonly s1: number;
  readonly h0: number; readonly h1: number;
  readonly a0: number; readonly a1: number;
  readonly spin: number; readonly tilt: number; readonly hold: number;
  readonly gravity: number; readonly drag: number;
  readonly stretch: number; readonly floor: number | undefined;
  readonly nx: number; readonly ny: number; readonly nz: number;
  readonly alignNormal: boolean; readonly billboard: boolean;
}

interface VfxBatch {
  readonly mesh: InstancedMesh;
  readonly material: MeshBasicNodeMaterial;
  readonly geometry: BufferGeometry;
  readonly ownedGeo: boolean;
  readonly opacityAttr: InstancedBufferAttribute;
  readonly blend: VfxBlend;
  readonly live: Particle[];
}

interface LightSlot {
  readonly light: PointLight;
  age: number; life: number; peak: number;
}

interface VfxScratch {
  readonly m: Matrix4;
  readonly q: Quaternion;
  readonly q2: Quaternion;
  readonly pos: Vector3;
  readonly scl: Vector3;
  readonly v1: Vector3;
  readonly v2: Vector3;
  readonly col: Color;
}

const DEFAULT_LIGHT_COUNT = 2;
const X_AXIS = new Vector3(1, 0, 0);
const Y_AXIS = new Vector3(0, 1, 0);
const Z_AXIS = new Vector3(0, 0, 1);

function makeUnitGeometry(geo: string, shapes: Readonly<Record<string, BufferGeometry>>): { readonly geometry: BufferGeometry; readonly owned: boolean } {
  const custom = shapes[geo];
  if (custom !== undefined) return { geometry: custom, owned: false };
  switch (geo) {
    case "quad": return { geometry: new PlaneGeometry(1, 1), owned: true };
    case "disc": return { geometry: new CircleGeometry(1, 32).rotateX(-Math.PI / 2), owned: true };
    case "ring": return { geometry: new RingGeometry(0.72, 1, 40).rotateX(-Math.PI / 2), owned: true };
    case "arc": return { geometry: new RingGeometry(0.44, 1, 28, 1, -Math.PI * 0.55, Math.PI * 1.1).rotateX(-Math.PI / 2).rotateY(-Math.PI / 2), owned: true };
    case "tube": return { geometry: new CylinderGeometry(0.7, 1, 1, 16, 1, true).translate(0, 0.5, 0), owned: true };
    default: throw new RangeError(`Unknown VFX geometry "${geo}"`);
  }
}

function assertPositiveFinite(val: number, label: string): void {
  if (!Number.isFinite(val) || val <= 0) throw new RangeError(`Invalid VFX ${label}: ${String(val)}`);
}

function assertFinite(val: number | undefined, label: string): void {
  if (val !== undefined && !Number.isFinite(val)) throw new RangeError(`Non-finite VFX ${label}: ${String(val)}`);
}

function assertCurve(curve: VfxCurve | undefined, label: string): void {
  if (curve === undefined) return;
  if (!Number.isFinite(curve[0]) || !Number.isFinite(curve[1])) throw new RangeError(`Non-finite VFX ${label} curve`);
}

function validateVfxLook(op: VfxLook, textures: Readonly<Record<string, Texture>>): void {
  if (op.tex !== undefined && !Object.hasOwn(textures, op.tex)) throw new RangeError(`Unknown VFX texture "${op.tex}"`);
  if (op.intensity !== undefined) assertPositiveFinite(op.intensity, "intensity");
  assertCurve(op.opacity, "opacity");
  assertFinite(op.yOffset, "yOffset");
}

function validateVfxOp(op: VfxOp, textures: Readonly<Record<string, Texture>>, shapes: Readonly<Record<string, BufferGeometry>>): void {
  assertPositiveFinite(op.life, "life");
  if (op.kind === "light") {
    assertFinite(op.intensity, "light.intensity");
    assertFinite(op.range, "light.range");
    assertFinite(op.yOffset, "light.yOffset");
    if (op.intensity < 0 || op.range < 0) throw new RangeError("VFX light intensity and range must be >= 0");
    return;
  }
  validateVfxLook(op, textures);
  if (op.kind === "mesh") {
    if (!["disc", "ring", "arc", "tube"].includes(op.geo) && !Object.hasOwn(shapes, op.geo)) {
      throw new RangeError(`Unknown VFX shape "${op.geo}"`);
    }
    assertPositiveFinite(op.radius, "mesh.radius");
    assertCurve(op.grow, "mesh.grow");
    assertCurve(op.height, "mesh.height");
    assertFinite(op.spin, "mesh.spin");
    assertFinite(op.tilt, "mesh.tilt");
    assertFinite(op.hold, "mesh.hold");
    return;
  }
  if (!Number.isInteger(op.count) || op.count < 0) throw new RangeError(`Invalid VFX burst count: ${String(op.count)}`);
  assertFinite(op.speed, "burst.speed");
  assertCurve(op.size, "burst.size");
  assertFinite(op.up, "burst.up");
  assertFinite(op.gravity, "burst.gravity");
  assertFinite(op.drag, "burst.drag");
  assertFinite(op.cone, "burst.cone");
  assertFinite(op.stretch, "burst.stretch");
  assertFinite(op.floor, "burst.floor");
}

function computeConeVelocity(normal: Vec3 | undefined, cone: number, spd: number, rnd: () => number, sc: VfxScratch): { readonly vx: number; readonly vy: number; readonly vz: number } {
  const dir = sc.v1.set(normal?.x ?? 0, normal?.y ?? 1, normal?.z ?? 0);
  if (dir.lengthSq() < 1e-8) dir.set(0, 1, 0);
  else dir.normalize();
  const cosMax = Math.cos(Math.max(0, Math.min(Math.PI, cone)));
  const cosTheta = cosMax + (1 - cosMax) * rnd();
  const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
  const phi = rnd() * Math.PI * 2;
  sc.v2.set(Math.cos(phi) * sinTheta, cosTheta, Math.sin(phi) * sinTheta);
  sc.q.setFromUnitVectors(Y_AXIS, dir);
  sc.v2.applyQuaternion(sc.q).multiplyScalar(spd);
  return { vx: sc.v2.x, vy: sc.v2.y, vz: sc.v2.z };
}

function orientParticle(p: Particle, s: number, t: number, camera: PerspectiveCamera, sc: VfxScratch): void {
  if (p.billboard) {
    sc.q.copy(camera.quaternion);
    if (p.stretch > 0) {
      // Rotate billboard around camera view Z to align +Y stretch axis with screen-space velocity!
      sc.v1.set(p.vx, p.vy, p.vz).applyQuaternion(sc.q2.copy(camera.quaternion).invert());
      const screenSpd = Math.hypot(sc.v1.x, sc.v1.y);
      if (screenSpd > 1e-5) {
        const ang = Math.atan2(sc.v1.y, sc.v1.x) - Math.PI / 2;
        sc.q.multiply(sc.q2.setFromAxisAngle(Z_AXIS, ang));
      }
      sc.scl.set(s, s * (1 + screenSpd * p.stretch * 0.15), s);
    } else {
      sc.scl.setScalar(s);
    }
    return;
  }
  // Compose Ry(yaw) * Rx(tilt) * Ry(spinAngle) so tilt always aligns with facing yaw!
  sc.q.setFromAxisAngle(Y_AXIS, p.yaw);
  if (p.tilt !== 0) sc.q.multiply(sc.q2.setFromAxisAngle(X_AXIS, p.tilt));
  if (p.spinAngle !== 0) sc.q.multiply(sc.q2.setFromAxisAngle(Y_AXIS, p.spinAngle));
  if (p.alignNormal) {
    sc.v1.set(p.nx, p.ny, p.nz);
    if (sc.v1.lengthSq() > 1e-8) {
      sc.q2.setFromUnitVectors(Y_AXIS, sc.v1.normalize());
      sc.q.premultiply(sc.q2);
    }
  }
  sc.scl.set(s, p.h0 + (p.h1 - p.h0) * t, s);
}

function stepBatch(batch: VfxBatch, dt: number, camera: PerspectiveCamera, sc: VfxScratch): void {
  const { mesh, live, opacityAttr } = batch;
  const cursor = { write: 0 };
  for (const p of live) {
    p.age += dt;
    if (p.age >= p.life) continue;
    const k = Math.exp(-p.drag * dt);
    const t = p.age / p.life;
    const s = p.s0 + (p.s1 - p.s0) * t;
    const fadeT = p.hold > 0 ? Math.max(0, (t - p.hold) / Math.max(1e-4, 1 - p.hold)) : t;
    const alpha = Math.max(0, Math.min(1, p.a0 + (p.a1 - p.a0) * fadeT));
    p.vx *= k;
    p.vz *= k;
    p.vy = p.vy * k - p.gravity * dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.z += p.vz * dt;
    if (p.floor !== undefined && p.y < p.floor) {
      p.y = p.floor;
      p.vy = Math.abs(p.vy) * 0.45;
      p.vx *= 0.7;
      p.vz *= 0.7;
    }
    p.spinAngle += p.spin * dt;
    orientParticle(p, s, t, camera, sc);
    mesh.setMatrixAt(cursor.write, sc.m.compose(sc.pos.set(p.x, p.y, p.z), sc.q, sc.scl));
    mesh.setColorAt(cursor.write, sc.col.setRGB(p.r, p.g, p.b));
    opacityAttr.setX(cursor.write, alpha);
    live[cursor.write] = p;
    cursor.write += 1;
  }
  live.length = cursor.write;
  mesh.count = cursor.write;
  if (cursor.write > 0) {
    mesh.instanceMatrix.clearUpdateRanges();
    mesh.instanceMatrix.addUpdateRange(0, cursor.write * 16);
    mesh.instanceMatrix.needsUpdate = true;
    opacityAttr.clearUpdateRanges();
    opacityAttr.addUpdateRange(0, cursor.write);
    opacityAttr.needsUpdate = true;
    if (mesh.instanceColor !== null) {
      mesh.instanceColor.clearUpdateRanges();
      mesh.instanceColor.addUpdateRange(0, cursor.write * 3);
      mesh.instanceColor.needsUpdate = true;
    }
  }
}

interface RibbonSample {
  ax: number; ay: number; az: number;
  bx: number; by: number; bz: number;
  strength: number;
  age: number;
}

function makeRibbon(scene: Scene, spec: VfxRibbonSpec, onDispose: (r: VfxRibbon) => void): VfxRibbon {
  assertPositiveFinite(spec.life, "ribbon.life");
  const maxPts = Math.max(4, Math.floor(spec.maxPoints ?? 48));
  const minStepSq = (spec.minStep ?? 0.08) ** 2;
  const positions = new Float32Array(maxPts * 2 * 3);
  const uvs = new Float32Array(maxPts * 2 * 2);
  const strengths = new Float32Array(maxPts * 2);
  const indices = new Uint16Array((maxPts - 1) * 6);
  for (let i = 0; i < maxPts - 1; i += 1) {
    const v = i * 2;
    const o = i * 6;
    indices[o] = v; indices[o + 1] = v + 1; indices[o + 2] = v + 2;
    indices[o + 3] = v + 1; indices[o + 4] = v + 3; indices[o + 5] = v + 2;
  }
  const geo = new BufferGeometry();
  const posAttr = new BufferAttribute(positions, 3);
  posAttr.setUsage(DynamicDrawUsage);
  const uvAttr = new BufferAttribute(uvs, 2);
  uvAttr.setUsage(DynamicDrawUsage);
  const strAttr = new BufferAttribute(strengths, 1);
  strAttr.setUsage(DynamicDrawUsage);
  geo.setAttribute("position", posAttr);
  geo.setAttribute("uv", uvAttr);
  geo.setAttribute("aStrength", strAttr);
  geo.setIndex(new BufferAttribute(indices, 1));
  geo.setDrawRange(0, 0);

  const ownedMat = spec.material === undefined;
  const col = new Color(spec.color).multiplyScalar(spec.intensity ?? 1);
  const mat: Material = spec.material ?? (() => {
    const m = new MeshBasicNodeMaterial({
      color: col,
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      blending: spec.blend === "normal" ? NormalBlending : AdditiveBlending,
    });
    // Fade smoothly by age (1 - uv.x) * per-sample strength!
    m.opacityNode = float(1).sub(uv().x).mul(attribute("aStrength")).clamp(0, 1);
    return m;
  })();
  const mesh = new Mesh(geo, mat);
  mesh.frustumCulled = false;
  scene.add(mesh);

  const samples: RibbonSample[] = [];
  function syncGeo(): void {
    const n = samples.length;
    if (n < 2) { geo.setDrawRange(0, 0); return; }
    for (let i = 0; i < n; i += 1) {
      const s = samples[i];
      if (s === undefined) continue;
      const pOff = i * 6;
      positions[pOff] = s.ax; positions[pOff + 1] = s.ay; positions[pOff + 2] = s.az;
      positions[pOff + 3] = s.bx; positions[pOff + 4] = s.by; positions[pOff + 5] = s.bz;
      const u = Math.min(1, s.age / spec.life);
      const uvOff = i * 4;
      uvs[uvOff] = u; uvs[uvOff + 1] = 0;
      uvs[uvOff + 2] = u; uvs[uvOff + 3] = 1;
      strengths[i * 2] = s.strength;
      strengths[i * 2 + 1] = s.strength;
    }
    posAttr.needsUpdate = true;
    uvAttr.needsUpdate = true;
    strAttr.needsUpdate = true;
    geo.setDrawRange(0, (n - 1) * 6);
  }

  const handle: VfxRibbon = {
    get pointCount(): number { return samples.length; },
    step(a, b, strength, dtSec): void {
      const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
      const cursor = { write: 0 };
      for (const s of samples) {
        s.age += dt;
        if (s.age < spec.life) { samples[cursor.write] = s; cursor.write += 1; }
      }
      samples.length = cursor.write;
      const clampedStr = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 0;
      if (clampedStr > 0.01) {
        const last = samples[samples.length - 1];
        const mx = (a.x + b.x) * 0.5;
        const my = (a.y + b.y) * 0.5;
        const mz = (a.z + b.z) * 0.5;
        const movedSq = last === undefined ? Infinity : ((last.ax + last.bx) * 0.5 - mx) ** 2 + ((last.ay + last.by) * 0.5 - my) ** 2 + ((last.az + last.bz) * 0.5 - mz) ** 2;
        if (movedSq >= minStepSq) {
          if (samples.length >= maxPts) samples.shift();
          samples.push({ ax: a.x, ay: a.y, az: a.z, bx: b.x, by: b.y, bz: b.z, strength: clampedStr, age: 0 });
        }
      }
      syncGeo();
    },
    clear(): void { samples.length = 0; geo.setDrawRange(0, 0); },
    dispose(): void {
      onDispose(handle);
      scene.remove(mesh);
      geo.dispose();
      if (ownedMat) mat.dispose();
    },
  };
  return handle;
}

export function makeVfx(options: VfxOptions): VfxSystem {
  const cap = options.capacityPerBatch ?? 256;
  if (!Number.isInteger(cap) || cap <= 0) throw new RangeError(`Invalid VFX capacityPerBatch: ${String(cap)}`);
  const textures = options.textures ?? {};
  const shapes = options.shapes ?? {};
  const batches = new Map<string, VfxBatch>();
  const ribbons = new Set<VfxRibbon>();
  const trailTimers = new WeakMap<VfxTrailRule, Map<EntityId, number>>();
  const lightCount = options.maxLights ?? DEFAULT_LIGHT_COUNT;
  if (!Number.isInteger(lightCount) || lightCount < 0) throw new RangeError(`Invalid VFX maxLights: ${String(lightCount)}`);
  const lights: LightSlot[] = Array.from({ length: lightCount }, () => {
    const light = new PointLight(0xffffff, 0, 14);
    options.scene.add(light);
    return { light, age: 1, life: 1, peak: 0 };
  });
  const state = { lightCursor: 0, seed: (options.seed ?? 1) >>> 0 };
  const rnd = (): number => {
    state.seed = (Math.imul(state.seed, 1664525) + 1013904223) >>> 0;
    return state.seed / 0xffff_ffff;
  };
  const sc: VfxScratch = {
    m: new Matrix4(), q: new Quaternion(), q2: new Quaternion(),
    pos: new Vector3(), scl: new Vector3(), v1: new Vector3(), v2: new Vector3(), col: new Color(),
  };

  function batchFor(geo: string, tex: string | undefined, blend: VfxBlend): VfxBatch {
    const key = `${geo}|${tex ?? ""}|${blend}`;
    const existing = batches.get(key);
    if (existing !== undefined) return existing;
    const map = tex === undefined ? undefined : textures[tex];
    const isNormal = blend === "normal";
    const opacityAttr = new InstancedBufferAttribute(new Float32Array(cap), 1);
    opacityAttr.setUsage(DynamicDrawUsage);
    const material = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      fog: isNormal,
      blending: isNormal ? NormalBlending : AdditiveBlending,
      ...(map === undefined ? {} : { map }),
    });
    material.opacityNode = instancedBufferAttribute(opacityAttr);
    const { geometry, owned } = makeUnitGeometry(geo, shapes);
    const mesh = new InstancedMesh(geometry, material, cap);
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.setColorAt(0, sc.col.set(0));
    mesh.count = 0;
    mesh.frustumCulled = false;
    options.scene.add(mesh);
    const created: VfxBatch = { mesh, material, geometry, ownedGeo: owned, opacityAttr, blend, live: [] };
    batches.set(key, created);
    return created;
  }

  function pushParticle(batch: VfxBatch, p: Omit<Particle, "r" | "g" | "b" | "age">, colorHex: number, intensity: number): void {
    if (batch.live.length >= cap) batch.live.shift();
    sc.col.setHex(colorHex);
    batch.live.push({ ...p, r: sc.col.r * intensity, g: sc.col.g * intensity, b: sc.col.b * intensity, age: 0 });
  }

  function emitBurst(op: Extract<VfxOp, { readonly kind: "burst" }>, at: VfxAt, color: number): void {
    const batch = batchFor("quad", op.tex, op.blend ?? "additive");
    const count = Math.max(0, Math.floor(op.count));
    const intensity = op.intensity ?? 1;
    const py = at.y + (op.yOffset ?? 0);
    const a0 = op.opacity?.[0] ?? (op.blend === "normal" ? 0.85 : 1);
    const a1 = op.opacity?.[1] ?? 0;
    const absFloor = op.floor === undefined ? undefined : py + op.floor;
    for (let i = 0; i < count; i += 1) {
      const spd = op.speed * (0.45 + rnd() * 0.8);
      const vel =
        op.cone !== undefined
          ? computeConeVelocity(at.normal, op.cone, spd, rnd, sc)
          : (() => {
              const angle = rnd() * Math.PI * 2;
              return { vx: Math.cos(angle) * spd, vy: (op.up ?? 0) * (0.5 + rnd()), vz: Math.sin(angle) * spd };
            })();
      pushParticle(
        batch,
        {
          x: at.x, y: py, z: at.z, vx: vel.vx, vy: vel.vy, vz: vel.vz, yaw: 0, spinAngle: 0,
          life: op.life * (0.7 + rnd() * 0.6), s0: op.size[0], s1: op.size[1], h0: 1, h1: 1, a0, a1,
          spin: 0, tilt: 0, hold: 0, gravity: op.gravity ?? 0, drag: op.drag ?? 0,
          stretch: op.stretch ?? 0, floor: absFloor, nx: 0, ny: 1, nz: 0, alignNormal: false, billboard: true,
        },
        color,
        intensity,
      );
    }
  }

  function emitMesh(op: Extract<VfxOp, { readonly kind: "mesh" }>, at: VfxAt, color: number): void {
    const a0 = op.opacity?.[0] ?? (op.blend === "normal" ? 0.85 : 1);
    const a1 = op.opacity?.[1] ?? 0;
    const h = op.height ?? [1, 1];
    const n = at.normal ?? { x: 0, y: 1, z: 0 };
    pushParticle(
      batchFor(op.geo, op.tex, op.blend ?? "additive"),
      {
        x: at.x, y: at.y + (op.yOffset ?? 0), z: at.z, vx: 0, vy: 0, vz: 0, yaw: at.yaw ?? 0, spinAngle: 0,
        life: op.life, s0: op.grow[0] * op.radius, s1: op.grow[1] * op.radius,
        h0: h[0], h1: h[1], a0, a1, spin: op.spin ?? 0, tilt: op.tilt ?? 0,
        hold: Math.max(0, Math.min(0.95, op.hold ?? 0)), gravity: 0, drag: 0, stretch: 0, floor: undefined,
        nx: n.x, ny: n.y, nz: n.z, alignNormal: op.align === "normal", billboard: false,
      },
      color,
      op.intensity ?? 1,
    );
  }

  function emitOneOp(op: VfxOp, at: VfxAt): void {
    const color = op.color === "tint" ? (at.tint ?? 0xffffff) : op.color;
    if (op.kind === "light") {
      if (lights.length === 0) return;
      const slot = lights[state.lightCursor % lights.length];
      state.lightCursor = (state.lightCursor + 1) % lights.length;
      if (slot === undefined) return;
      slot.light.position.set(at.x, at.y + (op.yOffset ?? 0.6), at.z);
      slot.light.color.setHex(color);
      slot.light.distance = op.range;
      slot.peak = op.intensity;
      slot.life = op.life;
      slot.age = 0;
      return;
    }
    if (op.kind === "mesh") emitMesh(op, at, color);
    else emitBurst(op, at, color);
  }

  function playOps(ops: ReadonlyArray<VfxOp>, at: VfxAt): void {
    if (!Number.isFinite(at.x) || !Number.isFinite(at.y) || !Number.isFinite(at.z)) throw new RangeError("VfxAt position must be finite");
    if (at.yaw !== undefined && !Number.isFinite(at.yaw)) throw new RangeError("VfxAt yaw must be finite");
    for (const op of ops) validateVfxOp(op, textures, shapes);
    for (const op of ops) emitOneOp(op, at);
  }

  function stepOneTrailRule(
    world: World,
    dt: number,
    rule: VfxTrailRule,
    cols: { readonly x: ReturnType<World["read"]>; readonly y: ReturnType<World["read"]>; readonly z: ReturnType<World["read"]>; readonly yaw: ReturnType<World["read"]> },
  ): void {
    assertPositiveFinite(rule.everySec, "trail everySec");
    assertFinite(rule.yOffset, "trail yOffset");
    const existingMap = trailTimers.get(rule);
    const perEntity = existingMap ?? new Map<EntityId, number>();
    if (existingMap === undefined) trailTimers.set(rule, perEntity);
    const activeEntities = new Set<EntityId>();
    const q = world.query({ all: rule.component === undefined ? [Transform] : [Transform, rule.component] });
    for (let i = 0; i < q.count; i += 1) {
      const ent = q.entityAt(i);
      if (rule.tag !== undefined && !world.tags.has(ent, rule.tag)) continue;
      activeEntities.add(ent);
      const next = (perEntity.get(ent) ?? 0) + dt;
      const fires = Math.min(8, Math.floor(next / rule.everySec));
      if (fires === 0) { perEntity.set(ent, next); continue; }
      perEntity.set(ent, next - Math.floor(next / rule.everySec) * rule.everySec);
      const s = q.slotAt(i);
      const tint = typeof rule.tint === "function" ? rule.tint(world, ent) : (rule.tint ?? 0xffffff);
      const at = { x: cols.x.get(s), y: cols.y.get(s) + (rule.yOffset ?? 0), z: cols.z.get(s), yaw: cols.yaw.get(s), tint };
      for (let f = 0; f < fires; f += 1) playOps(rule.ops, at);
    }
    for (const ent of Array.from(perEntity.keys())) {
      if (!activeEntities.has(ent)) perEntity.delete(ent);
    }
  }

  return {
    play: playOps,
    step(dtSec, camera): void {
      const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
      for (const batch of batches.values()) stepBatch(batch, dt, camera, sc);
      for (const slot of lights) {
        slot.age += dt;
        slot.light.intensity = slot.peak * Math.max(0, 1 - slot.age / slot.life);
      }
    },
    stepTrails(world, dtSec, rules): void {
      const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
      if (dt <= 0 || rules.length === 0) return;
      const cols = { x: world.read(Transform.fields.x), y: world.read(Transform.fields.y), z: world.read(Transform.fields.z), yaw: world.read(Transform.fields.yaw) };
      for (const rule of rules) stepOneTrailRule(world, dt, rule, cols);
    },
    ribbon(spec): VfxRibbon {
      const r = makeRibbon(options.scene, spec, (dropped) => { ribbons.delete(dropped); });
      ribbons.add(r);
      return r;
    },
    async warm(renderer, scene, camera, tables): Promise<void> {
      for (const ops of tables) {
        for (const op of ops) {
          validateVfxOp(op, textures, shapes);
          if (op.kind === "burst") batchFor("quad", op.tex, op.blend ?? "additive");
          else if (op.kind === "mesh") batchFor(op.geo, op.tex, op.blend ?? "additive");
        }
      }
      if (typeof renderer.compileAsync === "function") await renderer.compileAsync(scene, camera);
    },
    get live(): number {
      return Array.from(batches.values()).reduce((sum, b) => sum + b.live.length, 0);
    },
    clear(): void {
      for (const batch of batches.values()) { batch.live.length = 0; batch.mesh.count = 0; }
      for (const r of ribbons) r.clear();
      for (const slot of lights) { slot.peak = 0; slot.light.intensity = 0; }
    },
    dispose(): void {
      this.clear();
      for (const batch of batches.values()) {
        options.scene.remove(batch.mesh);
        if (batch.ownedGeo) batch.geometry.dispose();
        batch.material.dispose();
        batch.mesh.dispose();
      }
      batches.clear();
      for (const r of Array.from(ribbons)) r.dispose();
      ribbons.clear();
      for (const slot of lights) options.scene.remove(slot.light);
    },
  };
}
