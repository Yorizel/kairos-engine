// kairos/client/anim — Genre-agnostic declarative Rig (`defineRig`: single SkinnedMesh per surface with shared template geo/textures
// & per-instance cloned materials) & degree-keyframe Pose Animation (`defineClip`: independent rot/pos channels baked into THREE.AnimationClip).

import {
  AnimationClip,
  Bone,
  Euler,
  Float32BufferAttribute,
  Group,
  Matrix4,
  Object3D,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
  VectorKeyframeTrack,
  type BufferGeometry,
} from "three/webgpu";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { clone as cloneSkinned } from "three/addons/utils/SkeletonUtils.js";
import { buildPartGeometries, buildSurfaceMaterial, type ModelPart, type SurfaceSpec, type Vec3Tuple } from "./model.ts";
export {
  defineAnimGraph,
  type AnimEventSpec,
  type AnimGraph,
  type AnimGraphInstance,
  type AnimGraphSpec,
  type AnimParams,
  type AnimParamValue,
  type AnimStateMotion,
  type AnimTransitionSpec,
  type Blend1dPoint,
  type Blend2dPoint,
} from "./_anim_graph.ts";
export {
  retargetClip,
  sampleClipRootPath,
  type RetargetClipOptions,
  type RootMotionPath,
  type RootPathPoint,
} from "./_anim_retarget.ts";
export {
  bladeSmear,
  makeInertializer,
  makeSpringChain,
  makeTwoBoneIk,
  solveTwoBoneIk,
  type BladeSmearOptions,
  type SpringCapsule,
  type SpringChain,
  type SpringChainSpec,
  type TwoBoneGoal,
  type TwoBoneIkRig,
  type TwoBoneSolution,
  type VectorInertializer,
} from "./_anim_solvers.ts";

export interface JointSpec {
  readonly name: string;
  readonly at?: Vec3Tuple;
  readonly parts?: ReadonlyArray<ModelPart>;
  readonly sockets?: Readonly<Record<string, Vec3Tuple>>;
  readonly children?: ReadonlyArray<JointSpec>;
}

export interface RigSpec {
  readonly surfaces: Readonly<Record<string, SurfaceSpec>>;
  readonly root: JointSpec;
}

export type ClipEase = "linear" | "in" | "out" | "inOut";

export interface JointKeySpec {
  readonly at: number;
  readonly rot?: Vec3Tuple;
  readonly pos?: Vec3Tuple;
  readonly ease?: ClipEase;
}

export interface ClipSpec {
  readonly duration: number;
  readonly joints: Readonly<Record<string, ReadonlyArray<JointKeySpec>>>;
}

export interface Rig {
  readonly jointNames: ReadonlyArray<string>;
  readonly restPositions: ReadonlyMap<string, Vec3Tuple>;
  instantiate(clips?: ReadonlyArray<AnimationClip>): Group;
}

const VALID_JOINT_NAME = /^[A-Za-z0-9_]+$/u;
const DEG_TO_RAD = Math.PI / 180;
const EASE_SUBSAMPLES = 16;

const assertVec3Finite = (v: Vec3Tuple, label: string): void => {
  if (!Number.isFinite(v[0]) || !Number.isFinite(v[1]) || !Number.isFinite(v[2])) {
    throw new RangeError(`Non-finite rig/clip ${label}`);
  }
};

function easeValue(ease: ClipEase, t: number): number {
  const u = Math.max(0, Math.min(1, t));
  switch (ease) {
    case "linear": return u;
    case "in": return u * u * u;
    case "out": return 1 - (1 - u) ** 3;
    case "inOut": return u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2;
  }
}

