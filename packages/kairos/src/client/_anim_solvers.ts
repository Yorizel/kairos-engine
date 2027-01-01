// Internal 3D animation solvers re-exported by `kairos/three`:
// World-space 2-Bone IK (`makeTwoBoneIk`) and C1 velocity-continuous Vector3 inertialization (`makeInertializer`).

import { Matrix4, Quaternion, Vector3, type Object3D } from "three/webgpu";

interface TwoBoneGoal {
  readonly root: Vector3;
  readonly target: Vector3;
  readonly pole: Vector3;
  readonly upper: number;
  readonly lower: number;
}

interface TwoBoneSolution {
  readonly joint: Vector3;
  readonly end: Vector3;
}

function assertFiniteVec(v: Vector3, label: string): void {
  if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) {
    throw new RangeError(`Non-finite TwoBoneIk ${label}`);
  }
}

function solveTwoBoneIk(goal: TwoBoneGoal, out: TwoBoneSolution): TwoBoneSolution {
  const { root, target, pole, upper: a, lower: b } = goal;
  if (!(a > 0 && b > 0 && Number.isFinite(a + b))) throw new RangeError("TwoBoneIk requires positive finite upper/lower lengths");
  assertFiniteVec(root, "root");
  assertFiniteVec(target, "target");
  assertFiniteVec(pole, "pole");

  const axis = out.end.subVectors(target, root);
  const length = axis.length();
  if (length < 1e-9) axis.set(0, -1, 0);
  else axis.divideScalar(length);

  const d = Math.min(a + b, Math.max(Math.abs(a - b), length));
  const along = d === 0 ? 0 : (d * d + (a - b) * (a + b)) / (2 * d);
  const bend = out.joint.subVectors(pole, root);
  bend.addScaledVector(axis, -bend.dot(axis));
  if (bend.lengthSq() < 1e-12) {
    if (Math.abs(axis.x) < 0.8) bend.set(1, 0, 0);
    else bend.set(0, 0, 1);
    bend.addScaledVector(axis, -bend.dot(axis));
  }
  bend.setLength(Math.sqrt(Math.max(0, a * a - along * along))).addScaledVector(axis, along).add(root);
  axis.multiplyScalar(d).add(root);
  return out;
}

export interface TwoBoneIkRig {
  /** Solves world-space IK using delta frames from the current animated pose (zero twist on real GLB skeletons, safe on scaled parents & overhead arcs). */
  solve(target: Vector3, pole: Vector3, tipWorldRot?: Quaternion): Vector3;
  /** Restores the exact animated quaternions captured right before the most recent `solve()`. */
  release(): void;
}

interface IkScratch {
  readonly x: Vector3;
  readonly y: Vector3;
  readonly z: Vector3;
  readonly mOld: Matrix4;
  readonly mNew: Matrix4;
  readonly deltaQ: Quaternion;
}

function fillOrthonormalFrame(dir: Vector3, hint: Vector3, sc: IkScratch, out: Matrix4): void {
  sc.y.copy(dir).normalize();
  sc.z.copy(hint).addScaledVector(sc.y, -hint.dot(sc.y));
  if (sc.z.lengthSq() < 1e-10) {
    sc.z.set(Math.abs(sc.y.x) < 0.8 ? 1 : 0, 0, Math.abs(sc.y.x) < 0.8 ? 0 : 1);
    sc.z.addScaledVector(sc.y, -sc.z.dot(sc.y));
  }
  sc.z.normalize();
  sc.x.crossVectors(sc.y, sc.z).normalize();
  out.makeBasis(sc.x, sc.y, sc.z);
}

function computeFrameDelta(oldDir: Vector3, oldHint: Vector3, newDir: Vector3, newHint: Vector3, sc: IkScratch): Quaternion {
  fillOrthonormalFrame(oldDir, oldHint, sc, sc.mOld);
  fillOrthonormalFrame(newDir, newHint, sc, sc.mNew);
  sc.mOld.transpose();
  sc.mNew.multiply(sc.mOld);
  return sc.deltaQ.setFromRotationMatrix(sc.mNew);
}

const quatDiffers = (a: Quaternion, b: Quaternion): boolean =>
  Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z) + Math.abs(a.w - b.w) > 1e-6;

const MIN_BENT_SIN = 0.087;

function crossSin(a: Vector3, b: Vector3, out: Vector3): number {
  out.crossVectors(a, b);
  const denom = a.length() * b.length();
  return denom > 1e-10 ? out.length() / denom : 0;
}

