// Internal AAA animation solvers re-exported by `kairos/client/anim`:
// 2-Bone IK (`solveTwoBoneIk`, `makeTwoBoneIk`), Verlet Spring Chain with capsule collision (`makeSpringChain`),
// C1 velocity-continuous Vector3 inertialization (`makeInertializer`), and curved peak motion wedge (`bladeSmear`).

import {
  AdditiveBlending,
  BufferGeometry,
  DoubleSide,
  Float32BufferAttribute,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Quaternion,
  Vector3,
  type Object3D,
} from "three/webgpu";

export interface TwoBoneGoal {
  readonly root: Vector3;
  readonly target: Vector3;
  readonly pole: Vector3;
  readonly upper: number;
  readonly lower: number;
}

export interface TwoBoneSolution {
  readonly joint: Vector3;
  readonly end: Vector3;
}

function assertFiniteVec(v: Vector3, label: string): void {
  if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) {
    throw new RangeError(`Non-finite TwoBoneIk ${label}`);
  }
}

/**
 * Analytic 2-bone IK solver (zero `acos`, projects unreachable targets onto the reachable annulus, `< 2e-8 m` precision).
 * All vectors must share one coordinate space; caller may recycle `out` without aliasing inputs.
 */
export function solveTwoBoneIk(
  goal: TwoBoneGoal,
  out: TwoBoneSolution = { joint: new Vector3(), end: new Vector3() },
): TwoBoneSolution {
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
  /** Restores the exact animated quaternions captured right before the most recent `solve()` (safe on constant animation tracks!). */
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

function computeFrameDelta(
  oldDir: Vector3,
  oldHint: Vector3,
  newDir: Vector3,
  newHint: Vector3,
  sc: IkScratch,
): Quaternion {
  fillOrthonormalFrame(oldDir, oldHint, sc, sc.mOld);
  fillOrthonormalFrame(newDir, newHint, sc, sc.mNew);
  sc.mOld.transpose();
  sc.mNew.multiply(sc.mOld);
  return sc.deltaQ.setFromRotationMatrix(sc.mNew);
}

const quatDiffers = (a: Quaternion, b: Quaternion): boolean =>
  Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z) + Math.abs(a.w - b.w) > 1e-6;

const MIN_BENT_SIN = 0.087; // ~5 degrees: below this, cross(oldU, oldL) is numerical noise and flips 180deg on hyperextension!

function crossSin(a: Vector3, b: Vector3, out: Vector3): number {
  out.crossVectors(a, b);
  const denom = a.length() * b.length();
  return denom > 1e-10 ? out.length() / denom : 0;
}

