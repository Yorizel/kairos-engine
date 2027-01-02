---
name: kairos-blender
description: MANDATORY for ALL 3D art, characters, props, rigs, animations, PBR textures, and VFX meshes/sprites in Kairos Engine — strictly forbids synthetic 3D geometry or hand-painted `<canvas>` textures in TypeScript! Author everything in Blender 5.3.1 via `rust-blender-mcp` (Poly Haven CC0 + Cycles PBR `bake` + `UAL1_Standard.glb` 43 CC0 mocaps) + `nano-banana` WebP (`<= 1024px`) and load declaratively into `kairos/three` via `.glb`/`.webp` URLs (`makeStage` / `makeInstances`).
---

# Kairos × Blender 5.3.1 (`rust-blender-mcp`) + `nano-banana` Asset & VFX Pipeline

## RULE #1 — ZERO SYNTHETIC 3D / ANIM / VFX / TEXTURE ART IN TYPESCRIPT (INVIOLABLE!)
- **STRICTLY FORBIDDEN in game TypeScript:** NEVER build characters, armor, weapons, creatures, buildings, ruins, trees, rocks, boats, terrain props, or VFX meshes with synthetic Three.js geometry (`BoxGeometry`, `CylinderGeometry`, `SphereGeometry`, `IcosahedronGeometry`, `LatheGeometry`, `ExtrudeGeometry`), NEVER author synthetic keyframe rigs in TS, and NEVER hand-paint textures onto `<canvas>`!
- **EVERY 3D asset, rig, animation, PBR texture & VFX comes from Blender 5.3.1 (`rust-blender-mcp`) → `.glb` + `.webp` (`<= 1024px`):**
  - Use the built-in **Poly Haven CC0** library inside `rust-blender-mcp` (`assets`) for real PBR materials & props.
  - Use **Cycles PBR `bake`** (Albedo / Normal / Roughness / AO packed to `<= 1024px` WebP) — **NEVER flat untextured single-color meshes or cylindrical mannequins!**
  - Use **`nano-banana`** (`<= 1024px` WebP) for stylized illustrations, emblems, skyboxes, and surface textures.
  - Use **`/home/yorizel/.cache/kairos-anim-cc0/UAL1_Standard.glb`** (65 bones, 43 CC0 mocap clips) as the humanoid animation base rather than hand-coding rotations in TS!
- **100% ECS Loaded & Linked:** every `.glb`, external clip, `.webp`, and `.ogg` lives in a declarative catalog (`id → url`). `makeStage` loads via **`url: "/assets/..."`** (`builders` exists ONLY for headless disk-free unit tests — NEVER for game art!).
- **Safe Multi-Agent Parallelism in `rust-blender-mcp`:** launch a dedicated Blender instance via `session action=launch` and pass its `instance` PID on every subsequent Blender call so parallel agents never clobber each other's scenes.

## Entrypoint Map
- `kairos/three`: `makeStage`, `makeInstances`, `makeVfx`, `makeTwoBoneIk`, `makeInertializer` — loads `.glb` characters/props/VFX meshes via `url` and plays embedded/external clips on CPU or GPU (`RGBA32F` pose texture).
- `kairos/testing/three`: `auditScene`, `measureClipJoints` — verifies draw/texture budgets, rest-pose-compensated 3D twist, and loop-closure seams on `.glb` rigs.

## Pipeline 1 — Characters, Props & Rigs → `.glb`
1. **Model, Material & UV in Blender (`rust-blender-mcp`):** keep units in metres (`1 BU = 1 m`), origin at feet `(0, 0, 0)`, facing `-Y` / `+Z` consistently, non-overlapping UVs, outward normals (`look` with `shading=face_orientation` & `uv_checker`), real PBR materials (Poly Haven CC0 / Cycles `bake` / `nano-banana`), and `<= 1` material per surface family (minimize draw calls!).
2. **Textures via `nano-banana`:** draft with `nano-banana -m gemini-3.1-flash-image -o ~/.cache/ci-tmp/proj/raw.png "seamless tileable ..., flat lighting, no shadows, orthographic"`, resize to `<= 1024px` WebP (`magick raw.png -resize 1024x1024 -quality 85 public/assets/tex.webp`).
3. **Rig, Sockets & Clips:** retarget from `/home/yorizel/.cache/kairos-anim-cc0/UAL1_Standard.glb`, keep bone count lean (`<= 48` bones for GPU `makeInstances` crowds!), add empty socket nodes (`hand_r`, `back_mount`) for `VisualAsset.sockets`, and run `measure action=check` before export.
4. **Export & Verify:** export `.glb` (`file action=export`, glTF 2.0 binary, `+Y Up`, apply modifiers, pack textures), then inspect & audit with:
   - `kairos inspect public/assets/hero.glb --json`
   - `kairos doctor public/assets/hero.glb --max-draws 16 --max-tex 1024`
   - `kairos preview public/assets/hero.glb --clip Idle --out ~/.cache/ci-tmp/proj/idle.png`

