---
name: kairos-blender
description: Author 3D models, rigs, animations, and VFX (slash/impact meshes, fire/smoke/explosion flipbooks, procedural Geometry Nodes & PBR bakes) in Blender 5.3.1 via `rust-blender-mcp` + `nano-banana` WebP textures (<= 1024px) and load `.glb` assets cleanly into `kairos/three` (`makeStage` / `makeInstances`).
---

# Kairos × Blender 5.3.1 (`rust-blender-mcp`) + `nano-banana` Asset & VFX Pipeline

Kairos Engine does **not** include a procedural 3D modeler or rig/clip DSL — author all 3D art, characters, animations, and custom VFX meshes/flipbooks in **Blender 5.3.1** via `rust-blender-mcp` and export clean `.glb` / `.webp` assets!

## Entrypoint Map
- `kairos/three`: `makeStage`, `makeInstances`, `makeVfx`, `makeTwoBoneIk`, `makeInertializer` — loads `.glb` characters/props/VFX meshes and plays embedded/external clips on CPU or GPU (`RGBA32F` pose texture).
- `kairos/testing/three`: `auditScene`, `measureClipJoints` — verifies draw/texture budgets, rest-pose-compensated 3D twist, and loop-closure seams on `.glb` rigs.

## Pipeline 1 — Characters, Props & Rigs → `.glb`
1. **Model & UV in Blender (`rust-blender-mcp`):** keep units in metres (`1 BU = 1 m`), origin at feet `(0, 0, 0)`, facing `-Y` / `+Z` consistently, non-overlapping UVs, outward normals (`look` with `shading=face_orientation` & `uv_checker`), and `<= 1` material per surface family (minimize draw calls!).
2. **Textures via `nano-banana`:** draft with `nano-banana -m gemini-3.1-flash-image -o ~/.cache/ci-tmp/proj/raw.png "seamless tileable ..., flat lighting, no shadows, orthographic"`, resize to `<= 1024px` WebP (`magick raw.png -resize 1024x1024 -quality 85 public/assets/tex.webp`).
3. **Rig, Sockets & Clips:** keep bone count lean (`<= 48` bones for GPU `makeInstances` crowds!), add empty socket nodes (`hand_r`, `back_mount`) for `VisualAsset.sockets`, author clean looping idle/run + non-looping action clips, run `measure action=check` before export.
4. **Export & Verify:** export `.glb` (`file action=export`, glTF 2.0 binary, `+Y Up`, apply modifiers, pack textures), then inspect & audit with:
   - `kairos inspect public/assets/hero.glb --json`
   - `kairos doctor public/assets/hero.glb --max-draws 16 --max-tex 1024`
   - `kairos preview public/assets/hero.glb --clip Idle --out ~/.cache/ci-tmp/proj/idle.png`

## Pipeline 2 — Blender 5.3.1 VFX (Custom Meshes, Soft Sprites, Geometry Nodes & PBR Bakes)
1. **Slash / Impact / Aura Meshes → `.glb`:** model curved crescent/shockwave/cone meshes with clean radial UVs `(u = arc, v = width)`; export lightweight `.glb` and pass its `BufferGeometry` into `makeVfx({ scene, shapes: { slash: geo } })` or drive a custom `MeshBasicNodeMaterial` via `makeStage`!
2. **Fire / Smoke / Glow Particle Sprites → `.webp`:** render soft centered radial fire/smoke/spark sprites (`<= 512px` WebP, transparent or black additive background) and feed into `makeVfx({ scene, textures: { flame } })` (if your game needs animated flipbooks, drive UV offsets in a custom TSL `MeshBasicNodeMaterial`).
3. **Procedural Geometry Nodes & PBR Bake:** use Geometry Nodes for procedural rocks/foliage/debris/ruins, realize instances, and `bake` normal/AO/roughness/albedo maps onto low-poly game meshes (`<= 1024px` WebP) before `.glb` export!

## Loading `.glb` Assets & GPU Crowd Instancing in `kairos/three`
```ts
import { BoxGeometry, Mesh, MeshStandardMaterial, Scene } from "three/webgpu";
import { Visual, definePlugin, makeWorld } from "kairos/sim";
import { makeInstances, makeStage } from "kairos/three";

export function verifyGlbCrowdFlow(): void {
  const scene = new Scene();
  const template = new Mesh(new BoxGeometry(0.6, 1.8, 0.6), new MeshStandardMaterial({ color: 0x8b9eb3 }));
  const crowd = makeInstances({ model: template, parent: scene, capacity: 64 });
  const slot = crowd.acquire();
  if (slot < 0) throw new Error("Expected free instance slot");
  crowd.set(slot, { tint: 0xffddaa, flash: { color: 0xffffff, intensity: 0.5 } });
  crowd.flush();

  const world = makeWorld({ seed: 1, plugins: [definePlugin({ id: "vis", components: [Visual] })] });
  const e = world.spawn();
  world.attach(e, Visual);
  const ds = world.slotOf(e);
  if (ds !== undefined) world.write(Visual.fields.asset).set(ds, 1);

  const stage = makeStage({
    scene,
    assets: [{ id: "mob", instances: 64 }],
    builders: { mob: () => template },
  });
  stage.bind(world);
  stage.project(1, () => 1 / 60);

  stage.dispose();
  crowd.dispose();
  template.geometry.dispose();
  template.material.dispose();
}
```
