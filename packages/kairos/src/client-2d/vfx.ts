// kairos/client-2d/vfx — High-throughput PixiJS v8 2D VFX: batched ParticleContainer (flat Particle arrays outside scene tree),
// compact-in-place stepping, 2D motion ribbons (Mesh/MeshGeometry), and pre-warm buffer sizing.

import { Mesh, MeshGeometry, Particle, ParticleContainer, Texture, type BLEND_MODES, type Container, type Renderer } from "pixi.js";
import type { CueContext } from "../client/cues.ts";
import { makeClientRng } from "../client/_rng.ts";

export type Vfx2dCurve = readonly [from: number, to: number];

export interface Vfx2dBurstOp {
  readonly kind: "burst";
  readonly tex: string;
  readonly count: number;
  readonly speed: number;
  readonly size: Vfx2dCurve;
  readonly color: number | "tint";
  readonly alpha?: Vfx2dCurve;
  readonly blend?: "add" | "normal";
  readonly angle?: number;
  readonly spread?: number;
  readonly gravity?: number;
  readonly drag?: number;
  readonly spin?: number;
  readonly life: number;
}

export interface Vfx2dAt {
  readonly x: number;
  readonly y: number;
  readonly angle?: number;
  readonly tint?: number;
}

export interface Vfx2dRibbonSpec {
  readonly life: number;
  readonly width: number;
  readonly minStep?: number;
  readonly maxPoints?: number;
  readonly color?: number;
  readonly texture?: Texture;
  readonly blend?: "add" | "normal";
}

export interface Vfx2dRibbon {
  step(x: number, y: number, strength: number, dtSec: number): void;
  /** Starts a clean break so the next stroke does not bridge from the previous stroke while older samples keep fading. */
  cut(): void;
  clear(): void;
  dispose(): void;
  readonly pointCount: number;
}

export interface Vfx2dCueSpec {
  readonly ops: ReadonlyArray<Vfx2dBurstOp>;
  readonly tint?: number;
}

export interface Vfx2dCues {
  readonly vfx: (spec: Vfx2dCueSpec, ctx: CueContext) => void;
}

export interface Vfx2dOptions {
  readonly parent: Container;
  readonly textures: Readonly<Record<string, Texture>>;
  readonly capacityPerBatch?: number;
  /** Optional world-to-screen mapping for `vfx.cues` (defaults to `plane: "xz"`, `pixelsPerMeter: 1`). */
  readonly plane?: "xz" | "xy";
  readonly pixelsPerMeter?: number;
  readonly seed?: number;
}

export interface Vfx2d {
  readonly cues: Vfx2dCues;
  play(ops: ReadonlyArray<Vfx2dBurstOp>, at: Vfx2dAt): void;
  step(dtSec: number): void;
  ribbon(spec: Vfx2dRibbonSpec): Vfx2dRibbon;
  warm(renderer: Renderer): void;
  readonly live: number;
  clear(): void;
  dispose(): void;
}

interface LiveParticle2d {
  readonly p: Particle;
  vx: number; vy: number;
  age: number; life: number;
  s0: number; s1: number;
  a0: number; a1: number;
  gravity: number; drag: number; spin: number;
}

interface Batch2d {
  readonly container: ParticleContainer;
  readonly texture: Texture;
  readonly live: LiveParticle2d[];
  readonly pool: Particle[];
}

const assertPos = (v: number, label: string): void => {
  if (!Number.isFinite(v) || v <= 0) throw new RangeError(`Invalid 2D VFX ${label}: ${String(v)}`);
};

