// kairos/client/vfx — First-party declarative GPU VFX pool (3 agnostic ops: burst | mesh | light + continuous trail table).
// Supports blend ("additive" | "normal"), HDR intensity (> 1.0), yOffset, 1 InstancedMesh per (geo, tex, blend) + 4 fixed PointLights.

import {
  AdditiveBlending,
  CircleGeometry,
  Color,
  CylinderGeometry,
  DoubleSide,
  DynamicDrawUsage,
  Euler,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  NormalBlending,
  PlaneGeometry,
  PointLight,
  Quaternion,
  RingGeometry,
  SphereGeometry,
  Vector3,
  type BufferGeometry,
  type PerspectiveCamera,
  type Scene,
  type Texture,
} from "three/webgpu";
import type { EntityId } from "../protocol/ids.ts";
import type { VolumeShape } from "../protocol/volume.ts";
import { Transform, type AnyComponentDef } from "../sim/columns.ts";
import type { World } from "../sim/world.ts";

export type VfxCurve = readonly [from: number, to: number];
export type VfxMeshGeo = "disc" | "ring" | "arc" | "tube" | "ball";
export type VfxBlend = "additive" | "normal";

interface VfxLook {
  readonly color: number | "tint";
  readonly tex?: string;
  readonly blend?: VfxBlend;
  readonly intensity?: number;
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
    })
  | (VfxLook & {
      readonly kind: "mesh";
      readonly geo: VfxMeshGeo;
      readonly radius: number | "volume";
      readonly grow: VfxCurve;
      readonly height?: VfxCurve;
      readonly spin?: number;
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
  readonly volume?: VolumeShape;
}

export interface VfxTrailRule {
  readonly tag?: string;
  readonly component?: AnyComponentDef;
  readonly everySec: number;
  readonly yOffset?: number;
  readonly ops: ReadonlyArray<VfxOp>;
  readonly tint?: number | ((world: World, entity: EntityId) => number);
}

export interface VfxOptions {
  readonly scene: Scene;
  readonly textures?: Readonly<Record<string, Texture>>;
  readonly capacityPerBatch?: number;
  readonly seed?: number;
}

export interface VfxSystem {
  play(ops: ReadonlyArray<VfxOp>, at: VfxAt): void;
  step(dtSec: number, camera: PerspectiveCamera): void;
  stepTrails(world: World, dtSec: number, rules: ReadonlyArray<VfxTrailRule>): void;
  readonly live: number;
  readonly drawCalls: number;
  readonly maxLights: number;
  clear(): void;
  dispose(): void;
}

interface Particle {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  age: number;
  life: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly s0: number;
  readonly s1: number;
  readonly h0: number;
  readonly h1: number;
  readonly spin: number;
  readonly gravity: number;
  readonly drag: number;
  readonly billboard: boolean;
}

interface VfxBatch {
  readonly mesh: InstancedMesh;
  readonly material: MeshBasicMaterial;
  readonly geometry: BufferGeometry;
  readonly blend: VfxBlend;
  readonly live: Particle[];
}

interface LightSlot {
  readonly light: PointLight;
  age: number;
  life: number;
  peak: number;
}

const FIXED_LIGHT_COUNT = 4;

export function volumeRadius(v: VolumeShape | undefined): number {
  if (v === undefined) return 1;
  switch (v.shape) {
    case "annulus": return v.outerRadius;
    case "corridor": return v.length;
    case "obb": return Math.max(v.halfX, v.halfZ);
    case "sphere":
    case "cylinder":
    case "cone":
    case "capsule":
      return v.radius;
  }
}

function makeUnitGeometry(geo: "quad" | VfxMeshGeo): BufferGeometry {
  switch (geo) {
    case "quad": return new PlaneGeometry(1, 1);
    case "disc": return new CircleGeometry(1, 32).rotateX(-Math.PI / 2);
    case "ring": return new RingGeometry(0.72, 1, 40).rotateX(-Math.PI / 2);
    case "arc": return new RingGeometry(0.44, 1, 28, 1, -Math.PI * 0.55, Math.PI * 1.1).rotateX(-Math.PI / 2).rotateY(-Math.PI / 2);
    case "tube": return new CylinderGeometry(0.7, 1, 1, 16, 1, true).translate(0, 0.5, 0);
    case "ball": return new SphereGeometry(1, 16, 12);
  }
}

function assertValidVfxAt(at: VfxAt): void {
  if (!Number.isFinite(at.x) || !Number.isFinite(at.y) || !Number.isFinite(at.z)) {
    throw new RangeError("VfxAt position must be finite");
  }
  if (at.yaw !== undefined && !Number.isFinite(at.yaw)) throw new RangeError("VfxAt yaw must be finite");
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
  if (op.tex !== undefined && !Object.hasOwn(textures, op.tex)) {
    throw new RangeError(`Unknown VFX texture "${op.tex}"`);
  }
  if (op.intensity !== undefined) assertPositiveFinite(op.intensity, "intensity");
  assertFinite(op.yOffset, "yOffset");
}

function validateVfxOp(op: VfxOp, textures: Readonly<Record<string, Texture>>): void {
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
    if (op.radius !== "volume") assertPositiveFinite(op.radius, "mesh.radius");
    assertCurve(op.grow, "mesh.grow");
    assertCurve(op.height, "mesh.height");
    assertFinite(op.spin, "mesh.spin");
    return;
  }
  if (!Number.isInteger(op.count) || op.count < 0) throw new RangeError(`Invalid VFX burst count: ${String(op.count)}`);
  assertFinite(op.speed, "burst.speed");
  assertCurve(op.size, "burst.size");
  assertFinite(op.up, "burst.up");
  assertFinite(op.gravity, "burst.gravity");
  assertFinite(op.drag, "burst.drag");
}

