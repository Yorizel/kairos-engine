// Internal VFX motion ribbon extracted from `vfx.ts` (StaticDrawUsage, forceSinglePass, cut() break without bridging, hidden when empty).

import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Mesh,
  MeshBasicNodeMaterial,
  NormalBlending,
  type Material,
  type Scene,
} from "three/webgpu";
import { attribute, float, uv } from "three/tsl";
import type { Vec3 } from "../protocol/volume.ts";

export interface VfxRibbonSpec {
  readonly color: number;
  readonly life: number;
  readonly maxPoints?: number;
  readonly minStep?: number;
  readonly blend?: "additive" | "normal";
  readonly intensity?: number;
  readonly material?: Material;
}

export interface VfxRibbon {
  step(a: Vec3, b: Vec3, strength: number, dtSec: number): void;
  /** Starts a clean break so the next stroke does not bridge from the previous stroke while older samples keep fading. */
  cut(): void;
  shiftOrigin(dx: number, dy: number, dz: number): void;
  clear(): void;
  dispose(): void;
  readonly pointCount: number;
}

interface RibbonSample {
  ax: number; ay: number; az: number;
  bx: number; by: number; bz: number;
  strength: number;
  age: number;
  broken: boolean;
}

export function makeRibbon(scene: Scene, spec: VfxRibbonSpec, onDispose: (r: VfxRibbon) => void): VfxRibbon {
  if (!Number.isFinite(spec.life) || spec.life <= 0) throw new RangeError(`Invalid VFX ribbon.life: ${String(spec.life)}`);
  const maxPts = Math.max(4, Math.floor(spec.maxPoints ?? 48));
  const minStepSq = (spec.minStep ?? 0.08) ** 2;
  const positions = new Float32Array(maxPts * 2 * 3);
  const uvs = new Float32Array(maxPts * 2 * 2);
  const strengths = new Float32Array(maxPts * 2);
  const indices = new Uint16Array((maxPts - 1) * 6);
  const geo = new BufferGeometry();
  const posAttr = new BufferAttribute(positions, 3);
  const uvAttr = new BufferAttribute(uvs, 2);
  const strAttr = new BufferAttribute(strengths, 1);
  const idxAttr = new BufferAttribute(indices, 1);
  geo.setAttribute("position", posAttr);
  geo.setAttribute("uv", uvAttr);
  geo.setAttribute("aStrength", strAttr);
  geo.setIndex(idxAttr);
  geo.setDrawRange(0, 0);

  const ownedMat = spec.material === undefined;
  const col = new Color(spec.color).multiplyScalar(spec.intensity ?? 1);
  const mat: Material = spec.material ?? (() => {
    const m = new MeshBasicNodeMaterial({
      color: col,
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      fog: spec.blend === "normal",
      forceSinglePass: true,
      blending: spec.blend === "normal" ? NormalBlending : AdditiveBlending,
    });
    m.opacityNode = float(1).sub(uv().x).mul(attribute("aStrength")).clamp(0, 1);
    return m;
  })();
  const mesh = new Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.visible = false;
  scene.add(mesh);

  const samples: RibbonSample[] = [];
  const cutState = { pending: false };
  function syncGeo(): void {
    const n = samples.length;
    if (n < 2) { geo.setDrawRange(0, 0); mesh.visible = false; return; }
    for (let i = 0; i < n; i += 1) {
      const s = samples[i];
      if (s === undefined) continue;
      const pOff = i * 6;
      positions[pOff] = s.ax; positions[pOff + 1] = s.ay; positions[pOff + 2] = s.az;
      positions[pOff + 3] = s.bx; positions[pOff + 4] = s.by; positions[pOff + 5] = s.bz;
      const u = Math.min(1, s.age / spec.life);
      const uvOff = i * 4;
      uvs[uvOff] = u; uvs[uvOff + 1] = 0; uvs[uvOff + 2] = u; uvs[uvOff + 3] = 1;
      strengths[i * 2] = s.strength;
      strengths[i * 2 + 1] = s.strength;
    }
    const idxCursor = { count: 0 };
    for (let i = 0; i < n - 1; i += 1) {
      if (samples[i + 1]?.broken === true) continue;
      const v = i * 2; const o = idxCursor.count;
      indices[o] = v; indices[o + 1] = v + 1; indices[o + 2] = v + 2;
      indices[o + 3] = v + 1; indices[o + 4] = v + 3; indices[o + 5] = v + 2;
      idxCursor.count += 6;
    }
    posAttr.needsUpdate = true;
    uvAttr.needsUpdate = true;
    strAttr.needsUpdate = true;
    idxAttr.needsUpdate = true;
    geo.setDrawRange(0, idxCursor.count);
    mesh.visible = idxCursor.count > 0;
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
        const mx = (a.x + b.x) * 0.5; const my = (a.y + b.y) * 0.5; const mz = (a.z + b.z) * 0.5;
        const movedSq = last === undefined || cutState.pending ? Infinity : ((last.ax + last.bx) * 0.5 - mx) ** 2 + ((last.ay + last.by) * 0.5 - my) ** 2 + ((last.az + last.bz) * 0.5 - mz) ** 2;
        if (movedSq >= minStepSq) {
          if (samples.length >= maxPts) samples.shift();
          samples.push({ ax: a.x, ay: a.y, az: a.z, bx: b.x, by: b.y, bz: b.z, strength: clampedStr, age: 0, broken: cutState.pending });
          cutState.pending = false;
        }
      }
      syncGeo();
    },
    cut(): void { cutState.pending = true; },
    shiftOrigin(dx, dy, dz): void {
      for (const s of samples) { s.ax += dx; s.ay += dy; s.az += dz; s.bx += dx; s.by += dy; s.bz += dz; }
      syncGeo();
    },
    clear(): void { samples.length = 0; cutState.pending = false; geo.setDrawRange(0, 0); mesh.visible = false; },
    dispose(): void {
      onDispose(handle);
      scene.remove(mesh);
      geo.dispose();
      if (ownedMat) mat.dispose();
    },
  };
  return handle;
}
