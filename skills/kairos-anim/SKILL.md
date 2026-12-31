---
name: kairos-anim
description: Build genre-agnostic 3D skeletal rigs and keyframe pose animations in Kairos Engine with defineRig (1 SkinnedMesh per surface) and defineClip (degree poses, anticipation/strike/hold/followThrough/settle), playing directly in makeStage and previewed via kairos preview --clip.
---

# Kairos Animation (`kairos/client/anim`)

Author expressive, non-robotic 3D animations declaratively with **1 `SkinnedMesh` per surface** (T480 draw-call friendly) and degree-based keyframe poses compiled into real `THREE.AnimationClip`s that run straight inside `makeStage`.

## Subpath Map
- `kairos/client/anim`: `defineRig`, `defineClip`, `defineAnimGraph`

## Core Principles (Zero Stiff Statues / Zero Robotic `sin(t)`)
- **Rig (`defineRig`):** tree of named joints (`[A-Za-z0-9_]+`) with `parts` (same shapes/surfaces as `buildModel`) and `sockets` parented directly to joints. Compiles into **one `SkinnedMesh` per surface**.
- **Pose clips (`defineClip`):** declare poses in **degrees** (`rot: [rx, ry, rz]`, `pos: [px, py, pz]` as offsets from rest pose) with `ease: "linear" | "in" | "out" | "inOut"`:
  1. `anticipation` (wind-up opposite the main direction, `ease: "out"`)
  2. `strike` (snappy peak extension, `ease: "in"` / `"out"`)
  3. `hold` (brief beat so the silhouette reads!)
  4. `followThrough` (overshoot past rest)
  5. `settle` (return cleanly to rest pose)
- **Weight = COM + Timing/Ease (never mesh):** hips/COM transfer weight *before* the foot steps; heavy actors use slow-in/slow-out and longer holds, light actors snap fast.
- **Overlapping Action & Drag:** limbs, props, and cloth never start and stop on the exact same frame — stagger follow-through by 2–4 frames.
- **3-Layer First-Person Animation:** separate (1) local mechanism motion, (2) inertia/drag sway on turns & steps, and (3) subtle camera impulse that never loses the center target.
- **State Graph (`defineAnimGraph`):** declare `states` (`clip`, `blend1d`, `blend2d`), crossfade `transitions`, and timestamped `events` (dominant-clip SFX/VFX triggers). Attach via `VisualAsset.graph` + `StageOptions.paramsOf` + `onAnimEvent` (mutually exclusive with `clipOf`).
- **Sim-driven playback in `makeStage`:** attach clips via `rig.instantiate([idle, swing])`, then drive `clipOf` (`play`, `atSec`, `fade`, `upperBone` + `lower` split-body blends) OR `graph` + `paramsOf` + boneless `recoil`.
- **Verify (ABSOLUTE CHROME BAN):** never open Chrome/Playwright — run `kairos preview <file.ts> --clip pulse --frames 6 --out anim.png` + `measurePoseJump` (`kairos/testing/motion`).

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
