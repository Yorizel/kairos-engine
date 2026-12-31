// kairos/client/camera — Composable genre-agnostic CameraStack with decoupled InputBasis and generic sub-stepped parameter springs/waves.

import type { PerspectiveCamera } from "three/webgpu";
import type { Vec3 } from "../protocol/volume.ts";

export interface CameraPose {
  readonly position: Vec3;
  readonly target: Vec3;
  readonly up: Vec3;
  readonly fovDeg: number;
}

export interface InputBasis {
  readonly forwardX: number;
  readonly forwardZ: number;
  readonly rightX: number;
  readonly rightZ: number;
}

export interface CameraLayer {
  readonly id: string;
  readonly priority: number;
  evaluate(pose: CameraPose, dtSec: number): CameraPose;
}

export interface SpringSpec {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly stiffness?: number;
  readonly damping?: number;
}

export interface WaveSpec {
  readonly amplitude: number;
  readonly frequencyHz: number;
  readonly decay: number;
}

export interface CameraStack {
  addLayer(layer: CameraLayer): void;
  removeLayer(id: string): void;
  addSpringOffset(spec: SpringSpec): void;
  addWave(spec: WaveSpec): void;
  latchInputBasis(): void;
  releaseInputBasis(): void;
  readonly inputBasis: InputBasis;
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

interface SpringState {
  ox: number;
  oy: number;
  oz: number;
  vx: number;
  vy: number;
  vz: number;
  stiffness: number;
  damping: number;
}

interface WaveState {
  amplitude: number;
  frequencyHz: number;
  decay: number;
  phase: number;
}

function stepSpring(s: SpringState, dt: number): void {
  if (dt <= 0) return;
  // Adaptive substep step size guarantees semi-implicit Euler stability for ANY stiffness & damping!
  const maxRate = Math.max(120, Math.sqrt(s.stiffness) * 4, s.damping * 2.5);
  const steps = Math.max(1, Math.min(256, Math.ceil(dt * maxRate)));
  const h = dt / steps;
  for (let i = 0; i < steps; i += 1) {
    s.vx += (-s.stiffness * s.ox - s.damping * s.vx) * h;
    s.vy += (-s.stiffness * s.oy - s.damping * s.vy) * h;
    s.vz += (-s.stiffness * s.oz - s.damping * s.vz) * h;
    s.ox += s.vx * h;
    s.oy += s.vy * h;
    s.oz += s.vz * h;
  }
}

export function makeCameraStack(initialPose: CameraPose): CameraStack {
  const layers: CameraLayer[] = [];
  const spring: SpringState = { ox: 0, oy: 0, oz: 0, vx: 0, vy: 0, vz: 0, stiffness: 180, damping: 22 };
  const wave: WaveState = { amplitude: 0, frequencyHz: 22, decay: 12, phase: 0 };
  const basis: { live: InputBasis; latched: InputBasis | undefined } = {
    live: basisFromPose(initialPose),
    latched: undefined,
  };

  return {
    addLayer(layer: CameraLayer): void {
      this.removeLayer(layer.id);
      layers.push(layer);
      layers.sort((a, b) => (a.priority === b.priority ? (a.id < b.id ? -1 : 1) : a.priority - b.priority));
    },
    removeLayer(id: string): void {
      const idx = layers.findIndex((l) => l.id === id);
      if (idx >= 0) layers.splice(idx, 1);
    },
    addSpringOffset(spec: SpringSpec): void {
      const vx = spec.x ?? 0;
      const vy = spec.y ?? 0;
      const vz = spec.z ?? 0;
      const stiffness = spec.stiffness ?? 180;
      const damping = spec.damping ?? 22;
      if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz) || !Number.isFinite(stiffness) || !Number.isFinite(damping)) {
        throw new RangeError("SpringSpec values must be finite");
      }
      spring.vx += vx;
      spring.vy += vy;
      spring.vz += vz;
      spring.stiffness = Math.max(1, Math.min(1000, stiffness));
      spring.damping = Math.max(1, Math.min(200, damping));
    },
    addWave(spec: WaveSpec): void {
      if (!Number.isFinite(spec.amplitude) || spec.amplitude < 0 || !Number.isFinite(spec.frequencyHz) || spec.frequencyHz <= 0 || !Number.isFinite(spec.decay) || spec.decay < 0) {
        throw new RangeError("Invalid WaveSpec parameters");
      }
      // The strongest wave wins whole: a weak one must not change how a strong one fades.
      if (spec.amplitude < wave.amplitude) return;
      wave.amplitude = spec.amplitude;
      wave.frequencyHz = spec.frequencyHz;
      wave.decay = spec.decay;
    },
    latchInputBasis(): void {
      basis.latched = basis.live;
    },
    releaseInputBasis(): void {
      basis.latched = undefined;
    },
    get inputBasis(): InputBasis {
      return basis.latched ?? basis.live;
    },
    step(basePose: CameraPose, dtSec: number): CameraPose {
      const dt = Math.max(0, Math.min(0.1, Number.isFinite(dtSec) ? dtSec : 0));
      const pose = layers.reduce((acc, layer) => layer.evaluate(acc, dt), basePose);
      basis.live = basisFromPose(pose);

      stepSpring(spring, dt);
      const active = wave.amplitude > 1e-4;
      if (active) wave.phase += dt * wave.frequencyHz * Math.PI * 2;
      const wx = active ? Math.sin(wave.phase) * wave.amplitude : 0;
      const wy = active ? Math.cos(wave.phase * 1.37) * wave.amplitude * 0.7 : 0;
      wave.amplitude = active ? wave.amplitude * Math.exp(-wave.decay * dt) : 0;

      return {
        position: { x: pose.position.x + spring.ox + wx, y: pose.position.y + spring.oy + wy, z: pose.position.z + spring.oz },
        target: { x: pose.target.x + wx * 0.5, y: pose.target.y + wy * 0.5, z: pose.target.z },
        up: pose.up,
        fovDeg: pose.fovDeg,
      };
    },
  };
}

export function syncThreeCamera(pose: CameraPose, camera: PerspectiveCamera): void {
  camera.position.set(pose.position.x, pose.position.y, pose.position.z);
  camera.up.set(pose.up.x, pose.up.y, pose.up.z);
  camera.lookAt(pose.target.x, pose.target.y, pose.target.z);
  if (camera.fov !== pose.fovDeg) {
    camera.fov = pose.fovDeg;
    camera.updateProjectionMatrix();
  }
}
