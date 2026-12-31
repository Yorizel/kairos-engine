// kairos/testing/motion — Pure headless motion quality metrics (foot slip, camera jerk + aim whip, pose jumps) with strict finite validation.

import type { Vec3 } from "../protocol/volume.ts";

export interface MotionCameraSample {
  readonly position: Vec3;
  readonly target?: Vec3;
  readonly up?: Vec3;
  readonly fovDeg: number;
}

export interface MotionPoseSample {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
}

export interface FootSlipSample {
  readonly x: number;
  readonly z: number;
  readonly grounded: boolean;
  readonly animSpeed: number;
  readonly dtSec: number;
}

export interface FootSlipReport {
  readonly maxSlipSpeed: number;
  readonly avgSlipSpeed: number;
  readonly slipDistance: number;
}

function assertFiniteNum(v: number, label: string): void {
  if (!Number.isFinite(v)) throw new RangeError(`Non-finite motion metric value "${label}": ${String(v)}`);
}

function assertFiniteVec3(v: Vec3, label: string): void {
  assertFiniteNum(v.x, `${label}.x`);
  assertFiniteNum(v.y, `${label}.y`);
  assertFiniteNum(v.z, `${label}.z`);
}

export function measureFootSlip(samples: ReadonlyArray<FootSlipSample>): FootSlipReport {
  for (const s of samples) {
    assertFiniteNum(s.x, "x");
    assertFiniteNum(s.z, "z");
    assertFiniteNum(s.animSpeed, "animSpeed");
    assertFiniteNum(s.dtSec, "dtSec");
  }
  if (samples.length < 2) return { maxSlipSpeed: 0, avgSlipSpeed: 0, slipDistance: 0 };
  const acc = { max: 0, sum: 0, dist: 0, count: 0 };
  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const cur = samples[i];
    if (prev === undefined || cur === undefined || !cur.grounded || cur.dtSec <= 0) continue;
    const moveSpeed = Math.hypot(cur.x - prev.x, cur.z - prev.z) / cur.dtSec;
    const slipSpeed = Math.abs(moveSpeed - Math.abs(cur.animSpeed));
    if (slipSpeed > acc.max) acc.max = slipSpeed;
    acc.sum += slipSpeed;
    acc.dist += slipSpeed * cur.dtSec;
    acc.count += 1;
  }
  return { maxSlipSpeed: acc.max, avgSlipSpeed: acc.count > 0 ? acc.sum / acc.count : 0, slipDistance: acc.dist };
}

export interface CameraJerkReport {
  readonly maxAccel: number;
  readonly maxJerk: number;
  readonly maxFovDelta: number;
  readonly maxLookAngleDeltaRad: number;
}

function aimAngleDelta(a: MotionCameraSample, b: MotionCameraSample): number {
  if (a.target === undefined || b.target === undefined) return 0;
  const ax = a.target.x - a.position.x; const ay = a.target.y - a.position.y; const az = a.target.z - a.position.z;
  const bx = b.target.x - b.position.x; const by = b.target.y - b.position.y; const bz = b.target.z - b.position.z;
  const la = Math.hypot(ax, ay, az);
  const lb = Math.hypot(bx, by, bz);
  if (la < 1e-6 || lb < 1e-6) return 0;
  const cos = Math.max(-1, Math.min(1, (ax * bx + ay * by + az * bz) / (la * lb)));
  return Math.acos(cos);
}

export function measureCameraJerk(poses: ReadonlyArray<MotionCameraSample>, dtSec: number): CameraJerkReport {
  if (!Number.isFinite(dtSec) || dtSec <= 0) throw new RangeError(`Invalid dtSec: ${String(dtSec)}`);
  for (const p of poses) {
    assertFiniteVec3(p.position, "position");
    if (p.target !== undefined) assertFiniteVec3(p.target, "target");
    assertFiniteNum(p.fovDeg, "fovDeg");
  }
  if (poses.length < 2) return { maxAccel: 0, maxJerk: 0, maxFovDelta: 0, maxLookAngleDeltaRad: 0 };
  const vels: Array<{ readonly x: number; readonly y: number; readonly z: number }> = [];
  const acc = { maxFov: 0, maxAccel: 0, maxJerk: 0, maxLook: 0 };
  for (let i = 1; i < poses.length; i += 1) {
    const a = poses[i - 1];
    const b = poses[i];
    if (a === undefined || b === undefined) continue;
    acc.maxFov = Math.max(acc.maxFov, Math.abs(b.fovDeg - a.fovDeg));
    acc.maxLook = Math.max(acc.maxLook, aimAngleDelta(a, b));
    vels.push({ x: (b.position.x - a.position.x) / dtSec, y: (b.position.y - a.position.y) / dtSec, z: (b.position.z - a.position.z) / dtSec });
  }
  const accels: Array<{ readonly x: number; readonly y: number; readonly z: number }> = [];
  for (let i = 1; i < vels.length; i += 1) {
    const a = vels[i - 1];
    const b = vels[i];
    if (a === undefined || b === undefined) continue;
    const ax = (b.x - a.x) / dtSec; const ay = (b.y - a.y) / dtSec; const az = (b.z - a.z) / dtSec;
    acc.maxAccel = Math.max(acc.maxAccel, Math.hypot(ax, ay, az));
    accels.push({ x: ax, y: ay, z: az });
  }
  for (let i = 1; i < accels.length; i += 1) {
    const a = accels[i - 1];
    const b = accels[i];
    if (a === undefined || b === undefined) continue;
    acc.maxJerk = Math.max(acc.maxJerk, Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) / dtSec);
  }
  return { maxAccel: acc.maxAccel, maxJerk: acc.maxJerk, maxFovDelta: acc.maxFov, maxLookAngleDeltaRad: acc.maxLook };
}

export interface PoseJumpReport {
  readonly maxStepDist: number;
  readonly maxYawJumpRad: number;
  readonly maxSpeed: number;
}

const wrapAngle = (a: number): number => Math.abs(Math.atan2(Math.sin(a), Math.cos(a)));

export function measurePoseJump(poses: ReadonlyArray<MotionPoseSample>, dtSec: number): PoseJumpReport {
  if (!Number.isFinite(dtSec) || dtSec <= 0) throw new RangeError(`Invalid dtSec: ${String(dtSec)}`);
  for (const p of poses) {
    assertFiniteNum(p.x, "x");
    assertFiniteNum(p.y, "y");
    assertFiniteNum(p.z, "z");
    assertFiniteNum(p.yaw, "yaw");
  }
  if (poses.length < 2) return { maxStepDist: 0, maxYawJumpRad: 0, maxSpeed: 0 };
  const acc = { maxDist: 0, maxYaw: 0 };
  for (let i = 1; i < poses.length; i += 1) {
    const a = poses[i - 1];
    const b = poses[i];
    if (a === undefined || b === undefined) continue;
    const d = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    const dy = wrapAngle(b.yaw - a.yaw);
    if (d > acc.maxDist) acc.maxDist = d;
    if (dy > acc.maxYaw) acc.maxYaw = dy;
  }
  return { maxStepDist: acc.maxDist, maxYawJumpRad: acc.maxYaw, maxSpeed: acc.maxDist / dtSec };
}