/** World-space 2-bone IK controller for any 3-joint chain `(upper, lower, tip)` — works on arbitrary rest bone axes & rolled GLB skeletons. */
export function makeTwoBoneIk(upper: Object3D, lower: Object3D, tip: Object3D): TwoBoneIkRig {
  const saved = { upper: upper.quaternion.clone(), lower: lower.quaternion.clone(), tip: tip.quaternion.clone(), active: false };
  const lastWritten = { upper: upper.quaternion.clone(), lower: lower.quaternion.clone(), tip: tip.quaternion.clone() };
  const out: TwoBoneSolution = { joint: new Vector3(), end: new Vector3() };
  const rootW = new Vector3();
  const jointW = new Vector3();
  const tipW = new Vector3();
  const parentQ = new Quaternion();
  const curUpperW = new Quaternion();
  const curLowerW = new Quaternion();
  const invUpperW = new Quaternion();
  const newUpperW = new Quaternion();
  const newLowerW = new Quaternion();
  const oldU = new Vector3();
  const oldL = new Vector3();
  const newU = new Vector3();
  const newL = new Vector3();
  const oldPlane = new Vector3();
  const newPlane = new Vector3();
  const poleVec = new Vector3();
  const cachedHingeLocal = new Vector3();
  let hingeValid = false;
  const sc: IkScratch = {
    x: new Vector3(), y: new Vector3(), z: new Vector3(),
    mOld: new Matrix4(), mNew: new Matrix4(), deltaQ: new Quaternion(),
  };

  upper.updateWorldMatrix(true, true);
  upper.getWorldPosition(rootW);
  lower.getWorldPosition(jointW);
  tip.getWorldPosition(tipW);
  upper.getWorldQuaternion(curUpperW);
  oldU.subVectors(jointW, rootW);
  oldL.subVectors(tipW, jointW);
  if (crossSin(oldU, oldL, oldPlane) >= MIN_BENT_SIN) {
    cachedHingeLocal.copy(oldPlane).normalize().applyQuaternion(invUpperW.copy(curUpperW).invert());
    hingeValid = true;
  }

  function syncAnimatedSnapshot(): void {
    if (!saved.active || quatDiffers(upper.quaternion, lastWritten.upper)) saved.upper.copy(upper.quaternion);
    else upper.quaternion.copy(saved.upper);
    if (!saved.active || quatDiffers(lower.quaternion, lastWritten.lower)) saved.lower.copy(lower.quaternion);
    else lower.quaternion.copy(saved.lower);
    if (!saved.active || quatDiffers(tip.quaternion, lastWritten.tip)) saved.tip.copy(tip.quaternion);
    else tip.quaternion.copy(saved.tip);
    saved.active = true;
  }

  function resolvePlanePair(): void {
    const newSin = crossSin(newU, newL, newPlane);
    if (newSin < 1e-4) newPlane.crossVectors(newU, poleVec);
    if (newPlane.lengthSq() > 1e-12) newPlane.normalize();

    const oldSin = crossSin(oldU, oldL, oldPlane);
    if (oldSin >= MIN_BENT_SIN) {
      oldPlane.normalize();
      invUpperW.copy(curUpperW).invert();
      if (!hingeValid) {
        cachedHingeLocal.copy(oldPlane).applyQuaternion(invUpperW);
        hingeValid = true;
      } else {
        const prevWorld = sc.x.copy(cachedHingeLocal).applyQuaternion(curUpperW);
        if (oldPlane.dot(prevWorld) >= 0) cachedHingeLocal.copy(oldPlane).applyQuaternion(invUpperW);
      }
    } else if (hingeValid) {
      oldPlane.copy(cachedHingeLocal).applyQuaternion(curUpperW);
    } else {
      oldPlane.crossVectors(oldU, poleVec);
      if (oldPlane.lengthSq() > 1e-12) {
        oldPlane.normalize();
        cachedHingeLocal.copy(oldPlane).applyQuaternion(invUpperW.copy(curUpperW).invert());
        hingeValid = true;
      }
    }
    if (oldPlane.lengthSq() < 1e-10) oldPlane.copy(newPlane);
    if (newPlane.lengthSq() < 1e-10) newPlane.copy(oldPlane);
  }

  return {
    solve(target, pole, tipWorldRot): Vector3 {
      syncAnimatedSnapshot();
      upper.updateWorldMatrix(true, true);
      upper.getWorldPosition(rootW);
      lower.getWorldPosition(jointW);
      tip.getWorldPosition(tipW);
      upper.getWorldQuaternion(curUpperW);
      lower.getWorldQuaternion(curLowerW);
      const upperLen = Math.max(1e-5, rootW.distanceTo(jointW));
      const lowerLen = Math.max(1e-5, jointW.distanceTo(tipW));

      solveTwoBoneIk({ root: rootW, target, pole, upper: upperLen, lower: lowerLen }, out);
      if (upper.parent !== null) upper.parent.getWorldQuaternion(parentQ);
      else parentQ.identity();

      oldU.subVectors(jointW, rootW);
      oldL.subVectors(tipW, jointW);
      newU.subVectors(out.joint, rootW);
      newL.subVectors(out.end, out.joint);
      poleVec.subVectors(pole, rootW);
      resolvePlanePair();

      newUpperW.copy(computeFrameDelta(oldU, oldPlane, newU, newPlane, sc)).multiply(curUpperW);
      upper.quaternion.copy(parentQ).invert().multiply(newUpperW);

      newLowerW.copy(computeFrameDelta(oldL, oldPlane, newL, newPlane, sc)).multiply(curLowerW);
      lower.quaternion.copy(newUpperW).invert().multiply(newLowerW);

      if (tipWorldRot !== undefined) tip.quaternion.copy(newLowerW).invert().multiply(tipWorldRot);

      lastWritten.upper.copy(upper.quaternion);
      lastWritten.lower.copy(lower.quaternion);
      lastWritten.tip.copy(tip.quaternion);
      upper.updateWorldMatrix(false, true);
      return out.end;
    },
    release(): void {
      if (!saved.active) return;
      upper.quaternion.copy(saved.upper);
      lower.quaternion.copy(saved.lower);
      tip.quaternion.copy(saved.tip);
      saved.active = false;
      upper.updateWorldMatrix(false, true);
    },
  };
}