function stepBatch(
  batch: VfxBatch,
  dt: number,
  camera: PerspectiveCamera,
  scratch: { readonly m: Matrix4; readonly q: Quaternion; readonly e: Euler; readonly pos: Vector3; readonly scl: Vector3; readonly col: Color },
): void {
  const { mesh, live, blend } = batch;
  const isNormal = blend === "normal";
  const cursor = { write: 0 };
  for (const p of live) {
    p.age += dt;
    if (p.age >= p.life) continue;
    const k = Math.exp(-p.drag * dt);
    const t = p.age / p.life;
    const s = p.s0 + (p.s1 - p.s0) * t;
    const fade = 1 - t;
    p.vx *= k;
    p.vz *= k;
    p.vy = p.vy * k - p.gravity * dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.z += p.vz * dt;
    p.yaw += p.spin * dt;
    if (p.billboard) {
      scratch.q.copy(camera.quaternion);
      scratch.scl.setScalar(s);
    } else {
      scratch.q.setFromEuler(scratch.e.set(0, p.yaw, 0));
      scratch.scl.set(s, p.h0 + (p.h1 - p.h0) * t, s);
    }
    if (isNormal) scratch.scl.multiplyScalar(Math.min(1, fade * 3));
    mesh.setMatrixAt(cursor.write, scratch.m.compose(scratch.pos.set(p.x, p.y, p.z), scratch.q, scratch.scl));
    const colorMul = isNormal ? 1 : fade;
    mesh.setColorAt(cursor.write, scratch.col.setRGB(p.r * colorMul, p.g * colorMul, p.b * colorMul));
    live[cursor.write] = p;
    cursor.write += 1;
  }
  live.length = cursor.write;
  mesh.count = cursor.write;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor !== null) mesh.instanceColor.needsUpdate = true;
}