function makeRibbon2d(parent: Container, spec: Vfx2dRibbonSpec, onDispose: (r: Vfx2dRibbon) => void): Vfx2dRibbon {
  assertPos(spec.life, "ribbon.life");
  assertPos(spec.width, "ribbon.width");
  const maxPts = Math.max(4, Math.floor(spec.maxPoints ?? 36));
  const minStepSq = (spec.minStep ?? 4) ** 2;
  const positions = new Float32Array(maxPts * 4);
  const uvs = new Float32Array(maxPts * 4);
  const indices = new Uint32Array((maxPts - 1) * 6);
  for (let i = 0; i < maxPts - 1; i += 1) {
    const v = i * 2; const o = i * 6;
    indices[o] = v; indices[o + 1] = v + 1; indices[o + 2] = v + 2;
    indices[o + 3] = v + 1; indices[o + 4] = v + 3; indices[o + 5] = v + 2;
  }
  const geometry = new MeshGeometry({ positions, uvs, indices });
  const mesh = new Mesh({ geometry, texture: spec.texture ?? Texture.WHITE });
  mesh.tint = spec.color ?? 0xffffff;
  mesh.blendMode = spec.blend ?? "add";
  mesh.visible = false;
  parent.addChild(mesh);

  const pts: Array<{ x: number; y: number; strength: number; age: number; broken: boolean }> = [];
  const cutState = { pending: false };

  function sync(): void {
    const n = pts.length;
    if (n < 2) { mesh.visible = false; return; }
    for (let i = 0; i < n; i += 1) {
      const cur = pts[i];
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(n - 1, i + 1)];
      if (cur === undefined || prev === undefined || next === undefined) continue;
      const tx = next.x - prev.x; const ty = next.y - prev.y;
      const len = Math.hypot(tx, ty) || 1;
      const nx = -ty / len; const ny = tx / len;
      const fade = Math.max(0, 1 - cur.age / spec.life) * cur.strength;
      const hw = spec.width * 0.5 * fade;
      const o = i * 4;
      positions[o] = cur.x + nx * hw; positions[o + 1] = cur.y + ny * hw;
      positions[o + 2] = cur.x - nx * hw; positions[o + 3] = cur.y - ny * hw;
      const u = i / (n - 1);
      uvs[o] = u; uvs[o + 1] = 0; uvs[o + 2] = u; uvs[o + 3] = 1;
    }
    const idxCursor = { count: 0 };
    for (let i = 0; i < n - 1; i += 1) {
      if (pts[i + 1]?.broken === true) continue;
      const v = i * 2; const o = idxCursor.count;
      indices[o] = v; indices[o + 1] = v + 1; indices[o + 2] = v + 2;
      indices[o + 3] = v + 1; indices[o + 4] = v + 3; indices[o + 5] = v + 2;
      idxCursor.count += 6;
    }
    // Zero-collapse unused tail indices cleanly
    for (let i = idxCursor.count; i < indices.length; i += 1) indices[i] = 0;
    mesh.visible = idxCursor.count > 0;
    geometry.positions = positions;
    geometry.uvs = uvs;
    geometry.indices = indices;
  }

  const handle: Vfx2dRibbon = {
    get pointCount(): number { return pts.length; },
    step(x, y, strength, dtSec): void {
      const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
      const cur = { write: 0 };
      for (const p of pts) {
        p.age += dt;
        if (p.age < spec.life) { pts[cur.write] = p; cur.write += 1; }
      }
      pts.length = cur.write;
      const s = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 0;
      if (s > 0.01) {
        const tail = pts[pts.length - 1];
        const movedSq = tail === undefined || cutState.pending ? Infinity : (x - tail.x) ** 2 + (y - tail.y) ** 2;
        if (movedSq >= minStepSq) {
          if (pts.length >= maxPts) pts.shift();
          pts.push({ x, y, strength: s, age: 0, broken: cutState.pending });
          cutState.pending = false;
        }
      }
      sync();
    },
    cut(): void { cutState.pending = true; },
    clear(): void { pts.length = 0; cutState.pending = false; mesh.visible = false; },
    dispose(): void {
      onDispose(handle);
      mesh.removeFromParent();
      mesh.destroy();
      geometry.destroy();
    },
  };
  return handle;
}

