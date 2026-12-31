---
name: kairos-look
description: Craft high-impact 3D lighting, materials, bloom, hit-feel, animation polish, layered procedural sound design, and run the mandatory headless visual gate (kairos inspect -> auditScene -> kairos shot) for Kairos Engine games.
---

# Kairos Look & Feel (Lighting, Hit-Feel, Layered Sound & Visual Gate)

Every Kairos 3D game ships with intentional lighting, grounded PBR materials, crisp hit-feel, layered procedural audio, and a mandatory 3-step headless visual gate (**zero Chrome**).

## 1. Base Lighting, Materials & Bloom
- Always mount `makeLightRig(scene, { sun, sky, ground, fog, shadowReach })` — `createKairosRenderer` turns **shadows** and **ACES Filmic tone mapping** on by default.
- Call `rig.follow(playerX, playerZ)` every render frame (snapped in light-space texels so shadows never shimmer).
- Keep PBR albedo linear/readable (avoid pure `#000000` or `#ffffff`), roughness `0.35..0.85` on matte surfaces, metallic `0.8..1.0` only on metals.
- **Bloom ceiling:** keep `emissive * emissiveIntensity <= 4.0` on props/characters and `<= 8.0` on peak VFX bursts (`bloom: { strength: 0.35..0.55, radius: 0.3, threshold: 0.85 }`).

## 2. Hit-Feel & Sim-Driven Animation
- Pair cues in `makeCuePresenter`: brief `timeScale` (`0.12` for `0.04..0.07s`), 7-DOF `cameraSpring` peak impulses (`pitch`, `roll`, `fov`, `z`), `recoil` (boneless pivot kick), `flash` (`mode: "rim"` Fresnel on `MeshStandardNodeMaterial` or `"fill"` additive), `vfx` (`burst` with `cone`/`stretch`/`floor` + `mesh` with `tilt`/`hold`/`align: "normal"` + `vfx.ribbon`), and `sound`.
- Drive GLB animation from sim ticks via `clipOf`: pass `play: world.actions.activeGen(ent)` to restart repeated one-shots, `atSec` for exact tick-locked frames, and `upperBone` + `lower` for split-body blends.

## 3. Layered Sound Design (`Whoosh + Contact + Sub-Thud + FM Ring`)
Design impactful procedural cues with 3–4 contrasting frequency/time layers + soft `drive` + feedback micro-reverb (`kairos/client/sound`), testable 100% headlessly via `renderSoundPcm` & `encodeWav`:

```ts
import { PerspectiveCamera, Scene, BoxGeometry, Mesh, MeshStandardMaterial } from "three/webgpu";
import { makeLightRig } from "kairos/client/light";
import { makeSoundBank, renderSoundPcm, type LayeredSoundDef } from "kairos/client/sound";
import { auditScene } from "kairos/testing/scene";

export const HEAVY_STRIKE_SFX: LayeredSoundDef = {
  layers: [
    // 1. Air whoosh (bandpass pink noise sweep)
    { noise: "pink", filter: { type: "bandpass", cutFrom: 900, cutTo: 2400, q: 1.8 }, duration: 0.09, rise: 0.02, gain: 0.45 },
    // 2. Crisp contact transient (high-passed white noise burst)
    { noise: "white", filter: { type: "highpass", cutFrom: 2600 }, duration: 0.035, delaySec: 0.04, rise: 0.001, gain: 0.65 },
    // 3. Chest-thump sub-thud (driven sine pitch drop)
    { osc: { wave: "sine", freqFrom: 155, freqTo: 42 }, duration: 0.16, delaySec: 0.04, rise: 0.002, drive: 0.55, gain: 0.85 },
    // 4. Metallic / jade harmonic FM ring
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
  camera.position.set(0, 4, 8);
  camera.lookAt(0, 1, 0);

  const rig = makeLightRig(scene, {
    sun: { azimuth: 0.7, elevation: 0.85, color: 0xfff3de, intensity: 2.4 },
    sky: 0x9ec5ff,
    ground: 0x4b4238,
  });
  const hero = new Mesh(new BoxGeometry(1, 2, 1), new MeshStandardMaterial({ color: 0x6688aa, roughness: 0.6 }));
  hero.position.set(0, 1, 0);
  scene.add(hero);

  const report = auditScene(scene, camera, { focus: { x: 0, y: 1, z: 0 }, ignoreOccluders: [hero] });
  if (!report.ok) throw new Error(report.issues.map((i) => `${i.code}: ${i.message}`).join("; "));

  rig.dispose();
  bank.dispose();
}
```

## 4. Hardware Budget (ThinkPad T480 / Intel UHD 620 Default)
`createKairosRenderer` ships low-end GPU defaults out of the box: `antialias: false` + post **FXAA**, `maxPixelRatio: 1.5`, **Bloom at `0.25×` resolution**, and **DRS** (`[1, 0.85, 0.75, 0.6]` with automatic CPU-bound guard). Keep every game within the T480 budget:
- **Draw calls:** `<= 150` per frame — call `instanceStatic(root)` (`kairos/client/scene`) to collapse repeated static props/foliage/tiles into single `InstancedMesh`es!
- **Lights:** `<= 4` active `PointLight`s total (`makeStage` defaults to `2` + `makeVfx` defaults to `2` = `4` total; opt-in `maxLights` on either).
- **Textures:** WebP `<= 1024×1024` inside GLBs.

## 5. Mandatory Visual Gate (Run in Order)
1. **`kairos inspect <asset.glb>`** — verify clip names, bone hierarchy, `minY`, `height`, triangle budget, and emissive materials before wiring into `makeStage`.
2. **`auditScene(scene, camera, { focus })`** — run inside `bun test` (0 GPU) to catch unlit scenes, empty meshes, NaN matrices, blown emissives, near-camera VFX, offscreen or occluded focus.
3. **`kairos shot --entry <shot.ts> --out <dir>`** — render real headless WebGPU PNG frames via optional Dawn (`bun-webgpu`, zero Chrome) and inspect the PNGs directly.