export function makeVfx(options: VfxOptions): VfxSystem {
  const cap = options.capacityPerBatch ?? 256;
  if (!Number.isInteger(cap) || cap <= 0) throw new RangeError(`Invalid VFX capacityPerBatch: ${String(cap)}`);
  const textures = options.textures ?? {};
  const batches = new Map<string, VfxBatch>();
  const trailTimers = new WeakMap<VfxTrailRule, Map<EntityId, number>>();
  const lights: LightSlot[] = Array.from({ length: FIXED_LIGHT_COUNT }, () => {
    const light = new PointLight(0xffffff, 0, 14);
    options.scene.add(light);
    return { light, age: 1, life: 1, peak: 0 };
  });
  const state = { lightCursor: 0, seed: (options.seed ?? 1) >>> 0 };
  const rnd = (): number => {
    state.seed = (Math.imul(state.seed, 1664525) + 1013904223) >>> 0;
    return state.seed / 0xffff_ffff;
  };
  const scratch = {
    m: new Matrix4(),
    q: new Quaternion(),
    e: new Euler(),
    pos: new Vector3(),
    scl: new Vector3(),
    col: new Color(),
  };

  function batchFor(geo: "quad" | VfxMeshGeo, tex: string | undefined, blend: VfxBlend): VfxBatch {
    const key = `${geo}|${tex ?? ""}|${blend}`;
    const existing = batches.get(key);
    if (existing !== undefined) return existing;
    const map = tex === undefined ? undefined : textures[tex];
    const isNormal = blend === "normal";
    const material = new MeshBasicMaterial({
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      fog: isNormal,
      blending: isNormal ? NormalBlending : AdditiveBlending,
      opacity: isNormal ? 0.65 : 1,
      ...(map === undefined ? {} : { map }),
    });
    const geometry = makeUnitGeometry(geo);
    const mesh = new InstancedMesh(geometry, material, cap);
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.setColorAt(0, scratch.col.set(0));
    mesh.count = 0;
    mesh.frustumCulled = false;
    options.scene.add(mesh);
    const created: VfxBatch = { mesh, material, geometry, blend, live: [] };
    batches.set(key, created);
    return created;
  }

  function pushParticle(batch: VfxBatch, p: Omit<Particle, "r" | "g" | "b" | "age">, colorHex: number, intensity: number): void {
    if (batch.live.length >= cap) batch.live.shift();
    scratch.col.setHex(colorHex);
    batch.live.push({ ...p, r: scratch.col.r * intensity, g: scratch.col.g * intensity, b: scratch.col.b * intensity, age: 0 });
  }

  function emitBurst(op: Extract<VfxOp, { readonly kind: "burst" }>, at: VfxAt, color: number): void {
    const batch = batchFor("quad", op.tex, op.blend ?? "additive");
    const count = Math.max(0, Math.floor(op.count));
    const intensity = op.intensity ?? 1;
    const py = at.y + (op.yOffset ?? 0);
    for (let i = 0; i < count; i += 1) {
      const angle = rnd() * Math.PI * 2;
      const spd = op.speed * (0.45 + rnd() * 0.8);
      pushParticle(
        batch,
        {
          x: at.x, y: py, z: at.z,
          vx: Math.cos(angle) * spd, vy: (op.up ?? 0) * (0.5 + rnd()), vz: Math.sin(angle) * spd,
          yaw: 0, life: op.life * (0.7 + rnd() * 0.6),
          s0: op.size[0], s1: op.size[1], h0: 1, h1: 1,
          spin: 0, gravity: op.gravity ?? 0, drag: op.drag ?? 0, billboard: true,
        },
        color,
        intensity,
      );
    }
  }

  function emitMesh(op: Extract<VfxOp, { readonly kind: "mesh" }>, at: VfxAt, color: number): void {
    const r = op.radius === "volume" ? volumeRadius(at.volume) : op.radius;
    pushParticle(
      batchFor(op.geo, op.tex, op.blend ?? "additive"),
      {
        x: at.x, y: at.y + (op.yOffset ?? 0), z: at.z, vx: 0, vy: 0, vz: 0, yaw: at.yaw ?? 0,
        life: op.life, s0: op.grow[0] * r, s1: op.grow[1] * r,
        h0: op.height?.[0] ?? 1, h1: op.height?.[1] ?? 1,
        spin: op.spin ?? 0, gravity: 0, drag: 0, billboard: false,
      },
      color,
      op.intensity ?? 1,
    );
  }

  function emitOneOp(op: VfxOp, at: VfxAt): void {
    const color = op.color === "tint" ? (at.tint ?? 0xffffff) : op.color;
    if (op.kind === "light") {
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
    assertValidVfxAt(at);
    for (const op of ops) validateVfxOp(op, textures);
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
      if (fires === 0) {
        perEntity.set(ent, next);
        continue;
      }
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
      for (const batch of batches.values()) stepBatch(batch, dt, camera, scratch);
      for (const slot of lights) {
        slot.age += dt;
        slot.light.intensity = slot.peak * Math.max(0, 1 - slot.age / slot.life);
      }
    },
    stepTrails(world, dtSec, rules): void {
      const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
      if (dt <= 0 || rules.length === 0) return;
      const cols = {
        x: world.read(Transform.fields.x),
        y: world.read(Transform.fields.y),
        z: world.read(Transform.fields.z),
        yaw: world.read(Transform.fields.yaw),
      };
      for (const rule of rules) stepOneTrailRule(world, dt, rule, cols);
    },
    get live(): number {
      return Array.from(batches.values()).reduce((sum, b) => sum + b.live.length, 0);
    },
    get drawCalls(): number { return batches.size; },
    get maxLights(): number { return FIXED_LIGHT_COUNT; },
    clear(): void {
      for (const batch of batches.values()) {
        batch.live.length = 0;
        batch.mesh.count = 0;
      }
      for (const slot of lights) {
        slot.peak = 0;
        slot.light.intensity = 0;
      }
    },
    dispose(): void {
      this.clear();
      for (const batch of batches.values()) {
        options.scene.remove(batch.mesh);
        batch.geometry.dispose();
        batch.material.dispose();
        batch.mesh.dispose();
      }
      batches.clear();
      for (const slot of lights) options.scene.remove(slot.light);
    },
  };
}