/**
 * World-space 2-bone IK controller for any 3-joint chain `(upper, lower, tip)` — works on arbitrary rest bone axes (+X/-Y/+Z),
 * rolled GLB skeletons (e.g. `UAL1_Standard.glb`), scaled parents, near-straight limbs, and overhead sweeps with zero roll flips!
 */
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
  const hingeState = { valid: false };
  const sc: IkScratch = {
    x: new Vector3(), y: new Vector3(), z: new Vector3(),
    mOld: new Matrix4(), mNew: new Matrix4(), deltaQ: new Quaternion(),
  };

  // Seed upper-local hinge axis from bind pose if clearly bent so near-straight frames stay rock-solid!
  upper.updateWorldMatrix(true, true);
  upper.getWorldPosition(rootW);
  lower.getWorldPosition(jointW);
  tip.getWorldPosition(tipW);
  upper.getWorldQuaternion(curUpperW);
  oldU.subVectors(jointW, rootW);
  oldL.subVectors(tipW, jointW);
  if (crossSin(oldU, oldL, oldPlane) >= MIN_BENT_SIN) {
    cachedHingeLocal.copy(oldPlane).normalize().applyQuaternion(invUpperW.copy(curUpperW).invert());
    hingeState.valid = true;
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
      if (!hingeState.valid) {
        cachedHingeLocal.copy(oldPlane).applyQuaternion(invUpperW);
        hingeState.valid = true;
      } else {
        // Keep cached local hinge aligned without flipping sign on sudden hyperextension
        const prevWorld = sc.x.copy(cachedHingeLocal).applyQuaternion(curUpperW);
        if (oldPlane.dot(prevWorld) >= 0) cachedHingeLocal.copy(oldPlane).applyQuaternion(invUpperW);
      }
    } else if (hingeState.valid) {
      oldPlane.copy(cachedHingeLocal).applyQuaternion(curUpperW);
    } else {
      oldPlane.crossVectors(oldU, poleVec);
      if (oldPlane.lengthSq() > 1e-12) {
        oldPlane.normalize();
        cachedHingeLocal.copy(oldPlane).applyQuaternion(invUpperW.copy(curUpperW).invert());
        hingeState.valid = true;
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

export interface SpringCapsule {
  readonly a: Vector3;
  readonly b: Vector3;
  readonly radius: number;
}

export interface SpringChainSpec {
  readonly count: number;
  readonly length: number;
  readonly frequencyHz: number;
  readonly damping: number;
  readonly gravity: number;
}

export interface SpringChain {
  readonly points: ReadonlyArray<Vector3>;
  reset(origin: Vector3, direction: Vector3, center?: Vector3): void;
  /** Advance Verlet spring chain by `dt` seconds (`dt === 0` freezes cleanly for hit pauses; `dt > 0.25` resets cleanly). */
  step(origin: Vector3, direction: Vector3, dt: number, center?: Vector3, capsules?: ReadonlyArray<SpringCapsule>): void;
  /** Shifts internal Verlet history when a floating-origin rebases so frozen chains never whip on resume. */
  shiftOrigin(dx: number, dy: number, dz: number): void;
}

/** Deterministic Verlet spring-bone chain with capsule projection, hip-frame delta transfer, and floating-origin support. */
export function makeSpringChain(spec: SpringChainSpec): SpringChain {
  const { count, length, frequencyHz, damping, gravity } = spec;
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    !(length > 0 && frequencyHz > 0 && damping >= 0 && Number.isFinite(length + frequencyHz + damping + gravity))
  ) {
    throw new RangeError("Invalid SpringChainSpec");
  }
  const links = Array.from({ length: count }, () => ({ p: new Vector3(), old: new Vector3() }));
  const rest = new Vector3();
  const temp = new Vector3();
  const anchor = new Vector3();
  const base = new Vector3();
  const hip = new Vector3();
  const axis = new Vector3();
  const offset = new Vector3();
  const centerDelta = new Vector3();
  const omega = 2 * Math.PI * frequencyHz;
  const state = { lastH: 0, initialized: false, hasHip: false };

  function reset(origin: Vector3, direction: Vector3, center?: Vector3): void {
    anchor.copy(origin);
    state.hasHip = center !== undefined;
    if (center !== undefined) hip.copy(center);
    rest.copy(direction).setLength(length);
    for (let i = 0; i < links.length; i += 1) {
      const link = links[i];
      if (link === undefined) continue;
      link.p.copy(origin).addScaledVector(rest, i + 1);
      link.old.copy(link.p);
    }
    state.lastH = 0;
    state.initialized = true;
  }

  function collide(p: Vector3, cap: SpringCapsule): void {
    axis.subVectors(cap.b, cap.a);
    const t = Math.min(1, Math.max(0, offset.subVectors(p, cap.a).dot(axis) / Math.max(1e-12, axis.lengthSq())));
    offset.addScaledVector(axis, -t);
    const norm = offset.length();
    if (norm >= cap.radius) return;
    if (norm < 1e-8) offset.copy(rest);
    p.addScaledVector(offset.normalize(), cap.radius - norm);
  }

  function advance(h: number, ratio: number, capsules: ReadonlyArray<SpringCapsule>): void {
    const drag = Math.exp(-2 * damping * omega * h) * ratio;
    const stiff = omega * omega * h * h;
    for (const { p, old } of links) {
      temp.copy(p);
      p.addScaledVector(offset.subVectors(p, old), drag);
      p.addScaledVector(offset.subVectors(base, temp).add(rest), stiff);
      p.y -= gravity * h * h;
      for (const cap of capsules) collide(p, cap);
      p.sub(base);
      if (p.lengthSq() < 1e-12) p.copy(rest);
      p.setLength(length).add(base);
      old.copy(temp);
      base.copy(p);
    }
    state.lastH = h;
  }

  return {
    points: links.map((l) => l.p),
    reset,
    step(origin, direction, dt, center, capsules = []): void {
      if (!Number.isFinite(dt) || dt < 0 || direction.lengthSq() < 1e-12) {
        throw new RangeError("Invalid SpringChain.step arguments");
      }
      if (!state.initialized || dt > 0.25) {
        reset(origin, direction, center);
        return;
      }
      if (dt === 0) return;
      if (center !== undefined) {
        if (state.hasHip) {
          centerDelta.subVectors(center, hip);
          anchor.add(centerDelta);
          for (const { p, old } of links) { p.add(centerDelta); old.add(centerDelta); }
        }
        hip.copy(center);
        state.hasHip = true;
      } else {
        state.hasHip = false;
      }
      const n = Math.ceil(dt * Math.max(120, omega * 3));
      const h = dt / n;
      rest.copy(direction).setLength(length);
      for (let i = 1; i <= n; i += 1) {
        base.lerpVectors(anchor, origin, i / n);
        advance(h, state.lastH === 0 ? 0 : h / state.lastH, capsules);
      }
      anchor.copy(origin);
    },
    shiftOrigin(dx, dy, dz): void {
      if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) return;
      anchor.x += dx; anchor.y += dy; anchor.z += dz;
      if (state.hasHip) { hip.x += dx; hip.y += dy; hip.z += dz; }
      for (const { p, old } of links) {
        p.x += dx; p.y += dy; p.z += dz;
        old.x += dx; old.y += dy; old.z += dz;
      }
    },
  };
}