export interface VectorInertializer {
  /** Smooths a `Vector3` target across discrete `eventKey` switches with exact C1 critically damped decay. */
  step(target: Vector3, eventKey: number | string, dt: number, out?: Vector3): Vector3;
  reset(initial?: Vector3): void;
}

/** Critically damped `Vector3` inertializer (`x0 = prevOut + outVel*dt - target` on switch frame -> exact 0 mm jump!). */
export function makeInertializer(omega = 20): VectorInertializer {
  if (!Number.isFinite(omega) || omega <= 0) throw new RangeError(`Invalid inertializer omega: ${String(omega)}`);
  const prevOut = new Vector3();
  const prevTarget = new Vector3();
  const outVel = new Vector3();
  const x0 = new Vector3();
  const v0 = new Vector3();
  const tmpTargetVel = new Vector3();
  let key: number | string | undefined;
  let t = 0;
  let pendingVel = false;
  let initialized = false;

  return {
    reset(initial): void {
      x0.set(0, 0, 0);
      v0.set(0, 0, 0);
      outVel.set(0, 0, 0);
      key = undefined;
      t = 0;
      pendingVel = false;
      initialized = initial !== undefined;
      if (initial !== undefined) { prevOut.copy(initial); prevTarget.copy(initial); }
    },
    step(target, eventKey, dt, out = new Vector3()): Vector3 {
      if (!Number.isFinite(dt) || dt < 0) throw new RangeError(`Invalid inertializer dt: ${String(dt)}`);
      if (!initialized) {
        prevOut.copy(target);
        prevTarget.copy(target);
        key = eventKey;
        initialized = true;
        return out.copy(target);
      }
      if (eventKey !== key) {
        x0.copy(prevOut).addScaledVector(outVel, dt).sub(target);
        v0.copy(outVel);
        t = 0;
        key = eventKey;
        pendingVel = true;
      } else {
        if (pendingVel && dt > 0) {
          tmpTargetVel.subVectors(target, prevTarget).divideScalar(dt);
          v0.sub(tmpTargetVel);
          pendingVel = false;
        }
        if (dt > 0) t += dt;
      }
      const e = Math.exp(-omega * t);
      const c1 = e * (1 + omega * t);
      const c2 = e * t;
      out.copy(target).addScaledVector(x0, c1).addScaledVector(v0, c2);
      if (dt > 0) outVel.subVectors(out, prevOut).divideScalar(dt);
      prevOut.copy(out);
      prevTarget.copy(target);
      return out;
    },
  };
}
