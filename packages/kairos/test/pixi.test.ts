import { describe, expect, test } from "bun:test";
import { Container, Texture } from "pixi.js";
import { makePresenter } from "kairos/client";
import { makeCamera, makeRgbaTexture, makeStage, makeTilemap, makeVfx } from "kairos/pixi";
import { Transform, Visual, definePlugin, entityId, makeWorld } from "kairos/sim";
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

  test("declarative lazy SpriteAsset (url + builder + frames), stage.warm(), asset switch mid-load & zero-warning dispose with makeTilemap", async () => {
    const world = makeWorld({ seed: 2, plugins: [definePlugin({ id: "vis2", components: [Visual] })] });
    const e1 = world.spawn();
    world.attach(e1, Visual);
    const slot = world.slotOf(e1);
    if (slot !== undefined) world.write(Visual.fields.asset).set(slot, 1);

    const sharedUrlTex = makeRgbaTexture(new Uint8Array([20, 200, 100, 255]), 1, 1);
    const builtTex = makeRgbaTexture(new Uint8Array([240, 80, 40, 255]), 1, 1);
    let buildCalls = 0;
    let resolveDelayed: ((t: Texture) => void) | undefined;
    const delayedTex = makeRgbaTexture(new Uint8Array([50, 100, 240, 255]), 1, 1);

    const rootA = new Container();
    const stageA = makeStage({
      root: rootA,
      plane: "xz",
      pixelsPerMeter: 32,
      assets: [
        { id: "delayed", texture: "delayed.png" },
        { id: "built", texture: () => { buildCalls += 1; return builtTex; } },
        { id: "shared", texture: "shared.png" },
      ],
      load: (url) => {
        if (url === "shared.png") return Promise.resolve(sharedUrlTex);
        return new Promise<Texture>((res) => { resolveDelayed = res; });
      },
    });
    stageA.bind(world);
    // Project while "delayed.png" is still pending -> placeholder Texture.EMPTY, no crash!
    stageA.project(1);
    expect(stageA.sprite(e1)?.texture).toBe(Texture.EMPTY);
    // Switch entity to asset 2 ("built") BEFORE "delayed.png" resolves -> builder evaluated lazily once!
    if (slot !== undefined) world.write(Visual.fields.asset).set(slot, 2);
    stageA.project(1);
    expect(buildCalls).toBe(1);
    expect(stageA.sprite(e1)?.texture).toBe(builtTex);
    // Now "delayed.png" finishes -> pull-based stage NEVER clobbers e1's new "built" texture!
    resolveDelayed?.(delayedTex);
    await Promise.resolve();
    stageA.project(1);
    expect(stageA.sprite(e1)?.texture).toBe(builtTex);

    // Stage-built texture also used as a tilemap atlas: stage.dispose() must keep third-party "change" listener alive & destroy cleanly!
    let tilemapSourceChanged = 0;
    builtTex.source.on("change", () => { tilemapSourceChanged += 1; });
    const tilemap = makeTilemap({ cols: 2, rows: 2, tileSize: 16, atlas: builtTex.source, tiles: new Uint16Array(4).fill(1) });

    // Second stage shares "shared.png" URL -> disposing stageA must NOT destroy sharedUrlTex!
    const rootB = new Container();
    const stageB = makeStage({
      root: rootB,
      plane: "xz",
      pixelsPerMeter: 32,
      assets: [{ id: "shared", texture: "shared.png" }],
      load: () => Promise.resolve(sharedUrlTex),
    });
    await stageA.warm();
    await stageB.warm();
    stageA.dispose();
    expect(tilemapSourceChanged).toBeGreaterThan(0);
    expect(builtTex.destroyed).toBe(true);
    expect(sharedUrlTex.destroyed).toBe(false);

    // stageB still has intact borrowed URL texture!
    stageB.bind(world);
    if (slot !== undefined) world.write(Visual.fields.asset).set(slot, 1);
    stageB.project(1);
    expect(stageB.sprite(e1)?.texture).toBe(sharedUrlTex);

    tilemap.dispose();
    stageB.dispose();
    sharedUrlTex.destroy(true);
    delayedTex.destroy(true);

    // #6, #7, #8 regressions: disposed stage never runs warm/frames builders, throwing builder stays failed until warm(), sync-throwing loader rejects via AggregateError!
    let framesRan = 0;
    const stageDisposed = makeStage({
      root: new Container(),
      plane: "xz",
      pixelsPerMeter: 32,
      assets: [{ id: "f", texture: Texture.WHITE, frames: () => { framesRan += 1; return [Texture.WHITE]; } }],
    });
    const warmP = stageDisposed.warm();
    stageDisposed.dispose();
    await warmP;
    await stageDisposed.warm();
    expect(framesRan).toBe(0);

    let badBuilds = 0;
    const loadErrs: string[] = [];
    const stageErr = makeStage({
      root: new Container(),
      plane: "xz",
      pixelsPerMeter: 32,
      assets: [
        { id: "bad_build", texture: () => { badBuilds += 1; throw new Error("build_fail"); } },
        { id: "sync_throw", texture: "sync://fail" },
      ],
      load: () => { throw new Error("sync_load_fail"); },
      onLoadError: (u) => { loadErrs.push(u); },
    });
    stageErr.bind(world);
    if (slot !== undefined) world.write(Visual.fields.asset).set(slot, 1);
    stageErr.project(1);
    stageErr.project(1);
    expect(badBuilds).toBe(1); // stays failed until warm()!
    expect(loadErrs).toContain("bad_build");
    let caughtWarm: unknown;
    try { await stageErr.warm(); } catch (e: unknown) { caughtWarm = e; }
    expect(caughtWarm).toBeInstanceOf(AggregateError);
    stageErr.dispose();

    // Stage2d.projectActors: string/index assets, capture+interpolation, asset-switch snap (no lerp from 0), baseTint restore after flash, scale composition & validation!
    const rootP = new Container();
    const tA = makeRgbaTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    const tB = makeRgbaTexture(new Uint8Array([200, 200, 200, 255]), 1, 1);
    const stageP = makeStage({
      root: rootP,
      plane: "xz",
      pixelsPerMeter: 10,
      assets: [
        { id: "cardA", texture: tA, scale: 2 },
        { id: "cardB", texture: tB, scale: 1 },
      ],
    });
    const a1 = entityId(50);
    stageP.projectActors([{ id: a1, asset: "cardA", x: 2, y: 0, z: 3, tint: 0x33ccff, scale: 1.5 }], 0.25);
    expect(stageP.size).toBe(1);
    expect(stageP.sprite(a1)?.position.x).toBeCloseTo(20, 4); // brand-new snaps even at alpha=0.25!
    expect(stageP.sprite(a1)?.scale.x).toBeCloseTo(3, 4); // asset.scale(2) * actor.scale(1.5) = 3!
    expect(stageP.sprite(a1)?.tint).toBe(0x33ccff);

    // Hit-flash then expire -> restores baseTint (0x33ccff), NOT hardcoded 0xffffff!
    stageP.flash(a1, { color: 0xff0000, durationSec: 0.05 });
    expect(stageP.sprite(a1)?.tint).toBe(0xff0000);
    stageP.stepPresentation(0.1);
    expect(stageP.sprite(a1)?.tint).toBe(0x33ccff);

    // capture() + alpha=0.5 interpolates smoothly from x=2 -> x=6 (screen 20 -> 60 @ 0.5 = 40)!
    stageP.capture();
    stageP.projectActors([{ id: a1, asset: "cardA", x: 6, y: 0, z: 3, tint: 0x33ccff }], 0.5);
    expect(stageP.sprite(a1)?.position.x).toBeCloseTo(40, 4);

    // Switching asset from cardA -> cardB snaps cleanly to new pose (even at alpha=0.25 — fixes old isNew bug!)
    stageP.projectActors([{ id: a1, asset: "cardB", x: 12, y: 0, z: 0 }], 0.25);
    expect(stageP.sprite(a1)?.position.x).toBeCloseTo(120, 4);
    expect(stageP.sprite(a1)?.tint).toBe(0xffffff); // omitted tint resets to white!

    // Duplicate actor id & unknown asset throw RangeError without mutating stage!
    expect(() => stageP.projectActors([{ id: a1, asset: "cardA", x: 0, y: 0 }, { id: a1, asset: "cardB", x: 0, y: 0 }])).toThrow(RangeError);
    expect(() => stageP.projectActors([{ id: a1, asset: "nope", x: 0, y: 0 }])).toThrow(RangeError);
    expect(stageP.size).toBe(1);

    // bind(world) clears actor-mode entries cleanly & project(world) validates invalid asset index WITHOUT wiping existing sprite!
    stageP.bind(world);
    expect(stageP.size).toBe(0);
    if (slot !== undefined) world.write(Visual.fields.asset).set(slot, 1);
    stageP.project(1);
    expect(stageP.size).toBe(1);
    if (slot !== undefined) world.write(Visual.fields.asset).set(slot, 99);
    expect(() => stageP.project(1)).toThrow(RangeError);
    expect(stageP.size).toBe(1);
    stageP.dispose();
    tA.destroy(true);
    tB.destroy(true);
  });
});