function attachSkinWeights(geo: BufferGeometry, boneIndex: number, worldMat: Matrix4): BufferGeometry {
  geo.applyMatrix4(worldMat);
  const count = geo.getAttribute("position").count;
  const indices = new Uint16Array(count * 4);
  const weights = new Float32Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    indices[i * 4] = boneIndex;
    weights[i * 4] = 1;
  }
  geo.setAttribute("skinIndex", new Uint16BufferAttribute(indices, 4));
  geo.setAttribute("skinWeight", new Float32BufferAttribute(weights, 4));
  return geo;
}

interface BuildRigContext {
  readonly surfaces: Readonly<Record<string, SurfaceSpec>>;
  readonly bones: Bone[];
  readonly jointNames: string[];
  readonly restPositions: Map<string, Vec3Tuple>;
  readonly seenNames: Set<string>;
  readonly geosBySurface: Map<string, BufferGeometry[]>;
}

function attachJointSockets(sockets: Readonly<Record<string, Vec3Tuple>> | undefined, bone: Bone, ctx: BuildRigContext): void {
  for (const [sockName, pt] of Object.entries(sockets ?? {})) {
    if (!VALID_JOINT_NAME.test(sockName)) throw new RangeError(`Invalid socket name "${sockName}"`);
    if (ctx.seenNames.has(sockName) || Object.hasOwn(ctx.surfaces, sockName)) {
      throw new RangeError(`Socket name "${sockName}" collides with an existing joint, socket, or surface`);
    }
    ctx.seenNames.add(sockName);
    assertVec3Finite(pt, `socket.${sockName}`);
    const anchor = new Object3D();
    anchor.name = sockName;
    anchor.position.set(pt[0], pt[1], pt[2]);
    bone.add(anchor);
  }
}

function buildJointSubtree(spec: JointSpec, parent: Object3D, parentWorld: Matrix4, ctx: BuildRigContext): Bone {
  if (!VALID_JOINT_NAME.test(spec.name)) {
    throw new RangeError(`Invalid joint name "${spec.name}": must match /^[A-Za-z0-9_]+$/`);
  }
  if (ctx.seenNames.has(spec.name) || Object.hasOwn(ctx.surfaces, spec.name)) {
    throw new RangeError(`Joint name "${spec.name}" collides with an existing joint, socket, or surface in Rig`);
  }
  ctx.seenNames.add(spec.name);

  const at: Vec3Tuple = spec.at ?? [0, 0, 0];
  assertVec3Finite(at, `joint.${spec.name}.at`);
  const bone = new Bone();
  bone.name = spec.name;
  bone.position.set(at[0], at[1], at[2]);
  parent.add(bone);

  const boneIdx = ctx.bones.length;
  ctx.bones.push(bone);
  ctx.jointNames.push(spec.name);
  ctx.restPositions.set(spec.name, at);

  const worldMat = parentWorld.clone().multiply(new Matrix4().makeTranslation(at[0], at[1], at[2]));

  for (const part of spec.parts ?? []) {
    if (!Object.hasOwn(ctx.surfaces, part.surface)) {
      throw new RangeError(`Joint "${spec.name}" references unknown surface "${part.surface}"`);
    }
    const bucket = ctx.geosBySurface.get(part.surface) ?? [];
    ctx.geosBySurface.set(part.surface, bucket);
    for (const g of buildPartGeometries(part)) bucket.push(attachSkinWeights(g, boneIdx, worldMat));
  }

  attachJointSockets(spec.sockets, bone, ctx);
  for (const child of spec.children ?? []) buildJointSubtree(child, bone, worldMat, ctx);
  return bone;
}