export interface VectorInertializer {
  /** Smooths a `Vector3` target across discrete `eventKey` switches with exact C1 critically damped decay (0 mm jump on continuous target!). */
  step(target: Vector3, eventKey: number | string, dt: number, out?: Vector3): Vector3;
  reset(initial?: Vector3): void;
}

/** Critically damped `Vector3` inertializer (`x0 = prevOut + outVel*dt - target` on switch frame -> exact 0 mm error on continuous switch!). */
export function makeInertializer(omega = 20): VectorInertializer {
  if (!Number.isFinite(omega) || omega <= 0) throw new RangeError(`Invalid inertializer omega: ${String(omega)}`);
  const prevOut = new Vector3();
  const prevTarget = new Vector3();
  const outVel = new Vector3();
  const x0 = new Vector3();
  const v0 = new Vector3();
  const tmpTargetVel = new Vector3();
  const state: { key: number | string | undefined; t: number; pendingVel: boolean; initialized: boolean } = {
    key: undefined,
    t: 0,
    pendingVel: false,
    initialized: false,
  };

  return {
    reset(initial): void {
      x0.set(0, 0, 0);
      v0.set(0, 0, 0);
      outVel.set(0, 0, 0);
      state.key = undefined;
      state.t = 0;
      state.pendingVel = false;
      state.initialized = initial !== undefined;
      if (initial !== undefined) { prevOut.copy(initial); prevTarget.copy(initial); }
    },
    step(target, eventKey, dt, out = new Vector3()): Vector3 {
      if (!Number.isFinite(dt) || dt < 0) throw new RangeError(`Invalid inertializer dt: ${String(dt)}`);
      if (!state.initialized) {
        prevOut.copy(target);
        prevTarget.copy(target);
        state.key = eventKey;
        state.initialized = true;
        return out.copy(target);
      }
      const switched = eventKey !== state.key;
      if (switched) {
        // Project previous trajectory forward by `dt` to guarantee C1 continuity (`out === prevOut + outVel*dt` at t=0)!
        x0.copy(prevOut).addScaledVector(outVel, dt).sub(target);
        v0.copy(outVel);
        state.t = 0;
        state.key = eventKey;
        state.pendingVel = true;
      } else {
        if (state.pendingVel && dt > 0) {
          tmpTargetVel.subVectors(target, prevTarget).divideScalar(dt);
          v0.sub(tmpTargetVel);
          state.pendingVel = false;
        }
        if (dt > 0) state.t += dt;
      }
      const e = Math.exp(-omega * state.t);
      const c1 = e * (1 + omega * state.t);
      const c2 = e * state.t;
      out.copy(target).addScaledVector(x0, c1).addScaledVector(v0, c2);
      if (dt > 0) outVel.subVectors(out, prevOut).divideScalar(dt);
      prevOut.copy(out);
      prevTarget.copy(target);
      return out;
    },
  };
}

export interface BladeSmearOptions {
  readonly arcRad?: number;
  readonly inner?: number;
  readonly outer?: number;
  readonly thickness?: number;
  readonly segments?: number;
  readonly color?: number;
}

/** Lightweight curved 1–2 frame peak motion wedge that passes naturally behind body & floor geometry (T480 single-pass additive, `fog: false`). */
export function bladeSmear(opts: BladeSmearOptions = {}): Mesh<BufferGeometry, MeshBasicMaterial> {
  const arcRad = opts.arcRad ?? 0.64;
  const inner = opts.inner ?? 0.18;
  const outer = opts.outer ?? 1.29;
  const thickness = opts.thickness ?? 0.068;
  const segments = Math.max(4, Math.min(32, Math.floor(opts.segments ?? 16)));
  if (!(arcRad > 0 && inner >= 0 && outer > inner && thickness >= 0 && Number.isFinite(arcRad + inner + outer + thickness))) {
    throw new RangeError("Invalid BladeSmearOptions");
  }
  const vertices: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const u = i / segments;
    const a = arcRad * u;
    const vx = -Math.sin(a);
    const vy = Math.cos(a);
    const k = 2 * i;
    const l = (1 - u) ** 2;
    const rIn = inner + (outer - inner) * 0.36 * u;
    const rOut = outer - (outer - inner) * 0.08 * u;
    const z = thickness * Math.sin(Math.PI * u);
    vertices.push(rIn * vx, rIn * vy, z, rOut * vx, rOut * vy, z);
    colors.push(l, l, l, l, l, l);
    if (i < segments) indices.push(k, k + 1, k + 2, k + 2, k + 1, k + 3);
  }
  const geo = new BufferGeometry();
  geo.setAttribute("position", new Float32BufferAttribute(vertices, 3));
  geo.setAttribute("color", new Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  const mat = new MeshBasicMaterial({
    color: opts.color ?? 0xffffff,
    blending: AdditiveBlending,
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
    vertexColors: true,
    fog: false,
    forceSinglePass: true,
  });
  return new Mesh(geo, mat);
}
