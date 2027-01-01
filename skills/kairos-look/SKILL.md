---
name: kairos-look
description: Craft high-impact 3D lighting, materials, bloom, hit-feel, animation polish, zero-slop forged HUDs, layered procedural sound design, and run the mandatory Chrome-free CLI visual gate (kairos preview -> kairos doctor -> kairos shot) for Kairos Engine games.
---

# Kairos Look & Feel (Lighting, Zero UI Slop, Hill-Climb & Visual Gate)

Every Kairos 3D game ships with intentional lighting, grounded PBR materials, crisp hit-feel, forged diegetic UI, layered procedural audio, and a mandatory **Chrome-free CLI visual gate**.

## 1. Base Lighting, Materials, Terrains & Zero UI Slop
- Mount `makeLightRig(scene, { sun, sky, ground, fog, shadowReach, fastShadow: true, env: true })` (`fastShadow: true` default uses a 4-tap fixed-offset hardware PCF filter with 0 `sin`/`cos`/IGN per pixel; `env: true` adds lightweight 0 KB procedural studio IBL!) and call `rig.follow(x, z)` or `rig.follow(pos, up)` every frame.
- **Open-World Terrains (`Talus 4.1` -> `kairos/sim/terrain` + `kairos/client/terrain`):** import Talus 4.1 16-bit PNG/R16 + JSON sidecar (`heightmap_rivers.json`) via `kairos terrain --input heightmap_16bit.png --meta heightmap_rivers.json --crop 0,0,129,129 --out public/terrain` (or `kairos terrain --demo`), load deterministically in `sim/` with `loadTalusHeightfield` (`sampleTerrain`/`sampleHeight`/`sampleSlope`/`sampleRiver` match rendered per-quad `nwSe` triangles to `<= 1e-12 m`), and render stitched 0-seam chunks + continuous river water via `makeTerrainChunks(hf)`.
- **TSL Uniform Rule (`renderGroup`):** tag per-frame mutated TSL uniforms (e.g. time, wind, shadow params) with `.setGroup(renderGroup)` so WebGPURenderer uploads them once per render pass instead of rebuilding per-object bind groups! Never use `renderGroup` for per-object values.
- Never flat plastic: use `variation` on `buildModel`/`defineRig` surfaces (`skills/kairos-model/SKILL.md`), albedo away from pure `#000`/`#fff`, bloom ceiling `emissive * emissiveIntensity <= 4.0` on characters and `<= 8.0` on peak VFX.
- **ZERO UI SLOP (Sacred Rule):** generic SaaS dashboard cards, plain rounded boxes, emoji icons, and walls of prose are **FORBIDDEN**. Forge cohesive, world-grounded diegetic HUDs in `effect/ui` with crisp custom inline SVG icons, high-contrast typography, and tight screen-edge framing.

## 2. Hit-Feel, Layered Audio & ThinkPad T480 Budget
- Combine `FxClock` timeScale (`0.12` for `0.04..0.07s`), 7-DOF `CameraStack` peak springs, `recoil`, `flash` (`mode: "rim"` Fresnel), `makeVfx` (`skills/kairos-vfx/SKILL.md`), `defineClip` (`skills/kairos-anim/SKILL.md`), and `makeSoundBank` (`Whoosh + Contact + Sub-Thud + FM Ring`).
- **T480 / Intel UHD 620 defaults:** `createKairosRenderer` defaults to `antialias: false` + sRGB **FXAA**, `maxPixelRatio: 1.5`, **2-mip Bloom `0.25×` (6 passes)**, and **DRS** (`[1, 0.85, 0.75, 0.6]` with `warmupFrames: 45` ignoring initial shader/load spikes + CPU guard).
  - **Draw calls:** `<= 150` (`instanceStatic(root)` + 1 `SkinnedMesh` per surface via `defineRig`).
  - **PointLights:** `<= 4` total (`makeStage` defaults to `2` + `makeVfx` defaults to `2`).
  - **Textures:** `<= 1024×1024` WebP inside GLBs.

## 3. Game Hill-Climb Loop & Mandatory Chrome-Free Visual Gate
**ABSOLUTE CHROME BAN:** Chrome, Chromium, Playwright, and Puppeteer are **STRICTLY FORBIDDEN** for tests, Hill-Climb, screenshots, video, or benchmarks. Run 100% of the visual & performance loop natively on Dawn (3D and 2D):
1. **Build:** `buildModel` + `defineRig`/`defineClip`/`defineAnimGraph` + `makeVfx` + `makeSoundBank` (or `kairos/client-2d/*` for 2D).
2. **Preview (`< 1s` Dawn):** `kairos preview <file.ts> --out preview.png` (3D 4-view + ruler + 64px silhouette, `--clip <name>`, `--cue <id>`, or 2D `view2d()`).
3. **Doctor (`< 2s`, 0 GPU):** `kairos doctor <file.ts|file.glb>` — enforces `auditScene` + T480 budget (draws/lights/textures) + GLB `inspect`.
4. **Capture Stills / Film + Optional HUD Overlay (0 Chrome):** `kairos shot --entry <shot.ts> --out film.mp4 --fps 30 [--wav sfx.wav]` — `saveFrame(name, { svg | png | rgba })` composites crisp HUD overlays natively without a browser.
5. **Benchmark GPU (0 Chrome):** `kairos bench <bench.ts> --frames 60` (works locally and `--on notebook` on ThinkPad T480) — measures real GPU-synced p50/p95/max `ms/frame`, draws, and triangles.

