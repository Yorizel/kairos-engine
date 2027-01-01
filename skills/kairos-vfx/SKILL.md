---
name: kairos-vfx
description: Craft layered GPU VFX (makeVfx burst/mesh/light/ribbon/shapes/warm), Fresnel rim flashes, and studio-grade Hybrid Sound Design (CC0 Foley + DSP v2.5 makeSoundBank/renderSoundPcm/inspectAudioPcm) within the ThinkPad T480 budget, previewed via kairos preview --cue and --sound.
---

# Kairos VFX & Sound Design (`kairos/client/vfx` + `kairos/client/sound`)

Combine layered GPU particles/ribbons, Fresnel rim flashes, and studio-grade hybrid audio — all within the T480 budget (**2 VFX PointLights default**, bounded `addUpdateRange` uploads, zero per-frame allocations).

## Subpath Map
- `kairos/client/vfx`: `makeVfx` — built-in default textures (`soft` default for `burst`, `spark`, `puff`, or explicit `tex: "quad"`), `burst`, `mesh`, `light`, `ribbon` (`cut()`), `stepTrails`, `shiftOrigin`, `warm`, `reset`, `resetRng`
- `kairos/client/slash`: `createSlashFlowTexture`, `makeSlashMesh`, `strikeWindow` — 32×4 TSL crescent slash (ink outline + additive halo + active white core inside `contains()`)
- `kairos/client/sound`: `makeSoundBank`, `makeSoundStage`, `makeSoundRecorder`, `mixSoundTrackPcm`, `renderSoundPcm`, `inspectAudioPcm`, `validateSoundDef`, `encodeWav`
- `kairos/client/cues`: `makeCuePresenter`, `defineEventCue`

## Layering Formula
- **VFX (`makeVfx`):** stack 2–3 contrasting ops per cue (`burst` defaults to `"soft"` radial texture so sparks never look like accidental squares!):
  1. **Directional sparks (`burst`):** `cone`, velocity-aligned `stretch`, relative `floor` bounce, HDR `intensity` (`1.5..4`), real per-instance `opacity: [0.9, 0]`, optional `forces` (`point` attractor/repulsor or `vortex`), and bounded depth-1 `onEnd` sub-emitters.
  2. **Ground/impact shape (`mesh`):** `"disc" | "ring" | "arc" | "tube"` or custom `shapes`, with yaw-composed `tilt`, `hold`, and `align: "normal"` for wall/floor decals.
  3. **Motion ribbon (`vfx.ribbon`):** continuous moving-socket trail (`cut()` breaks strokes cleanly without bridging; hidden when empty).
  4. **TSL Crescent Slash (`kairos/client/slash`):** bake one shared 256² periodic flow map (`createSlashFlowTexture()`) at load and feed `makeSlashMesh({ arcRad, inner, outer, thickness, tilt, bow }, flow)`. Judge the crescent shape **without bloom first**: dark ink edge (`NormalBlending`) separates silhouette from saturated body, thin `AdditiveBlending` halo (`fog: false`) frames it, and white peak core stays inside `contains()` during the active contact tick (`<= 0.15 s` total lifetime; sim remains authoritative!). Trigger burst sparks and audio **once** on contact entry, never every slow-mo frame.
  5. **Pre-warm & Studio Time-Travel:** call `vfx.warm(...)` + `kr.warm(scene, camera)` on startup; call `vfx.reset(seed)` (or `vfx.resetRng(seed)`) for deterministic Time-Travel scrubbing.
- **Hybrid Studio Sound Engine v2.5 (`makeSoundBank` + `makeSoundStage`):**
  - **Hybrid CC0 Foley + DSP v2.5:** layer recorded CC0 Foley assets (`~/.cache/kairos-foley-cc0/` via `UrlSoundDef` inside `kind: "layer" | "random" | "switch"`) with procedural DSP v2.5 layers for tactile sub-punch and responsive pitch/gain variation!
  - **Studio DSP (zero tin-can / plastic buzz):** exponential ADSR decay & release curves, **`pitchDecaySec`** on `osc` for cinema sub-punch (`180 -> 48 Hz` in `0.035 s`), physical **`modal`** resonators with lowpass-filtered impact exciter (`exciteCutoffHz`) + mechanical tension **`pitchDrop`**/`pitchDropSec`, fractional-delay **`karplus`** strings (`< 1 cent`), **Studio FDN Reverb** (asymmetric stereo Early Reflections + symmetric L/R all-pass diffusion + air damping), sidechain **`duck`**, and offline master **5 Hz DC Blocker + Lookahead Sample-Peak Limiter (`-1.0 dBFS`)**.
  - **Audio Eyes & Side-by-Side Comparison (ABSOLUTE CHROME BAN):** inspect sounds with **`kairos preview <file.ts> --sound <id> --out sound.png [--compare before.png] [--json]`** and **`kairos doctor <file.ts|.wav|.mp4> --audio [--json]`** — `issues=none` verifies `Peak <= -0.3 dBFS`, `Crest >= 3 dB`, `|DC| <= 0.005`, `High <= 55%`, finite & non-silent (aim for studio targets: `Peak <= -1 dBFS`, `Crest > 6 dB`)!
  - **VFX Preview & Hill-Climb:** run `kairos preview <file.ts> --cue impact --frames 6 --out vfx.png --compare prev.png` (`BEFORE | AFTER` side-by-side) or `kairos dev --entry <file.ts>` to inspect an isolated effect live!

