// kairos/client/camera — Composable genre-agnostic CameraStack (`makeCamera`, `syncCamera`) with decoupled InputBasis,
// 7-DOF peak springs, waves, and direct `.cues` handlers for `makePresenter`.

import type { Vec3 } from "../protocol/volume.ts";
import type { CueContext } from "./cues.ts";
import type { InputBasis } from "./input.ts";

export interface SyncableThreeCamera {
  readonly position: { set(x: number, y: number, z: number): unknown };
  readonly up: { set(x: number, y: number, z: number): unknown };
  lookAt(x: number, y: number, z: number): void;
  fov?: number;
  updateProjectionMatrix?(): void;
}

export type { InputBasis };

export interface CameraPose {
  readonly position: Vec3;
  readonly target: Vec3;
  readonly up: Vec3;
  readonly fovDeg: number;
}

export interface CameraLayer {
  readonly id: string;
  readonly priority: number;
  evaluate(pose: CameraPose, dtSec: number): CameraPose;
}

/** Peak displacement impulses across all 7 axes (meters for x/y/z, radians for pitch/yaw/roll, degrees for fov). */
export interface SpringSpec {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly pitch?: number;
  readonly yaw?: number;
  readonly roll?: number;
  readonly fov?: number;
  readonly stiffness?: number;
  readonly damping?: number;
}

export interface CameraOffset {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly pitch: number;
  readonly yaw: number;
  readonly roll: number;
  readonly fov: number;
}

export interface WaveSpec {
  readonly amplitude: number;
  readonly frequencyHz: number;
  readonly decay: number;
}

export interface CameraWaveCueSpec extends WaveSpec {
  readonly onlyFocus?: boolean;
}

export interface CameraSpringCueSpec {
  readonly spec: SpringSpec;
  readonly onlyFocus?: boolean;
}

export interface CameraCues {
  readonly cameraWave: (spec: CameraWaveCueSpec, ctx: CueContext) => void;
  readonly cameraSpring: (spec: CameraSpringCueSpec, ctx: CueContext) => void;
}

export interface CameraStack {
  readonly cues: CameraCues;
  addLayer(layer: CameraLayer): void;
  addSpringOffset(spec: SpringSpec): void;
  addWave(spec: WaveSpec): void;
  readonly inputBasis: InputBasis;
  readonly offset: CameraOffset;
  step(basePose: CameraPose, dtSec: number): CameraPose;
}

function basisFromPose(pose: CameraPose): InputBasis {
  const dx = pose.target.x - pose.position.x;
  const dz = pose.target.z - pose.position.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-6) return { forwardX: 0, forwardZ: -1, rightX: 1, rightZ: 0 };
  const fx = dx / len;
  const fz = dz / len;
  return { forwardX: fx, forwardZ: fz, rightX: -fz, rightZ: fx };
}

interface ImpulseSpring {
  px: number; py: number; pz: number;
  pp: number; pyaw: number; pr: number; pfov: number;
  vx: number; vy: number; vz: number;
  vp: number; vyaw: number; vr: number; vfov: number;
  readonly stiffness: number;
  readonly damping: number;
}

interface WaveState {
  amplitude: number;
  frequencyHz: number;
  decay: number;
  phase: number;
}

const MAX_ACTIVE_SPRINGS = 16;

function stepImpulse(s: ImpulseSpring, dt: number): boolean {
  const maxRate = Math.max(120, Math.sqrt(s.stiffness) * 4, s.damping * 2.5);
  const steps = Math.max(1, Math.min(256, Math.ceil(dt * maxRate)));
  const h = dt / steps;
  const k = s.stiffness;
  const d = s.damping;
  for (let i = 0; i < steps; i += 1) {
    s.vx += (-k * s.px - d * s.vx) * h; s.px += s.vx * h;
    s.vy += (-k * s.py - d * s.vy) * h; s.py += s.vy * h;
    s.vz += (-k * s.pz - d * s.vz) * h; s.pz += s.vz * h;
    s.vp += (-k * s.pp - d * s.vp) * h; s.pp += s.vp * h;
    s.vyaw += (-k * s.pyaw - d * s.vyaw) * h; s.pyaw += s.vyaw * h;
    s.vr += (-k * s.pr - d * s.vr) * h; s.pr += s.vr * h;
    s.vfov += (-k * s.pfov - d * s.vfov) * h; s.pfov += s.vfov * h;
  }
  const energy =
    Math.abs(s.px) + Math.abs(s.py) + Math.abs(s.pz) + Math.abs(s.pp) + Math.abs(s.pyaw) + Math.abs(s.pr) + Math.abs(s.pfov) +
    Math.abs(s.vx) + Math.abs(s.vy) + Math.abs(s.vz) + Math.abs(s.vp) + Math.abs(s.vyaw) + Math.abs(s.vr) + Math.abs(s.vfov);
  return energy > 1e-4;
}

