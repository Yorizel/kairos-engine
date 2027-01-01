---
name: kairos-anim
description: Build genre-agnostic 3D skeletal rigs and keyframe pose animations in Kairos Engine with defineRig (1 SkinnedMesh per surface) and defineClip (degree poses, anticipation/strike/hold/followThrough/settle), playing directly in makeStage and previewed via kairos preview --clip.
---

# Kairos Animation (`kairos/client/anim`)

Author expressive, non-robotic 3D animations declaratively with **1 `SkinnedMesh` per surface** (T480 draw-call friendly) and degree-based keyframe poses compiled into real `THREE.AnimationClip`s that run straight inside `makeStage`.

## Subpath Map
- `kairos/client/anim`: `defineRig`, `defineClip`, `defineAnimGraph`, `solveTwoBoneIk`, `makeTwoBoneIk`, `makeSpringChain`, `makeInertializer`, `bladeSmear`, `retargetClip`, `sampleClipRootPath`
- `kairos/testing/scene`: `measureClipJoints`, `auditScene`

## Core Principles (Zero Stiff Statues / Zero Robotic `sin(t)`)
- **Contact Pose First (Lab Pipeline):** lock the contact pose `T` (feet, pelvis, wrists, weapon tip, tangent) BEFORE tuning VFX or bloom. Evaluate in strict order: `stage.project()` -> FK/mocap clip -> world-anchored `makeTwoBoneIk` / `solveTwoBoneIk` (`< 2e-8 m` precision, zero `acos`, works on any rest bone axis & parent scale) -> `makeInertializer` for smooth velocity-continuous target switches -> `makeSpringChain` (Verlet cloth/hair/tassels with capsule collision, `center` hip delta, `shiftOrigin`, and `dt = fxClock.entityDt(id)` so chains freeze cleanly during impact pauses!) -> `bladeSmear` / `makeSlashMesh`.
- **CC0 Mocap Sharing (`retargetClip` + `sampleClipRootPath`):** reuse external `.glb` mocap clips (e.g. `UAL1_Standard.glb`) across rigs via `retargetClip(clip, { targetBones, boneMap, rootBone, stripRootXZ: true, hipScale })` and drive ECS/client locomotion from `sampleClipRootPath(clip)` (`extras.path` or `rootBone.position`) with zero foot skating!
- **Rig (`defineRig`):** tree of named joints (`[A-Za-z0-9_]+`) with `parts` (same shapes/surfaces as `buildModel`) and `sockets` parented directly to joints. Compiles into **one `SkinnedMesh` per surface**.
- **Pose clips (`defineClip`):** declare poses in **degrees** (`rot: [rx, ry, rz]`, `pos: [px, py, pz]` as offsets from rest pose) with `ease: "linear" | "in" | "out" | "inOut"`:
  1. `anticipation` (3–4 frames opposite main direction, `ease: "out"`)
  2. `strike` (snappy 3-frame extension into contact `T`, `ease: "in"` / `"out"`)
  3. `hold` (freeze `T` and `T+1` so silhouette & weapon read!)
  4. `followThrough` (overshoot at `T+4`)
  5. `settle` (return cleanly at `T+7`)
- **Weight = COM + Timing/Ease (never mesh):** hips/COM transfer weight *before* the foot steps; keep stance feet world-anchored via IK and declare airborne spans before lifting the base.
- **State Graph (`defineAnimGraph`):** declare `states` (`clip`, `blend1d`, `blend2d`), crossfade `transitions`, and timestamped `events`.
- **Verify & Compare (ABSOLUTE CHROME BAN):** run `kairos preview <file.ts> --clip pulse --frames 6 --out anim.png [--compare before.png] [--json]` + `measureClipJoints(root, clip, { frames: 24 })` (`kairos/testing/scene`) + `measurePoseJump` (`kairos/testing/motion`).

