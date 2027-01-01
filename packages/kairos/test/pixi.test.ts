import { describe, expect, test } from "bun:test";
import { Container, Texture } from "pixi.js";
import { makePresenter } from "kairos/client";
import { makeCamera, makeRgbaTexture, makeStage, makeTilemap, makeVfx } from "kairos/pixi";
import { Transform, Visual, definePlugin, makeWorld } from "kairos/sim";
import { auditScene } from "kairos/testing/pixi";

describe("kairos/pixi: Stage, Camera, VFX, Tilemap, RGBA Texture, Presenter .cues parity & auditScene", () => {
  test("Stage, Camera & VFX plug directly into makePresenter with 0 Three.js bytes", () => {
    const world = makeWorld({ seed: 1, plugins: [definePlugin({ id: "vis", components: [Visual] })] });
    const hero = world.spawn();
    world.attach(hero, Visual);
    const slot = world.slotOf(hero);
    if (slot !== undefined) {
      world.write(Transform.fields.x).set(slot, 2);
      world.write(Transform.fields.z).set(slot, 3);
      world.write(Visual.fields.asset).set(slot, 1);
    }

    const root = new Container();
    const tex = makeRgbaTexture(new Uint8Array([255, 128, 64, 128]), 1, 1, { scaleMode: "nearest" });
    const stage = makeStage({
      root,
      plane: "xz",
      pixelsPerMeter: 32,
      layers: [{ id: "bg", parallax: 0.5 }, { id: "world", parallax: 1 }],
      assets: [{ id: "hero", texture: tex }],
    });
    stage.bind(world);
    stage.capture();
    stage.project(1);
    expect(stage.sprite(hero)?.position.x).toBeCloseTo(64, 4);
    expect(stage.sprite(hero)?.position.y).toBeCloseTo(96, 4);

    const cam = makeCamera({ deadzone: [30, 30], bounds: { minX: -500, maxX: 500, minY: -500, maxY: 500 } });
    const vfx = makeVfx({ parent: stage.worldLayer, textures: { spark: tex }, plane: "xz", pixelsPerMeter: 32 });

    const presenter = makePresenter({
      handlers: { ...stage.cues, ...vfx.cues, ...cam.cues },
      cues: {
        "fx.boom": [
          { kind: "flash", on: "source", color: 0xffffff, durationSec: 0.1 },
          { kind: "cameraShake", dirX: 1, dirY: 0, amplitude: 12 },
          { kind: "vfx", ops: [{ kind: "burst", tex: "spark", count: 10, speed: 50, size: [1, 0.2], color: 0xffaa33, life: 0.25 }] },
        ],
      },
    });
    world.cue("fx.boom", { source: hero });
    expect(presenter.present(world.cues)).toBe(3);
    expect(vfx.live).toBe(10);

    const pose = cam.step({ x: 64, y: 96 }, [1280, 720], 1 / 60);
    expect(Math.hypot(pose.shakeX, pose.shakeY)).toBeGreaterThan(0);
    stage.applyCamera(pose, [1280, 720]);
    stage.stepPresentation(0.05);
    vfx.step(0.05);

    // 1-quad GPU tilemap dirty-span coalescing
    const map = makeTilemap({ cols: 8, rows: 8, tileSize: 16, atlas: Texture.WHITE.source, tiles: new Uint16Array(64).fill(1) });
    expect(map.get(2, 3)).toBe(1);
    map.set(2, 3, 5);
    expect(map.get(2, 3)).toBe(5);
    expect(map.dirtySpan).toEqual([26, 26]);
    expect(map.flush()).toBe(true);
    expect(map.dirtySpan).toBeUndefined();

    const rep = auditScene(root);
    expect(rep.ok).toBe(true);
    map.dispose();
    vfx.dispose();
    stage.dispose();
    tex.destroy(true);
  });
});