const peakVelocity = (peak: number, stiffness: number): number => peak * Math.E * Math.sqrt(stiffness);

function validateSpringSpec(spec: SpringSpec): void {
  const vals = [spec.x ?? 0, spec.y ?? 0, spec.z ?? 0, spec.pitch ?? 0, spec.yaw ?? 0, spec.roll ?? 0, spec.fov ?? 0, spec.stiffness ?? 180, spec.damping ?? 22];
  for (const v of vals) {
    if (!Number.isFinite(v)) throw new RangeError("SpringSpec values must be finite");
  }
}

function applyAnglesToPose(pose: CameraPose, off: CameraOffset): CameraPose {
  const fx0 = pose.target.x - pose.position.x;
  const fy0 = pose.target.y - pose.position.y;
  const fz0 = pose.target.z - pose.position.z;
  const dist = Math.hypot(fx0, fy0, fz0);
  if (dist < 1e-6 || (off.pitch === 0 && off.yaw === 0 && off.roll === 0)) {
    return { ...pose, fovDeg: Math.max(10, Math.min(140, pose.fovDeg + off.fov)) };
  }
  const fx = fx0 / dist;
  const fy = fy0 / dist;
  const fz = fz0 / dist;
  const cy = Math.cos(off.yaw);
  const sy = Math.sin(off.yaw);
  const fYawX = fx * cy + fz * sy;
  const fYawZ = -fx * sy + fz * cy;
  const hLen = Math.hypot(fYawX, fYawZ);
  const rx = hLen > 1e-6 ? -fYawZ / hLen : 1;
  const rz = hLen > 1e-6 ? fYawX / hLen : 0;
  const ux = -fy * rz;
  const uy = rz * fYawX - rx * fYawZ;
  const uz = rx * fy;
  const cp = Math.cos(off.pitch);
  const sp = Math.sin(off.pitch);
  const dirX = fYawX * cp + ux * sp;
  const dirY = fy * cp + uy * sp;
  const dirZ = fYawZ * cp + uz * sp;
  const cr = Math.cos(off.roll);
  const sr = Math.sin(off.roll);
  const upX = ux * cr + rx * sr;
  const upY = uy * cr;
  const upZ = uz * cr + rz * sr;
  return {
    position: pose.position,
    target: { x: pose.position.x + dirX * dist, y: pose.position.y + dirY * dist, z: pose.position.z + dirZ * dist },
    up: { x: upX, y: upY, z: upZ },
    fovDeg: Math.max(10, Math.min(140, pose.fovDeg + off.fov)),
  };
}