```ts
import { defineClip, defineRig } from "kairos/client/anim";

export const SIGNAL_ARM_RIG = defineRig({
  surfaces: {
    frame: { color: 0x4a5568, roughness: 0.55, metalness: 0.7, variation: { amount: 0.15, scale: 2 } },
    accent: { color: 0xd97706, roughness: 0.35, metalness: 0.6 },
  },
  root: {
    name: "base",
    parts: [{ shape: "cylinder", surface: "frame", rTop: 0.45, rBottom: 0.55, height: 0.3, at: [0, 0.15, 0] }],
    children: [
      {
        name: "head",
        at: [0, 0.4, 0],
        parts: [{ shape: "box", surface: "frame", size: [0.5, 0.32, 0.6], bevel: 0.04 }],
        children: [
          {
            name: "arm",
            at: [0, 0.05, 0.32],
            parts: [{ shape: "cylinder", surface: "accent", rTop: 0.06, rBottom: 0.08, height: 0.7, at: [0, 0, 0.35], rot: [90, 0, 0] }],
            sockets: { tip: [0, 0, 0.72] },
          },
        ],
      },
    ],
  },
});

export const PULSE_CLIP = defineClip(SIGNAL_ARM_RIG, "pulse", {
  duration: 0.45,
  joints: {
    head: [
      { at: 0.0, rot: [0, 0, 0] },
      { at: 0.08, rot: [6, 0, 0], ease: "out" }, // anticipation
      { at: 0.14, rot: [-14, 0, 0], ease: "in" }, // strike kick
      { at: 0.22, rot: [-12, 0, 0], ease: "linear" }, // hold
      { at: 0.34, rot: [3, 0, 0], ease: "out" }, // followThrough
      { at: 0.45, rot: [0, 0, 0], ease: "inOut" }, // settle
    ],
    arm: [
      { at: 0.0, pos: [0, 0, 0] },
      { at: 0.12, pos: [0, 0, -0.22], ease: "out" },
      { at: 0.45, pos: [0, 0, 0], ease: "inOut" },
    ],
  },
});

export function model() {
  return SIGNAL_ARM_RIG.instantiate([PULSE_CLIP]);
}
```

```ts
import { Vector3 } from "three/webgpu";
import { bladeSmear, makeInertializer, makeSpringChain, retargetClip, sampleClipRootPath, solveTwoBoneIk } from "kairos/client/anim";
import { measureClipJoints } from "kairos/testing/scene";
import { PULSE_CLIP, SIGNAL_ARM_RIG } from "./kairos-anim-0.ts";

export function verifyAnimSolvers(): void {
  const sol = solveTwoBoneIk({
    root: new Vector3(0, 1, 0),
    target: new Vector3(0.4, 0.5, 0.3),
    pole: new Vector3(0, 0.7, 1),
    upper: 0.45,
    lower: 0.45,
  });
  if (Math.abs(sol.joint.distanceTo(new Vector3(0, 1, 0)) - 0.45) > 1e-6) {
    throw new RangeError("Expected exact 2-bone upper length");
  }
  const chain = makeSpringChain({ count: 3, length: 0.15, frequencyHz: 6, damping: 0.7, gravity: 9.8 });
  chain.step(new Vector3(0, 1, 0), new Vector3(0, -1, 0), 1 / 60);
  const iner = makeInertializer(20);
  iner.step(new Vector3(1, 0, 0), 1, 1 / 60);
  const smear = bladeSmear();
  const retargeted = retargetClip(PULSE_CLIP, { targetBones: SIGNAL_ARM_RIG.jointNames });
  const rootPath = sampleClipRootPath(retargeted);
  const inst = SIGNAL_ARM_RIG.instantiate([retargeted]);
  const report = measureClipJoints(inst, retargeted, { frames: 12 });
  if (report.frames.length !== 12 || rootPath.duration <= 0) throw new RangeError("Invalid clip metrics");
  smear.geometry.dispose();
  smear.material.dispose();
}
```