export function defineRig(spec: RigSpec): Rig {
  const template = new Group();
  const ctx: BuildRigContext = {
    surfaces: spec.surfaces,
    bones: [],
    jointNames: [],
    restPositions: new Map(),
    seenNames: new Set(),
    geosBySurface: new Map(),
  };

  const rootBone = buildJointSubtree(spec.root, template, new Matrix4(), ctx);
  template.updateMatrixWorld(true);

  const skeleton = new Skeleton(ctx.bones);
  for (const [surfName, geos] of ctx.geosBySurface) {
    const surf = spec.surfaces[surfName];
    if (surf === undefined || geos.length === 0) continue;
    const merged = geos.length === 1 && geos[0] !== undefined ? geos[0] : mergeGeometries(geos, false);
    if (geos.length > 1) {
      for (const g of geos) g.dispose();
    }
    // Mark template geometry & procedural textures shared so despawning a lone instance never disposes template buffers!
    merged.userData.shared = true;
    const mat = buildSurfaceMaterial(surf);
    if (mat.map !== null) mat.map.userData.shared = true;
    if (mat.roughnessMap !== null) mat.roughnessMap.userData.shared = true;
    const skinned = new SkinnedMesh(merged, mat);
    skinned.name = surfName;
    skinned.frustumCulled = false;
    skinned.bind(skeleton);
    template.add(skinned);
  }
  if (rootBone.parent !== template) template.add(rootBone);

  return {
    jointNames: ctx.jointNames,
    restPositions: ctx.restPositions,
    instantiate(clips?: ReadonlyArray<AnimationClip>): Group {
      const cloned = cloneSkinned(template);
      const group = cloned instanceof Group ? cloned : (() => { const g = new Group(); g.add(cloned); return g; })();
      // Clone materials per instance so flash/emissive on one entity never bleeds into sibling instances!
      group.traverse((node) => {
        if (node instanceof SkinnedMesh && !Array.isArray(node.material)) node.material = node.material.clone();
      });
      if (clips !== undefined && clips.length > 0) group.animations = [...clips];
      return group;
    },
  };
}

const lerpTuple = (a: Vec3Tuple, b: Vec3Tuple, e: number): Vec3Tuple => [
  a[0] + (b[0] - a[0]) * e,
  a[1] + (b[1] - a[1]) * e,
  a[2] + (b[2] - a[2]) * e,
];

function degTupleToQuat(r: Vec3Tuple, euler: Euler, out: Quaternion): Quaternion {
  euler.set(r[0] * DEG_TO_RAD, r[1] * DEG_TO_RAD, r[2] * DEG_TO_RAD, "YXZ");
  return out.setFromEuler(euler);
}

function bakeRotTrack(jointName: string, keys: ReadonlyArray<{ readonly at: number; readonly val: Vec3Tuple; readonly ease: ClipEase }>, duration: number): QuaternionKeyframeTrack {
  const times: number[] = [];
  const quats: number[] = [];
  const euler = new Euler(0, 0, 0, "YXZ");
  const qA = new Quaternion();
  const qB = new Quaternion();
  const qCur = new Quaternion();
  const pushQuat = (t: number, q: Quaternion): void => {
    times.push(t);
    quats.push(q.x, q.y, q.z, q.w);
  };
  const first = keys[0];
  if (first !== undefined) pushQuat(first.at, degTupleToQuat(first.val, euler, qCur));
  for (let i = 1; i < keys.length; i += 1) {
    const a = keys[i - 1]; const b = keys[i];
    if (a === undefined || b === undefined) continue;
    const dt = Math.max(0, Math.min(duration, b.at) - a.at);
    const maxDeg = Math.max(Math.abs(b.val[0] - a.val[0]), Math.abs(b.val[1] - a.val[1]), Math.abs(b.val[2] - a.val[2]));
    const steps = b.ease === "linear" && maxDeg < 150 ? 1 : EASE_SUBSAMPLES;
    if (maxDeg > 180) {
      // Preserve intentional >180deg full/multi-turn spins via subsampled Euler interpolation!
      for (let s = 1; s <= steps; s += 1) pushQuat(a.at + dt * (s / steps), degTupleToQuat(lerpTuple(a.val, b.val, easeValue(b.ease, s / steps)), euler, qCur));
      continue;
    }
    degTupleToQuat(a.val, euler, qA);
    degTupleToQuat(b.val, euler, qB);
    if (qA.dot(qB) < 0) qB.set(-qB.x, -qB.y, -qB.z, -qB.w);
    for (let s = 1; s <= steps; s += 1) {
      qCur.slerpQuaternions(qA, qB, easeValue(b.ease, s / steps));
      pushQuat(a.at + dt * (s / steps), qCur);
    }
  }
  return new QuaternionKeyframeTrack(`${jointName}.quaternion`, times, quats);
}

