// kairos/client/camera — Genre-agnostic composable CameraStack (CameraPose !== InputBasis with latch + sub-stepped stable damped spring & oscillation).

import type { PerspectiveCamera } from "three";
import type { Vec3 } from "../protocol/volume.ts";
import type { CameraOrigin } from "./renderer.ts";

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

export interface CameraStack {
  addLayer(layer: CameraLayer): void;
  removeLayer(id: string): void;
  addImpulse(x: number, y: number, z: number, stiffness?: number, damping?: number): void;
  addOscillation(amplitude: number, frequencyHz?: number, decay?: number): void;
  latchInputBasis(): void;
  releaseInputBasis(): void;
  step(basePose: CameraPose, dtSec: number): CameraPose;
  readonly pose: CameraPose;
  readonly inputBasis: InputBasis;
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

interface OscillationState {
  amplitude: number;
  frequencyHz: number;
  decay: number;
  phase: number;
}

function basisFromPose(pose: CameraPose): InputBasis {
  const dx = pose.target.x - pose.position.x;
  const dz = pose.target.z - pose.position.z;
  const len = Math.hypot(dx, dz);
  if (len <= 1e-6) {
    // Right-handed Y-up default: forward = (0, 0, -1), right = cross(forward, up) = (1, 0, 0)
    return { forwardX: 0, forwardZ: -1, rightX: 1, rightZ: 0 };
  }
  const fx = dx / len;
  const fz = dz / len;
  return { forwardX: fx, forwardZ: fz, rightX: -fz, rightZ: fx };
}

const MAX_SPRING_SUBSTEP = 1 / 120;

function stepSpring(sp: SpringState, dtSec: number): void {
  let rem = dtSec;
  while (rem > 0) {
    const h = Math.min(rem, MAX_SPRING_SUBSTEP);
    rem -= h;
    const ax = -sp.stiffness * sp.ox - sp.damping * sp.vx;
    const ay = -sp.stiffness * sp.oy - sp.damping * sp.vy;
    const az = -sp.stiffness * sp.oz - sp.damping * sp.vz;
    sp.vx += ax * h;
    sp.vy += ay * h;
    sp.vz += az * h;
    sp.ox += sp.vx * h;
    sp.oy += sp.vy * h;
    sp.oz += sp.vz * h;
  }
  if (Math.hypot(sp.ox, sp.oy, sp.oz) < 1e-4 && Math.hypot(sp.vx, sp.vy, sp.vz) < 1e-4) {
    sp.ox = 0;
    sp.oy = 0;
    sp.oz = 0;
    sp.vx = 0;
    sp.vy = 0;
    sp.vz = 0;
  }
}

function stepOscillation(osc: OscillationState, dtSec: number): Vec3 {
  if (osc.amplitude <= 1e-4) {
    osc.amplitude = 0;
    return { x: 0, y: 0, z: 0 };
  }
  osc.phase += dtSec * osc.frequencyHz * Math.PI * 2;
  const mag = osc.amplitude;
  osc.amplitude *= Math.exp(-osc.decay * dtSec);
  return {
    x: Math.sin(osc.phase) * mag,
    y: Math.cos(osc.phase * 1.37) * mag * 0.6,
    z: Math.sin(osc.phase * 0.73) * mag * 0.4,
  };
}

export function makeCameraStack(initialPose: CameraPose): CameraStack {
  const layers: CameraLayer[] = [];
  let currentPose: CameraPose = initialPose;
  let currentBasis: InputBasis = basisFromPose(initialPose);
  let basisLatched = false;

  const spring: SpringState = { ox: 0, oy: 0, oz: 0, vx: 0, vy: 0, vz: 0, stiffness: 180, damping: 22 };
  const osc: OscillationState = { amplitude: 0, frequencyHz: 24, decay: 12, phase: 0 };

  return {
    addLayer(layer: CameraLayer): void {
      const existing = layers.findIndex((item) => item.id === layer.id);
      if (existing >= 0) layers.splice(existing, 1);
      layers.push(layer);
      layers.sort((a, b) => a.priority - b.priority);
    },
    removeLayer(id: string): void {
      const idx = layers.findIndex((item) => item.id === id);
      if (idx >= 0) layers.splice(idx, 1);
    },
    addImpulse(x: number, y: number, z: number, stiffness = 180, damping = 22): void {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new RangeError("Camera impulse must be finite");
      }
      if (!Number.isFinite(stiffness) || stiffness < 0 || !Number.isFinite(damping) || damping < 0) {
        throw new RangeError("Camera spring stiffness/damping must be finite and >= 0");
      }
      spring.vx += x;
      spring.vy += y;
      spring.vz += z;
      spring.stiffness = stiffness;
      spring.damping = damping;
    },
    addOscillation(amplitude: number, frequencyHz = 24, decay = 12): void {
      if (!Number.isFinite(amplitude) || amplitude < 0 || !Number.isFinite(frequencyHz) || frequencyHz < 0 || !Number.isFinite(decay) || decay < 0) {
        throw new RangeError("Camera oscillation parameters must be finite and >= 0");
      }
      osc.amplitude = Math.max(osc.amplitude, amplitude);
      osc.frequencyHz = frequencyHz;
      osc.decay = decay;
    },
    latchInputBasis(): void {
      basisLatched = true;
    },
    releaseInputBasis(): void {
      basisLatched = false;
      currentBasis = basisFromPose(currentPose);
    },
    step(basePose: CameraPose, dtSec: number): CameraPose {
      const clampedDt = Math.max(0, Math.min(0.1, Number.isFinite(dtSec) ? dtSec : 0));
      let pose = basePose;
      for (const layer of layers) pose = layer.evaluate(pose, clampedDt);
      if (!basisLatched) currentBasis = basisFromPose(pose);

      stepSpring(spring, clampedDt);
      const jitter = stepOscillation(osc, clampedDt);
      const dx = spring.ox + jitter.x;
      const dy = spring.oy + jitter.y;
      const dz = spring.oz + jitter.z;

      currentPose = {
        position: { x: pose.position.x + dx, y: pose.position.y + dy, z: pose.position.z + dz },
        target: { x: pose.target.x + dx, y: pose.target.y + dy, z: pose.target.z + dz },
        up: pose.up,
        fovDeg: pose.fovDeg,
      };
      return currentPose;
    },
    get pose(): CameraPose {
      return currentPose;
    },
    get inputBasis(): InputBasis {
      return currentBasis;
    },
  };
}

export function syncThreeCamera(pose: CameraPose, origin: CameraOrigin, camera: PerspectiveCamera): void {
  camera.position.set(origin.toLocalX(pose.position.x), origin.toLocalY(pose.position.y), origin.toLocalZ(pose.position.z));
  camera.up.set(pose.up.x, pose.up.y, pose.up.z);
  camera.lookAt(origin.toLocalX(pose.target.x), origin.toLocalY(pose.target.y), origin.toLocalZ(pose.target.z));
  if (camera.fov !== pose.fovDeg) {
    camera.fov = pose.fovDeg;
    camera.updateProjectionMatrix();
  }
}