export function makeCamera(initialPose: CameraPose): CameraStack {
  const layers: CameraLayer[] = [];
  const springs: ImpulseSpring[] = [];
  const wave: WaveState = { amplitude: 0, frequencyHz: 22, decay: 12, phase: 0 };
  let liveBasis = basisFromPose(initialPose);
  const curOffset = { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, fov: 0 };

  function addSpringOffset(spec: SpringSpec): void {
    validateSpringSpec(spec);
    const k = Math.max(1, Math.min(1000, spec.stiffness ?? 180));
    const d = Math.max(0.5, Math.min(200, spec.damping ?? Math.sqrt(k) * 2));
    if (springs.length >= MAX_ACTIVE_SPRINGS) springs.shift();
    springs.push({
      px: 0, py: 0, pz: 0, pp: 0, pyaw: 0, pr: 0, pfov: 0,
      vx: peakVelocity(spec.x ?? 0, k),
      vy: peakVelocity(spec.y ?? 0, k),
      vz: peakVelocity(spec.z ?? 0, k),
      vp: peakVelocity(spec.pitch ?? 0, k),
      vyaw: peakVelocity(spec.yaw ?? 0, k),
      vr: peakVelocity(spec.roll ?? 0, k),
      vfov: peakVelocity(spec.fov ?? 0, k),
      stiffness: k,
      damping: d,
    });
  }

  function addWave(spec: WaveSpec): void {
    if (!Number.isFinite(spec.amplitude) || spec.amplitude < 0 || !Number.isFinite(spec.frequencyHz) || spec.frequencyHz <= 0 || !Number.isFinite(spec.decay) || spec.decay < 0) {
      throw new RangeError("Invalid WaveSpec parameters");
    }
    if (spec.amplitude < wave.amplitude) return;
    wave.amplitude = spec.amplitude;
    wave.frequencyHz = spec.frequencyHz;
    wave.decay = spec.decay;
  }

  return {
    cues: {
      cameraWave(spec, ctx): void {
        if (spec.onlyFocus === true && !ctx.focused) return;
        addWave(spec);
      },
      cameraSpring(spec, ctx): void {
        if (spec.onlyFocus === true && !ctx.focused) return;
        addSpringOffset(spec.spec);
      },
    },
    addLayer(layer: CameraLayer): void {
      const idx = layers.findIndex((l) => l.id === layer.id);
      if (idx >= 0) layers.splice(idx, 1);
      layers.push(layer);
      layers.sort((a, b) => (a.priority === b.priority ? (a.id < b.id ? -1 : 1) : a.priority - b.priority));
    },
    addSpringOffset,
    addWave,
    get inputBasis(): InputBasis { return liveBasis; },
    get offset(): CameraOffset { return { ...curOffset }; },
    step(basePose: CameraPose, dtSec: number): CameraPose {
      const dt = Math.max(0, Math.min(0.1, Number.isFinite(dtSec) ? dtSec : 0));
      const pose = layers.reduce((acc, layer) => layer.evaluate(acc, dt), basePose);
      liveBasis = basisFromPose(pose);

      const sum = { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, fov: 0 };
      let write = 0;
      for (const sp of springs) {
        const alive = dt > 0 ? stepImpulse(sp, dt) : true;
        sum.x += sp.px; sum.y += sp.py; sum.z += sp.pz;
        sum.pitch += sp.pp; sum.yaw += sp.pyaw; sum.roll += sp.pr; sum.fov += sp.pfov;
        if (alive) { springs[write] = sp; write += 1; }
      }
      springs.length = write;

      const active = wave.amplitude > 1e-4;
      if (active) wave.phase += dt * wave.frequencyHz * Math.PI * 2;
      const wx = active ? Math.sin(wave.phase) * wave.amplitude : 0;
      const wy = active ? Math.cos(wave.phase * 1.37) * wave.amplitude * 0.7 : 0;
      wave.amplitude = active ? wave.amplitude * Math.exp(-wave.decay * dt) : 0;

      curOffset.x = sum.x + wx;
      curOffset.y = sum.y + wy;
      curOffset.z = sum.z;
      curOffset.pitch = sum.pitch;
      curOffset.yaw = sum.yaw;
      curOffset.roll = sum.roll;
      curOffset.fov = sum.fov;

      const shifted: CameraPose = {
        position: { x: pose.position.x + curOffset.x, y: pose.position.y + curOffset.y, z: pose.position.z + curOffset.z },
        target: { x: pose.target.x + wx * 0.5, y: pose.target.y + wy * 0.5, z: pose.target.z },
        up: pose.up,
        fovDeg: pose.fovDeg,
      };
      return applyAnglesToPose(shifted, curOffset);
    },
  };
}

export function syncCamera(pose: CameraPose, camera: SyncableThreeCamera): void {
  camera.position.set(pose.position.x, pose.position.y, pose.position.z);
  camera.up.set(pose.up.x, pose.up.y, pose.up.z);
  camera.lookAt(pose.target.x, pose.target.y, pose.target.z);
  if (typeof camera.fov === "number" && camera.fov !== pose.fovDeg) {
    camera.fov = pose.fovDeg;
    camera.updateProjectionMatrix?.();
  }
}
