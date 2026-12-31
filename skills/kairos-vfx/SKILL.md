---
name: kairos-vfx
description: Craft layered GPU VFX (makeVfx burst/mesh/light/ribbon/shapes/warm), Fresnel rim flashes, and layered procedural Sound Design (makeSoundBank/renderSoundPcm) within the ThinkPad T480 budget, previewed via kairos preview --cue.
---

# Kairos VFX & Sound Design (`kairos/client/vfx` + `kairos/client/sound`)

Combine layered GPU particles/ribbons, Fresnel rim flashes, and tactile layered procedural audio — all within the T480 budget (**2 VFX PointLights default**, bounded `addUpdateRange` uploads, zero per-frame allocations).

## Subpath Map
- `kairos/client/vfx`: `makeVfx` — built-in default textures (`soft`, `spark`, `puff`), `burst`, `mesh`, `light`, `ribbon` (`cut()`), `stepTrails`, `shiftOrigin`, `warm`
- `kairos/client/sound`: `makeSoundBank`, `makeSoundStage`, `makeSoundRecorder`, `mixSoundTrackPcm`, `renderSoundPcm`, `encodeWav`
- `kairos/client/cues`: `makeCuePresenter`, `defineEventCue`

## Layering Formula
- **VFX (`makeVfx`):** stack 2–3 contrasting ops per cue (uses `StaticDrawUsage` + built-in `soft`/`spark`/`puff` textures automatically!):
  1. **Directional sparks (`burst`):** `cone`, velocity-aligned `stretch`, relative `floor` bounce, HDR `intensity` (`1.5..4`), real per-instance `opacity: [0.9, 0]`, optional `forces` (`point` attractor/repulsor or `vortex`), and bounded depth-1 `onEnd` sub-emitters.
  2. **Ground/impact shape (`mesh`):** `"disc" | "ring" | "arc" | "tube"` or custom `shapes`, with yaw-composed `tilt`, `hold`, and `align: "normal"` for wall/floor decals.
  3. **Motion ribbon (`vfx.ribbon`):** continuous moving-socket trail (`cut()` breaks strokes cleanly without bridging; hidden when empty).
  4. **Pre-warm:** call `vfx.warm(...)` + `kr.warm(scene, camera)` on startup to compile shaders against the real post target.
- **Sound Engine v2 (`makeSoundBank` + `makeSoundStage`):**
  - **Lazy boot + `bank.warm()`:** zero constructor freeze; call `bank.warm()` during load to pre-synthesize procedural cues.
  - **Clean DSP (zero Atari buzz):** anti-aliased **PolyBLEP** oscillators, **`modal`** resonator banks (metal/bell/ceramic/wood), **`karplus`** plucked strings, **BusGraph** (`sfx`/`ui`/`music`/`ambience`/`master` + optional per-bus HPF e.g. `buses: { sfx: { hpfHz: 80 } }` + master limiter), sidechain **`duck`**, priority + voice stealing + `minGapSec`, shared **8-line FDN Reverb** (`reverbSend`), **`Snapshot`** (`setSnapshot`), and Wwise-style data containers (`kind: "random" | "switch" | "layer"` mixing CC0 Opus/WAV samples with procedural sub/whoosh!).
  - **Full-ECS parity:** declare continuous loops via `makeSoundStage(sink, { loops, listener })` — the exact same code drives live WebAudio AND offline `makeSoundRecorder` -> stereo `mixSoundTrackPcm` in `kairos shot`!
- **Preview (ABSOLUTE CHROME BAN):** never open Chrome/Playwright — run `kairos preview <file.ts> --cue impact --frames 6 --out vfx.png` (dark + daylight split).

```ts
import { PerspectiveCamera, Scene } from "three/webgpu";
import { makeSoundBank, renderSoundPcm, type LayeredSoundDef } from "kairos/client/sound";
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
    { noise: "white", filter: { type: "highpass", cutFrom: 2400 }, duration: 0.03, rise: 0.001, gain: 0.65 },
    { osc: { wave: "sine", freqFrom: 150, freqTo: 44 }, duration: 0.15, drive: 0.55, gain: 0.85 },
    { osc: { wave: "triangle", freqFrom: 860, freqTo: 620, fmRatio: 2.71, fmDepth: 3.0 }, duration: 0.22, delaySec: 0.01, gain: 0.35 },
  ],
  reverb: { time: 0.2, mix: 0.22 },
  gain: 0.9,
};

export function verifyVfxAndAudio(): void {
  const scene = new Scene();
  const cam = new PerspectiveCamera(55, 16 / 9, 0.1, 100);
  const vfx = makeVfx({ scene });
  vfx.play(cues.impact ?? [], { x: 0, y: 0.5, z: 0, normal: { x: 0, y: 1, z: 0 } });
  vfx.step(0.05, cam);
  if (vfx.live < 15) throw new RangeError("Expected live impact particles");
  const pcm = renderSoundPcm(IMPACT_SFX, 22050, 1);
  if (pcm.length === 0) throw new RangeError("Empty PCM");
  const bank = makeSoundBank({ impact: IMPACT_SFX });
  bank.dispose();
  vfx.dispose();
}
```