## Animation Sources in Blender 5.3.1 (MIT / CC0 Only — NEVER Download NC Assets!)
- **Combat, weapons & heroic actions:** retarget from `/home/yorizel/.cache/kairos-anim-cc0/UAL1_Standard.glb` (CC0, 65 bones, 43 mocap clips) + refine keyframes in Blender.
- **NPC life (180 presets), crafts/tools, stairs & foot-slide-free locomotion:** use **Ajian Motion 6.5.1 (100% MIT source)** at `/home/yorizel/.cache/kairos-ajian-motion/` (`Motions/BVH/`, 500 `.bvh`, 51 bones) or generate via `/home/yorizel/.cache/kairos-ajian-motion/.venv/bin/python motion.py --find npc` / `--preset <id> --out tmp.bvh` / `--example run --speed ... --turn ... --out tmp.bvh` + `--check tmp.json` → import `.bvh` into Blender 5.3.1, retarget to the game rig, and export `.glb`!
- **License rule:** NEVER download `Full-Kit.zip` or the Non-Commercial `Ajian AC02` character mesh — use ONLY the MIT motion/BVH source.

## Pipeline 2 — Blender 5.3.1 VFX (Custom Meshes, Soft Sprites, Geometry Nodes & PBR Bakes)
1. **Slash / Impact / Aura Meshes → `.glb`:** model curved crescent/shockwave/cone meshes with clean radial UVs `(u = arc, v = width)`; export lightweight `.glb` and pass its `BufferGeometry` into `makeVfx({ scene, shapes: { slash: geo } })` or drive a custom `MeshBasicNodeMaterial` via `makeStage`!
2. **Fire / Smoke / Glow Particle Sprites → `.webp`:** render soft centered radial fire/smoke/spark sprites (`<= 512px` WebP, transparent or black additive background) from Blender or `nano-banana` and feed into `makeVfx({ scene, textures: { flame } })` (if your game needs animated flipbooks, drive UV offsets in a custom TSL `MeshBasicNodeMaterial`).
3. **Procedural Geometry Nodes & PBR Bake:** use Geometry Nodes for procedural rocks/foliage/debris/ruins, realize instances, and `bake` normal/AO/roughness/albedo maps onto low-poly game meshes (`<= 1024px` WebP) before `.glb` export!

## ECS Declarative `.glb` URL Loading & GPU Crowd Instancing (Headless Test Stub Only!)
```ts
import { BoxGeometry, Mesh, MeshStandardMaterial, Scene } from "three/webgpu";
import { Visual, definePlugin, makeWorld } from "kairos/sim";
import { makeInstances, makeStage, type LoadedModel } from "kairos/three";

export function verifyGlbCrowdFlow(): void {
  const scene = new Scene();
  // Headless disk-free test stub ONLY — real games NEVER construct BoxGeometry in TS; always export `.glb` from Blender 5.3.1!
  const stub = new Mesh(new BoxGeometry(0.6, 1.8, 0.6), new MeshStandardMaterial({ color: 0x8b9eb3 }));
  const loadStub = (_url: string): Promise<LoadedModel> => Promise.resolve({ scene: stub, animations: [] });

  const crowd = makeInstances({ model: stub, parent: scene, capacity: 64 });
  const slot = crowd.acquire();
  if (slot < 0) throw new Error("Expected free instance slot");
  crowd.set(slot, { tint: 0xffddaa, flash: { color: 0xffffff, intensity: 0.5 } });
  crowd.flush();

  const world = makeWorld({ seed: 1, plugins: [definePlugin({ id: "vis", components: [Visual] })] });
  const e = world.spawn();
  world.attach(e, Visual);
  const ds = world.slotOf(e);
  if (ds !== undefined) world.write(Visual.fields.asset).set(ds, 1);

  // Declarative ECS catalog pattern: entity stores Visual.asset index -> Stage loads `/assets/mob.glb` via `url`!
  const stage = makeStage({
    scene,
    assets: [{ id: "mob", url: "/assets/mob.glb", instances: 64 }],
    load: loadStub,
  });
  stage.bind(world);
  stage.project(1, () => 1 / 60);

  stage.dispose();
  crowd.dispose();
  stub.geometry.dispose();
  stub.material.dispose();
}
```
