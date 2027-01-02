---
name: kairos-vfx
description: Craft GPU-instanced VFX (`makeVfx` bursts, decals, ribbons, `groundAt` trails, 64+ instanced `arc`/`disc`/`ring` in 1 draw call) and hybrid procedural/foley audio (`kairos/sound`: `makeSoundBank`, `makeSoundStage`, `makeSoundRecorder`, `renderSound`, `mixSoundTrack`, `inspectSound`, `encodeWav`).
---

# Kairos VFX & Hybrid Sound Design (`kairos/three` + `kairos/sound`)

## Entrypoint Map
- `kairos/three`: `makeVfx` — GPU-instanced bursts/meshes/lights (`StaticDrawUsage` + `addUpdateRange`, `forceSinglePass: true`, `groundAt` trails, ribbons, `.cues` for `makePresenter`).
- `kairos/sound`: `makeSoundBank`, `makeSoundStage`, `makeSoundRecorder`, `renderSound`, `mixSoundTrack`, `inspectSound`, `encodeWav` — PolyBLEP/Modal/Karplus synthesis + URL foley, buses, sidechain ducking, FDN reverb, `.cues` (`0` Three.js, `0` PixiJS).

## Rules
1. **Blender VFX Meshes/Sprites + Real CC0 Foley Audio:** author slash/impact/projectile meshes in **Blender 5.3.1** (`.glb` → `makeVfx({ shapes })`), author particle/sprite/flipbook textures in Blender or `nano-banana` (`<= 512px` WebP → `makeVfx({ textures })`), and layer real **CC0 Foley `.ogg` (`/home/yorizel/.cache/kairos-foley-cc0/`)** with synthesis inside `makeSoundBank` — NEVER hardcode VFX geometry or hand-painted `<canvas>` VFX textures in TypeScript!
2. **1 draw call per `(geo, tex, blend)`:** `makeVfx` batches 64+ `arc` / `disc` / `ring` instances in a single `InstancedMesh` draw call (`capacityPerBatch`, default `256`).
3. **Terrain-pinned trails:** pass `groundAt: (x, z) => sampleHeight(hf, x, z)` on `VfxTrailRule` so footsteps/dust/skid trails always hug uneven heightfields.
4. **Zero-clip audio:** audit sound packs with `inspectSound` and `kairos doctor <sounds.ts> --audio --json` (catches `>= -0.1 dBFS` single-sample clipping, DC offset, silence & invalid defs). Use `makeSoundRecorder` + `makeSoundStage` so offline `kairos shot` films share 100% of live sound code.

## Headless VFX + Hybrid Audio Verification
```ts
import { PerspectiveCamera, Scene } from "three/webgpu";
import { makeWorld } from "kairos/sim";
import { encodeWav, inspectSound, makeSoundBank, makeSoundRecorder, mixSoundTrack, renderSound, type SoundDef } from "kairos/sound";
import { makeVfx, type VfxOp } from "kairos/three";

export const SOUNDS: Readonly<Record<string, SoundDef>> = {
  spark: {
    bus: "sfx",
    layers: [
      { osc: { wave: "triangle", freqFrom: 620, freqTo: 180, pitchDecaySec: 0.08 }, duration: 0.14, rise: 0.004, decay: 0.1, gain: 0.35 },
      { noise: "white", filter: { type: "bandpass", cutFrom: 2600, q: 2.2 }, duration: 0.09, rise: 0.002, decay: 0.08, gain: 0.2 },
    ],
  },
};

export const SPARK_VFX: ReadonlyArray<VfxOp> = [
  { kind: "burst", count: 16, speed: 5, size: [0.2, 0.04], color: 0xffcc66, life: 0.28, gravity: 9 },
  { kind: "mesh", geo: "ring", radius: 1.4, grow: [0.2, 1.0], color: 0xffaa44, life: 0.22 },
];

export function verifyVfxAndSound(): void {
  const scene = new Scene();
  const cam = new PerspectiveCamera(50, 16 / 9, 0.1, 100);
  const vfx = makeVfx({ scene, capacityPerBatch: 128 });
  for (let i = 0; i < 64; i += 1) vfx.play(SPARK_VFX, { x: i * 0.1, y: 0.5, z: 0 });
  vfx.step(0.05, cam);
  vfx.stepTrails(makeWorld(), 0.05, [{ everySec: 0.05, yOffset: 0.05, groundAt: () => 0, ops: SPARK_VFX }]);
  vfx.dispose();

  const sparkDef = SOUNDS.spark;
  if (sparkDef === undefined || !("layers" in sparkDef)) throw new Error("Missing layered spark sound");
  const pcm = renderSound(sparkDef, 44100, 1);
  const rep = inspectSound(pcm, 44100);
  if (rep.issues.length > 0) throw new Error(`Audio issues: ${rep.issues.join(", ")}`);

  const bank = makeSoundBank(SOUNDS);
  bank.warm();
  bank.dispose();

  const rec = makeSoundRecorder(SOUNDS);
  rec.play("spark", { gain: 0.8 });
  rec.advance(0.25);
  const track = rec.toTrack(22050);
  const stereo = mixSoundTrack(track.defs, track.events, 0.3, { sampleRate: 22050 });
  const wav = encodeWav(stereo, 22050, { throwOnClip: true });
  if (wav.byteLength <= 44) throw new Error("Expected non-empty WAV");
}
```