```ts
import { PerspectiveCamera, Scene } from "three/webgpu";
import { makeLightRig } from "kairos/client/light";
import { buildModel } from "kairos/client/model";
import { makeSoundBank, renderSoundPcm, type LayeredSoundDef } from "kairos/client/sound";
import { auditScene } from "kairos/testing/scene";

export const HEAVY_STRIKE_SFX: LayeredSoundDef = {
  layers: [
    { noise: "pink", filter: { type: "bandpass", cutFrom: 900, cutTo: 2400, q: 1.8 }, duration: 0.09, rise: 0.02, gain: 0.45 },
    { noise: "white", filter: { type: "highpass", cutFrom: 2600 }, duration: 0.035, delaySec: 0.04, rise: 0.001, gain: 0.65 },
    { osc: { wave: "sine", freqFrom: 155, freqTo: 42 }, duration: 0.16, delaySec: 0.04, rise: 0.002, drive: 0.55, gain: 0.85 },
    { osc: { wave: "triangle", freqFrom: 820, freqTo: 640, fmRatio: 2.71, fmDepth: 3.2 }, duration: 0.24, delaySec: 0.045, rise: 0.003, gain: 0.35 },
  ],
  reverb: { time: 0.22, mix: 0.22 },
  pitchJitter: 0.05,
  gain: 0.9,
};

export function verifyLookAndSound(): void {
  const pcm = renderSoundPcm(HEAVY_STRIKE_SFX, 22050, 1);
  if (pcm.length === 0) throw new RangeError("Empty PCM");
  const bank = makeSoundBank({ strike: HEAVY_STRIKE_SFX });

  const scene = new Scene();
  const camera = new PerspectiveCamera(55, 16 / 9, 0.1, 150);
  camera.position.set(0, 3, 6);
  camera.lookAt(0, 1, 0);

  const rig = makeLightRig(scene, {
    sun: { azimuth: 0.7, elevation: 0.85, color: 0xfff3de, intensity: 2.4 },
    sky: 0x9ec5ff,
    ground: 0x4b4238,
  });
  const pillar = buildModel({
    surfaces: { body: { color: 0x6688aa, roughness: 0.65, variation: { amount: 0.2, scale: 2 } } },
    parts: [{ shape: "box", surface: "body", size: [1, 2, 1], bevel: 0.06, at: [0, 1, 0] }],
    ground: true,
  });
  scene.add(pillar);

  const report = auditScene(scene, camera, {
    focus: { x: 0, y: 1, z: 0 },
    ignoreOccluders: [pillar],
    budget: { maxDraws: 150, maxLights: 4, maxTextureSize: 1024 },
  });
  if (!report.ok) throw new Error(report.issues.map((i) => `${i.code}: ${i.message}`).join("; "));

  rig.dispose();
  bank.dispose();
}
```

```ts
import { Scene } from "three/webgpu";
import { makeTerrainChunks } from "kairos/client/terrain";
import { loadTalusHeightfield, sampleHeight, sampleRiver, sampleSlope } from "kairos/sim/terrain";

export function verifyTerrainLook(): void {
  const n = 17;
  const raw = new Uint8Array(n * n * 2);
  const dv = new DataView(raw.buffer);
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      const valley = Math.abs(c - 8) * 1800 + (n - 1 - r) * 900;
      dv.setUint16((r * n + c) * 2, Math.min(65535, Math.round(valley)), true);
    }
  }
  const hf = loadTalusHeightfield(raw, { shape: [n, n], cell_size_m: 8, max_height_m: 120, sea_level: 0.05 });
  const scene = new Scene();
  const terrain = makeTerrainChunks(hf, { chunkCells: 8 });
  scene.add(terrain.root);
  if (terrain.chunks.length !== 4) throw new RangeError("Expected 2x2 stitched terrain chunks");
  if (!Number.isFinite(sampleHeight(hf, 32, 32)) || sampleSlope(hf, 32, 32) < 0 || sampleRiver(hf, 64, 64) < 0) {
    throw new RangeError("Expected finite terrain probes");
  }
  terrain.dispose();
}
```
