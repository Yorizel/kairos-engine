---
name: kairos-look
description: Craft high-impact 3D lighting (`makeLightRig`), Zero UI Slop budgets, and run the Chrome-free native Dawn CLI visual gate (`kairos inspect`, `kairos preview`, `kairos doctor`, `kairos shot`, `kairos bench`).
---

# Kairos Look & Native Dawn CLI Gate (0 Chrome)

## Entrypoint Map
- `kairos/three`: `makeLightRig`, `makeRenderer`, `makeStage`, `makeVfx`, `makeVolumeOverlay`, `instanceStatic` — lighting, bloom, shadows & WebGPU rendering.
- `kairos/testing/three`: `auditScene`, `measureClipJoints` — GPU-free budget & joint audits.

## Centralized Chrome-Free CLI Commands (Dawn WebGPU)
Run all visual/audio/perf validation via the native `kairos` CLI (NEVER Chrome/Playwright/Puppeteer!):
- `kairos dev [--root .] [--entry file.ts]` — interactive WebGPU browser dev server (owner only).
- `kairos build --target web` — production Vite 8 web bundle into `<outDir>/web`.
- `kairos inspect <asset.glb> [--json]` — clips, bones, bounds, triangles, textures & emissive without DOM.
- `kairos preview <file.ts|asset.glb|audio.wav> --out out.png [--clip name] [--cue id] [--sound id|*] [--json]` — 3D/2D Dawn contact sheet or Waveform+Spectrogram PNG.
- `kairos doctor <file.ts|asset.glb|audio.wav> [--audio] [--max-draws 150] [--max-lights 4] [--max-tex 1024] [--json]` — GPU-free budget, visual & audio audit.
- `kairos shot --entry shot.ts --out out.mp4|dir/ [--width 1280] [--height 720] [--fps 30] [--wav track.wav]` — headless Dawn PNG frames or `.mp4` film with muxed WAV.
- `kairos bench bench.ts [--frames 60] [--warmup 10] [--json]` — native Dawn WebGPU `p50/p95/max ms/frame`, draws & triangles.

## Budgets, Materials & Lighting Rules
- **Real PBR Materials Only (No Flat Untextured Slop):** every terrain, building, rock, tree, prop, and character MUST use real PBR textures (Poly Haven CC0 / Blender Cycles `bake` / `nano-banana` WebP `<= 1024px`, with normal + roughness maps) exported from Blender 5.3.1 (`kairos-blender`) — NEVER flat untextured brown terrain, plain beige boxes, cylindrical mannequins, or faceted icospheres!
- **Draws:** `<= 150` draw calls (`instanceStatic` for static `.glb` props, `VisualAsset.instances` / `makeInstances` for crowds, `makeVfx` instancing for particles).
- **Lights:** `makeLightRig` (sun + hemisphere + studio IBL `env: true` + 4-tap fast PCF shadow filter) + `<= 4` total PointLights (`maxLights: 2` stage + `maxLights: 2` VFX).
- **Textures:** `<= 1024px` WebP, `maxPixelRatio: 1.5`, FXAA instead of MSAA, Bloom `resolutionScale: 0.25`, `bloomPasses: 2`.

## Lighting & Static Instancing Verification
```ts
import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene } from "three/webgpu";
import { auditScene } from "kairos/testing/three";
import { instanceStatic, makeLightRig } from "kairos/three";

export function verifyLook(): void {
  const scene = new Scene();
  const rig = makeLightRig(scene, {
    sun: { azimuth: 0.7, elevation: 0.9, color: 0xfff1dc, intensity: 2.5 },
    sky: 0x9ec5ff,
    ground: 0x4c443a,
    fog: { color: 0x1b2230, near: 25, far: 95 },
    env: true,
  });
  rig.follow(0, 0);
  const geo = new BoxGeometry(1, 1, 1);
  const mat = new MeshStandardMaterial({ color: 0x7a8899, roughness: 0.5, metalness: 0.3 });
  for (let i = 0; i < 4; i += 1) {
    const m = new Mesh(geo, mat);
    m.position.set(i * 1.5 - 2, 0.5, 0);
    scene.add(m);
  }
  const collapsed = instanceStatic(scene);
  if (collapsed !== 4) throw new Error("Expected 4 static meshes collapsed");
  const cam = new PerspectiveCamera(45, 16 / 9, 0.1, 150);
  cam.position.set(0, 4, 8);
  cam.lookAt(0, 0.5, 0);
  const rep = auditScene(scene, cam, { focus: { x: 0, y: 0.5, z: 0 } });
  if (!rep.ok) throw new Error(`Scene audit failed: ${JSON.stringify(rep.issues)}`);
  rig.dispose();
  geo.dispose();
  mat.dispose();
}
```