export function makeVfx(options: Vfx2dOptions): Vfx2d {
  const cap = Math.max(1, Math.floor(options.capacityPerBatch ?? 512));
  const ppm = options.pixelsPerMeter ?? 1;
  const plane = options.plane ?? "xz";
  const batches = new Map<string, Batch2d>();
  const ribbons = new Set<Vfx2dRibbon>();
  const rng = makeClientRng(options.seed ?? 1);
  const rnd = (): number => rng.next();

  function batchFor(texKey: string, blend: "add" | "normal"): Batch2d {
    const texture = options.textures[texKey];
    if (texture === undefined) throw new RangeError(`Unknown 2D VFX texture "${texKey}"`);
    const key = `${String(texture.source.uid)}|${blend}`;
    const existing = batches.get(key);
    if (existing !== undefined) return existing;
    const container = new ParticleContainer({
      texture,
      dynamicProperties: { position: true, vertex: true, rotation: true, color: true, uvs: false },
    });
    const bm: BLEND_MODES = blend;
    container.blendMode = bm;
    options.parent.addChild(container);
    const created: Batch2d = { container, texture, live: [], pool: [] };
    batches.set(key, created);
    return created;
  }

  function stepBatch(batch: Batch2d, dt: number): void {
    const { live, pool, container } = batch;
    const cur = { write: 0 };
    for (const item of live) {
      item.age += dt;
      if (item.age >= item.life) { pool.push(item.p); continue; }
      const k = Math.exp(-item.drag * dt);
      item.vx *= k;
      item.vy = item.vy * k + item.gravity * dt;
      item.p.x += item.vx * dt;
      item.p.y += item.vy * dt;
      item.p.rotation += item.spin * dt;
      const t = item.age / item.life;
      const sc = item.s0 + (item.s1 - item.s0) * t;
      item.p.scaleX = sc; item.p.scaleY = sc;
      item.p.alpha = Math.max(0, Math.min(1, item.a0 + (item.a1 - item.a0) * t));
      live[cur.write] = item;
      container.particleChildren[cur.write] = item.p;
      cur.write += 1;
    }
    if (cur.write !== live.length || container.particleChildren.length !== cur.write) {
      live.length = cur.write;
      container.particleChildren.length = cur.write;
      container.update();
    }
  }

  function acquireParticle2d(batch: Batch2d, tex: Texture): Particle {
    if (batch.live.length >= cap) {
      const oldest = batch.live.shift();
      batch.container.particleChildren.shift();
      if (oldest !== undefined) batch.pool.push(oldest.p);
    }
    const p = batch.pool.pop() ?? new Particle({ texture: tex, anchorX: 0.5, anchorY: 0.5 });
    p.texture = tex;
    return p;
  }

  function emitBurst2d(op: Vfx2dBurstOp, at: Vfx2dAt): void {
    assertPos(op.life, "burst.life");
    const batch = batchFor(op.tex, op.blend ?? "add");
    const color = op.color === "tint" ? (at.tint ?? 0xffffff) : op.color;
    const baseAng = (op.angle ?? 0) + (at.angle ?? 0);
    const spread = op.spread ?? Math.PI * 2;
    const count = Math.max(0, Math.floor(op.count));
    const tex = options.textures[op.tex] ?? batch.texture;
    const [a0, a1] = op.alpha ?? [1, 0];
    const [s0, s1] = op.size;
    const gravity = op.gravity ?? 0;
    const drag = op.drag ?? 0;
    const spin = op.spin ?? 0;
    for (let i = 0; i < count; i += 1) {
      const p = acquireParticle2d(batch, tex);
      p.x = at.x; p.y = at.y; p.rotation = rnd() * Math.PI * 2;
      p.scaleX = s0; p.scaleY = s0; p.tint = color; p.alpha = a0;
      const ang = baseAng + (rnd() - 0.5) * spread;
      const spd = op.speed * (0.5 + rnd() * 0.75);
      batch.live.push({ p, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd, age: 0, life: op.life * (0.75 + rnd() * 0.5), s0, s1, a0, a1, gravity, drag, spin });
      batch.container.particleChildren.push(p);
    }
    batch.container.update();
  }

  function play(ops: ReadonlyArray<Vfx2dBurstOp>, at: Vfx2dAt): void {
    if (!Number.isFinite(at.x) || !Number.isFinite(at.y)) throw new RangeError("Vfx2dAt position must be finite");
    for (const op of ops) emitBurst2d(op, at);
  }

  return {
    cues: {
      vfx(spec, ctx): void {
        play(spec.ops, {
          x: ctx.point.x * ppm,
          y: plane === "xz" ? ctx.point.z * ppm : -ctx.point.y * ppm,
          ...(ctx.sourceYaw === undefined ? {} : { angle: ctx.sourceYaw }),
          ...(spec.tint === undefined ? {} : { tint: spec.tint }),
        });
      },
    },
    play,
    step(dtSec): void {
      const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
      for (const batch of batches.values()) stepBatch(batch, dt);
    },
    ribbon(spec): Vfx2dRibbon {
      const r = makeRibbon2d(options.parent, spec, (dropped) => { ribbons.delete(dropped); });
      ribbons.add(r);
      return r;
    },
    warm(renderer): void {
      // Pre-allocate full GPU particle buffers (both add & normal blends) with alpha=0 so first-burst renders never regrow mid-frame!
      const blends: ReadonlyArray<"add" | "normal"> = ["add", "normal"];
      for (const texKey of Object.keys(options.textures)) {
        for (const blend of blends) {
          const batch = batchFor(texKey, blend);
          const dummies = Array.from({ length: cap }, () => new Particle({ texture: batch.texture, alpha: 0 }));
          batch.container.particleChildren = dummies;
          batch.container.update();
          renderer.render(batch.container);
          batch.container.particleChildren = [];
          batch.container.update();
        }
      }
    },
    get live(): number {
      return Array.from(batches.values()).reduce((s, b) => s + b.live.length, 0);
    },
    clear(): void {
      for (const b of batches.values()) {
        for (const item of b.live) b.pool.push(item.p);
        b.live.length = 0;
        b.container.particleChildren.length = 0;
        b.container.update();
      }
      for (const r of ribbons) r.clear();
    },
    dispose(): void {
      this.clear();
      for (const b of batches.values()) {
        b.container.removeFromParent();
        b.container.destroy();
      }
      batches.clear();
      for (const r of Array.from(ribbons)) r.dispose();
      ribbons.clear();
    },
  };
}