```ts
import { PerspectiveCamera, Scene } from "three/webgpu";
import { inspectAudioPcm, makeSoundBank, renderSoundPcm, type LayeredSoundDef } from "kairos/client/sound";
import { makeVfx, type VfxOp } from "kairos/client/vfx";

export const cues: Readonly<Record<string, ReadonlyArray<VfxOp>>> = {
  impact: [
    { kind: "burst", count: 14, speed: 7, size: [0.22, 0.04], color: 0xffcc66, blend: "additive", intensity: 2.8, opacity: [1, 0], cone: 0.7, stretch: 2.2, gravity: 14, floor: -0.4, life: 0.35 },
    { kind: "mesh", geo: "ring", radius: 1.6, grow: [0.2, 1.15], color: 0x66ddff, blend: "additive", intensity: 2.0, tilt: 0.15, hold: 0.25, align: "normal", life: 0.28 },
    { kind: "light", color: 0xffaa44, intensity: 4.5, range: 7, yOffset: 0.5, life: 0.16 },
  ],
};

export const IMPACT_SFX: LayeredSoundDef = {
  layers: [
    { osc: { wave: "sine", freqFrom: 180, freqTo: 48, pitchDecaySec: 0.035 }, duration: 0.2, rise: 0.002, decay: 0.14, sustain: 0.1, release: 0.06, drive: 0.35, gain: 0.75 },
    {
      modal: {
        modes: [{ freq: 340, amp: 1, decaySec: 0.16 }, { freq: 790, amp: 0.55, decaySec: 0.11 }, { freq: 1420, amp: 0.28, decaySec: 0.07 }],
        exciteNoise: 0.4,
        exciteCutoffHz: 2200,
        pitchDrop: 0.15,
        pitchDropSec: 0.025,
      },
      duration: 0.24,
      delaySec: 0.004,
      gain: 0.45,
    },
  ],
  reverb: { time: 0.25, mix: 0.2 },
  gain: 0.85,
};

export function verifyVfxAndAudio(): void {
  const scene = new Scene();
  const cam = new PerspectiveCamera(55, 16 / 9, 0.1, 100);
  const vfx = makeVfx({ scene });
  vfx.play(cues.impact ?? [], { x: 0, y: 0.5, z: 0, normal: { x: 0, y: 1, z: 0 } });
  vfx.step(0.05, cam);
  if (vfx.live < 15) throw new RangeError("Expected live impact particles");
  const pcm = renderSoundPcm(IMPACT_SFX, 22050, 1);
  const audit = inspectAudioPcm(pcm, 22050);
  if (audit.issues.includes("silent") || audit.issues.includes("clipping")) {
    throw new RangeError(`Unexpected audio defect: ${audit.summary}`);
  }
  const bank = makeSoundBank({ impact: IMPACT_SFX });
  bank.dispose();
  vfx.dispose();
}
```

```ts
import { Scene, Vector3 } from "three/webgpu";
import { createSlashFlowTexture, makeSlashMesh } from "kairos/client/slash";

export function verifySlashVfx(): void {
  const flow = createSlashFlowTexture(64);
  const slash = makeSlashMesh({ arcRad: 4.4, inner: 0.25, outer: 1.3, thickness: 0.09, tilt: 0.16 }, flow);
  const scene = new Scene();
  scene.add(slash.mesh);
  slash.sample({ edge: 0x102c92, body: 0x008cff, hot: 0x00eaff }, 0);
  slash.mesh.updateMatrixWorld(true);
  if (!slash.contains(new Vector3(0, 0.8, 0))) throw new RangeError("Expected active sector contact");
  slash.dispose();
  flow.dispose();
}
```