function bakePosTrack(jointName: string, rest: Vec3Tuple, keys: ReadonlyArray<{ readonly at: number; readonly val: Vec3Tuple; readonly ease: ClipEase }>, duration: number): VectorKeyframeTrack {
  const times: number[] = [];
  const vals: number[] = [];
  const push = (t: number, p: Vec3Tuple): void => {
    times.push(t);
    vals.push(rest[0] + p[0], rest[1] + p[1], rest[2] + p[2]);
  };
  const first = keys[0];
  if (first !== undefined) push(first.at, first.val);
  for (let i = 1; i < keys.length; i += 1) {
    const a = keys[i - 1]; const b = keys[i];
    if (a === undefined || b === undefined) continue;
    const dt = Math.max(0, Math.min(duration, b.at) - a.at);
    const steps = b.ease === "linear" ? 1 : EASE_SUBSAMPLES;
    for (let s = 1; s <= steps; s += 1) push(a.at + dt * (s / steps), lerpTuple(a.val, b.val, easeValue(b.ease, s / steps)));
  }
  return new VectorKeyframeTrack(`${jointName}.position`, times, vals);
}

function splitJointKeys(jointName: string, rawKeys: ReadonlyArray<JointKeySpec>, duration: number) {
  const ordered = rawKeys.toSorted((a, b) => a.at - b.at);
  const rotKeys: Array<{ readonly at: number; readonly val: Vec3Tuple; readonly ease: ClipEase }> = [];
  const posKeys: Array<{ readonly at: number; readonly val: Vec3Tuple; readonly ease: ClipEase }> = [];
  for (const k of ordered) {
    if (!Number.isFinite(k.at) || k.at < 0 || k.at > duration) {
      throw new RangeError(`Key time ${String(k.at)} out of [0, ${String(duration)}] on joint "${jointName}"`);
    }
    if (k.rot !== undefined) { assertVec3Finite(k.rot, `${jointName}.rot`); rotKeys.push({ at: k.at, val: k.rot, ease: k.ease ?? "inOut" }); }
    if (k.pos !== undefined) { assertVec3Finite(k.pos, `${jointName}.pos`); posKeys.push({ at: k.at, val: k.pos, ease: k.ease ?? "inOut" }); }
  }
  return { rotKeys, posKeys };
}

export function defineClip(rig: Rig, name: string, spec: ClipSpec): AnimationClip {
  if (name.trim().length === 0) throw new RangeError("Clip name must not be empty");
  if (!Number.isFinite(spec.duration) || spec.duration <= 0) {
    throw new RangeError(`Invalid clip duration: ${String(spec.duration)}`);
  }
  const tracks: Array<QuaternionKeyframeTrack | VectorKeyframeTrack> = [];
  for (const [jointName, rawKeys] of Object.entries(spec.joints)) {
    const rest = rig.restPositions.get(jointName);
    if (rest === undefined) {
      throw new RangeError(`Clip "${name}" references unknown joint "${jointName}". Available joints: [${rig.jointNames.join(", ")}]`);
    }
    const { rotKeys, posKeys } = splitJointKeys(jointName, rawKeys, spec.duration);
    if (rotKeys.length > 0) tracks.push(bakeRotTrack(jointName, rotKeys, spec.duration));
    if (posKeys.length > 0) tracks.push(bakePosTrack(jointName, rest, posKeys, spec.duration));
  }
  return new AnimationClip(name, spec.duration, tracks);
}
