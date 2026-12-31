import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BitmapFont, BufferImageSource, Cache, Container, Rectangle, Texture } from "pixi.js";
import {
  BoxGeometry,
  DataTexture,
  EquirectangularReflectionMapping,
  HalfFloatType,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
  StaticDrawUsage,
  type Node,
} from "three/webgpu";
import { defineAnimGraph, defineClip, defineRig } from "kairos/client/anim";
import { makeFxClock } from "kairos/client/fx-clock";
import { buildStudioEnvTexture, makeLightRig } from "kairos/client/light";
import { createDrsController, createDrsDriver, createKairosRenderer, type KairosRendererOptions } from "kairos/client/renderer";
import { makeCuePresenter, makeInstancePool, makeStage } from "kairos/client/scene";
import { makeSoundBank, mixSoundTrackPcm } from "kairos/client/sound";
import { makeVfx } from "kairos/client/vfx";
import { makeCamera2d, makeStage2d } from "kairos/client-2d/stage";
import { makeTilemap2d, TILEMAP_GLSL_FRAG, TILEMAP_GLSL_VERT } from "kairos/client-2d/tilemap";
import { makeVfx2d } from "kairos/client-2d/vfx";
import { createKairosOxlintConfig, type OxlintBuiltinPlugin, type OxlintRuleSeverity } from "../../oxlint/src/preset.ts";
import { compositeRgbaOver } from "../src/cli/_dawn.ts";
import { computeBenchStats } from "../src/cli/bench.ts";
import { cueBinding } from "kairos/protocol/cue";
import { Transform, Visual } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { makeGrid2d } from "kairos/sim/spatial";
import { makeWorld } from "kairos/sim/world";

const IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu;

const feedDrsWindow = (drs: ReturnType<typeof createDrsController>, ms: number, tSec: number): number | undefined => {
  const out: { scale: number | undefined } = { scale: undefined };
  for (let i = 0; i < 5; i += 1) {
    const s = drs.sample(ms, tSec + i * 0.033);
    if (s !== undefined) out.scale = s;
  }
  return out.scale;
};

const composeCheck: KairosRendererOptions["compose"] = (frame: Node<"vec4">) => frame.mul(0.95);
const isHtmlCanvas = (v: unknown): v is HTMLCanvasElement => typeof v === "object" && v !== null && "getContext" in v;

function walkStaticImports(entryPath: string, visited = new Set<string>(), external = new Set<string>()): ReadonlySet<string> {
  const abs = resolve(entryPath);
  if (visited.has(abs)) return external;
  visited.add(abs);
  const src = readFileSync(abs, "utf8");
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1];
    if (spec === undefined) continue;
    if (spec.startsWith(".")) {
      const target = resolve(dirname(abs), spec);
      if (target.endsWith(".ts")) walkStaticImports(target, visited, external);
    } else {
      external.add(spec);
    }
  }
  return external;
}

describe("v0.13.0: PixiJS v8 2D Backend, Zero-Leak Isolation, T480 VSync DRS Fix & 5 Surgical 3D Upgrades", () => {
  test("zero-leak dependency isolation: client-2d/*, input, sound, ui, fx-clock, cli/main never reach three; client/* never reaches pixi.js", () => {
    const srcRoot = resolve(import.meta.dir, "../src");
    const noThreeEntries = [
      "client-2d/renderer.ts",
      "client-2d/stage.ts",
      "client-2d/vfx.ts",
      "client-2d/tilemap.ts",
      "client/input.ts",
      "client/sound.ts",
      "client/ui.ts",
      "client/fx-clock.ts",
      "cli/main.ts",
    ];
    for (const rel of noThreeEntries) {
      const deps = walkStaticImports(join(srcRoot, rel));
      const leakedThree = Array.from(deps).filter((d) => d === "three" || d.startsWith("three/"));
      expect(leakedThree).toEqual([]);
    }

    const noPixiEntries = [
      "client/renderer.ts",
      "client/scene.ts",
      "client/model.ts",
      "client/anim.ts",
      "client/vfx.ts",
      "client/light.ts",
      "client/camera.ts",
    ];
    for (const rel of noPixiEntries) {
      const deps = walkStaticImports(join(srcRoot, rel));
      const leakedPixi = Array.from(deps).filter((d) => d === "pixi.js" || d.startsWith("pixi.js/"));
      expect(leakedPixi).toEqual([]);
    }
  });

  test("T480 60Hz VSync DRS quantization fix + injectable clock createDrsDriver", () => {
    // Case A (T480 GPU-bound under 60Hz VSync): 1.0=33.3ms (real 24ms) -> 0.85=33.3ms (real 19ms, still quantized!) -> 0.75=16.7ms (real 15ms, crosses VSync!)
    const gpuDrs = createDrsController({ windowFrames: 5 });
    expect(feedDrsWindow(gpuDrs, 33.33, 1.0)).toBe(0.85);
    expect(feedDrsWindow(gpuDrs, 33.33, 2.5)).toBe(0.75); // probes deeper instead of bouncing back to 1.0!
    expect(gpuDrs.cpuLocked).toBe(false);
    expect(feedDrsWindow(gpuDrs, 16.67, 4.0)).toBeUndefined(); // crossed VSync -> GPU-bound confirmed, stays smoothly at 0.75!
    expect(gpuDrs.scale).toBe(0.75);
    expect(gpuDrs.cpuLocked).toBe(false);

    // Case B (Genuine CPU-bound under 60Hz VSync): all tiers stuck at 33.33ms -> reverts to 1.0 and locks 30s!
    const cpuDrs = createDrsController({ windowFrames: 5 });
    expect(feedDrsWindow(cpuDrs, 33.33, 1.0)).toBe(0.85);
    expect(feedDrsWindow(cpuDrs, 33.33, 2.5)).toBe(0.75);
    expect(feedDrsWindow(cpuDrs, 33.33, 4.0)).toBe(0.6);
    expect(feedDrsWindow(cpuDrs, 33.33, 5.5)).toBe(1); // exhausted lowest tier with 0 improvement -> reverts & locks!
    expect(cpuDrs.scale).toBe(1);
    expect(cpuDrs.cpuLocked).toBe(true);

    // Injectable-clock createDrsDriver drives scale deterministically with fake clock (0 real timers!)
    const clock = { ms: 1000 };
    const applied: number[] = [];
    const driver = createDrsDriver(createDrsController({ windowFrames: 5 }), () => clock.ms, (s) => { applied.push(s); });
    for (let i = 0; i < 6; i += 1) {
      clock.ms += 25;
      driver.tick();
    }
    expect(applied).toEqual([0.85]);
    expect(driver.scale).toBe(0.85);
  });

  test("kairos/client-2d headless suite: Camera2d, Stage2d (isRenderGroup, flash, BitmapText floater, cull), Vfx2d (ParticleContainer + ribbon) & Tilemap2d", () => {
    // 1. Camera2d: deadzone, look-ahead, zoom clamp, room bounds, directional shake
    const cam = makeCamera2d({
      deadzone: [40, 20],
      lookAhead: 0.5,
      zoom: [0.5, 2],
      initialZoom: 1,
      bounds: { minX: 0, maxX: 400, minY: 0, maxY: 300 },
    });
    const p0 = cam.step({ x: 200, y: 150 }, [200, 150], 0.016);
    expect(p0.x).toBeCloseTo(200, 2);
    cam.shake({ dirX: 1, dirY: 0, amplitude: 12, decay: 10 });
    const pShake = cam.step({ x: 205, y: 150 }, [200, 150], 0.016);
    expect(Math.abs(pShake.shakeX)).toBeGreaterThan(0);
    cam.setZoom(5); // clamped to maxZoom = 2
    const pZoom = cam.step({ x: 999, y: 999 }, [200, 150], 0.1);
    expect(pZoom.zoom).toBeLessThanOrEqual(2);
    expect(pZoom.x).toBeLessThanOrEqual(400);

    // 2. Stage2d: isRenderGroup parallax layers, xz projection, silhouette flash overlay, preinstalled BitmapFont floater, cull
    const fontTex = Texture.WHITE;
    const fontName = "KairosTestBmp";
    const bmpFont = new BitmapFont({
      data: {
        fontFamily: fontName,
        fontSize: 16,
        lineHeight: 16,
        baseLineOffset: 12,
        pages: [{ id: 0, file: "page0.png" }],
        chars: {
          "4": { id: 52, page: 0, x: 0, y: 0, width: 8, height: 16, xOffset: 0, yOffset: 0, xAdvance: 8, letter: "4", kerning: {} },
          "2": { id: 50, page: 0, x: 0, y: 0, width: 8, height: 16, xOffset: 0, yOffset: 0, xAdvance: 8, letter: "2", kerning: {} },
        },
      },
      textures: [fontTex],
    });
    Cache.set(`${fontName}-bitmap`, bmpFont);
    const world = makeWorld({ plugins: [Plugin.make({ id: "st2d", components: [Transform, Visual] })] });
    const e = world.spawn();
    world.attach(e, Transform);
    world.attach(e, Visual);
    const s = world.slotOf(e);
    if (s !== undefined) {
      world.write(Transform.fields.x).set(s, 4);
      world.write(Transform.fields.z).set(s, 3);
      world.write(Visual.fields.asset).set(s, 1);
    }
    const root = new Container();
    const stage = makeStage2d({
      root,
      plane: "xz",
      pixelsPerMeter: 20,
      layers: [
        { id: "bg", parallax: 0.5, cullArea: new Rectangle(0, 0, 500, 500) },
        { id: "world", parallax: 1 },
      ],
      assets: [{ id: "bot", texture: Texture.WHITE, flashTexture: Texture.WHITE }],
      floaters: { font: fontName, capacity: 4 },
    });
    expect(stage.worldLayer.isRenderGroup).toBe(true);
    stage.bind(world);
    stage.project(1);
    expect(stage.sprite(e)?.position.x).toBeCloseTo(80, 2);
    expect(stage.sprite(e)?.position.y).toBeCloseTo(60, 2);
    const beforeChildren = stage.worldLayer.children.length;
    stage.flash(e, { color: 0xffffff, durationSec: 0.1 });
    expect(stage.worldLayer.children.length).toBe(beforeChildren + 1); // sibling overlay on Container (0 Pixi v8 Sprite.addChild warnings!)
    stage.floater(4, 3, "42", { color: 0xffdd44, life: 0.4 });
    stage.stepPresentation(0.15);
    expect(stage.worldLayer.children.length).toBe(beforeChildren); // overlay cleanly recycled!
    stage.applyCamera(p0, [640, 360]);
    stage.cull({ x: 0, y: 0, width: 640, height: 360 });

    // 3. Vfx2d: ParticleContainer flat pool + 2D ribbon
    const vfx = makeVfx2d({ parent: stage.worldLayer, textures: { p: Texture.WHITE } });
    vfx.play([{ kind: "burst", tex: "p", count: 20, speed: 50, size: [1, 0.2], color: 0xffaa33, life: 0.1 }], { x: 0, y: 0 });
    expect(vfx.live).toBe(20);
    vfx.step(0.05);
    expect(vfx.live).toBe(20);
    vfx.step(0.1);
    vfx.step(0.1);
    expect(vfx.live).toBe(0);
    const rib = vfx.ribbon({ life: 0.2, width: 10, minStep: 2 });
    rib.step(0, 0, 1, 0.016);
    rib.step(10, 0, 1, 0.016);
    rib.step(20, 5, 1, 0.016);
    expect(rib.pointCount).toBe(3);

    // 4. Tilemap2d: packing, dirty span coalescing & flush
    const atlas = new BufferImageSource({ resource: new Uint8Array(64 * 64 * 4), width: 64, height: 64, format: "rgba8unorm" });
    const tiles = new Uint16Array(16);
    tiles[0] = 1;
    const tm = makeTilemap2d({ cols: 4, rows: 4, tileSize: 16, atlas, tiles });
    expect(tm.get(0, 0)).toBe(1);
    expect(tm.dirtySpan).toBeUndefined();
    tm.set(1, 0, 5);
    tm.set(3, 2, 300); // > 255 tests RG 16-bit packing!
    expect(tm.get(3, 2)).toBe(300);
    expect(tm.dirtySpan).toEqual([1, 11]);
    expect(tm.flush()).toBe(true);
    expect(tm.dirtySpan).toBeUndefined();
    expect(tm.flush()).toBe(false);

    tm.dispose();
    vfx.dispose();
    stage.dispose();
    atlas.destroy();
  });

  test("5 surgical 3D upgrades + T480 audio loop & spherical light follow: AnimGraph, VFX forces+onEnd, Studio IBL, compose Node<'vec4'>, InstancePool & Floating Origin", () => {
    // 1. compose type compiles cleanly with Node<"vec4"> operations and zero `as` casts!
    expect(typeof composeCheck).toBe("function");

    // 2. defineAnimGraph: 1D blend, 2D blend, crossfade, dominant-clip AnimEvents + makeStage integration
    const rig = defineRig({
      surfaces: { s: { color: 0x667788 } },
      root: { name: "hips", parts: [{ shape: "box", surface: "s", size: [0.4, 0.4, 0.4] }] },
    });
    const idleClip = defineClip(rig, "idle", { duration: 1, joints: { hips: [{ at: 0, pos: [0, 0, 0] }, { at: 1, pos: [0, 0, 0] }] } });
    const walkClip = defineClip(rig, "walk", { duration: 1, joints: { hips: [{ at: 0, pos: [0, 0, 0] }, { at: 0.5, pos: [0, 0.2, 0] }, { at: 1, pos: [0, 0, 0] }] } });
    const runClip = defineClip(rig, "run", { duration: 0.5, joints: { hips: [{ at: 0, pos: [0, 0, 0] }, { at: 0.25, pos: [0, 0.5, 0] }, { at: 0.5, pos: [0, 0, 0] }] } });
    const graph = defineAnimGraph({
      params: { speed: 0, moving: false },
      initial: "idle",
      states: {
        idle: { clip: "idle" },
        loco: { blend1d: { param: "speed", points: [{ at: 0, clip: "walk" }, { at: 1, clip: "run" }] } },
      },
      transitions: [
        { from: "idle", to: "loco", when: (p) => p.moving === true, fade: 0.2 },
        { from: "loco", to: "idle", when: (p) => p.moving === false, fade: 0.2 },
      ],
      events: [{ clip: "run", atSec: 0.25, id: "step_r" }],
    });
    const gInst = graph.instantiate(new Map([["idle", 1], ["walk", 1], ["run", 0.5]]));
    const fired: string[] = [];
    gInst.step({ moving: true, speed: 0.5 }, 0.1, (ev) => { fired.push(ev); });
    expect(gInst.state).toBe("loco");
    const wSum = Array.from(gInst.weights.values()).reduce((a, b) => a + b, 0);
    expect(wSum).toBeCloseTo(1, 4);
    gInst.step({ moving: true, speed: 1.0 }, 0.2, (ev) => { fired.push(ev); });
    gInst.step({ moving: true, speed: 1.0 }, 0.2, (ev) => { fired.push(ev); });
    expect(fired).toContain("step_r");

    // Wire graph + Floating Origin directly into makeStage!
    const world = makeWorld({ plugins: [Plugin.make({ id: "v13_st", components: [Transform, Visual] })] });
    const ent = world.spawn();
    world.attach(ent, Transform);
    world.attach(ent, Visual);
    const sl = world.slotOf(ent);
    if (sl !== undefined) {
      world.write(Transform.fields.x).set(sl, 100_000.25);
      world.write(Visual.fields.asset).set(sl, 1);
    }
    const stageEvents: string[] = [];
    const origin = { x: 100_000, y: 0, z: 0 };
    const stage = makeStage({
      scene: new Scene(),
      assets: [{ id: "runner", graph }],
      builders: { runner: () => rig.instantiate([idleClip, walkClip, runClip]) },
      paramsOf: () => ({ moving: true, speed: 1 }),
      onAnimEvent: (_e, id) => { stageEvents.push(id); },
      origin,
    });
    stage.bind(world);
    stage.project(1, () => 0.2);
    stage.project(1, () => 0.2);
    stage.project(1, () => 0.2);
    expect(stage.root(ent)?.position.x).toBeCloseTo(0.25, 4); // Floating origin eliminates 100km f32 jitter!
    expect(stageEvents).toContain("step_r");
    stage.dispose();

    // 3. VFX Attractors / Repulsors & bounded onEnd sub-emitters (never on clear!)
    const vfxScene = new Scene();
    const cam3d = new PerspectiveCamera(50, 16 / 9, 0.1, 100);
    const vfx3d = makeVfx({ scene: vfxScene, capacityPerBatch: 64 });
    vfx3d.play([
      {
        kind: "burst", count: 4, speed: 0, size: [0.2, 0.1], color: 0xffaa00, life: 0.08,
        forces: [{ kind: "point", at: { x: 2, y: 0, z: 0 }, strength: 30, radius: 10 }],
        onEnd: [{ kind: "burst", count: 3, speed: 1, size: [0.1, 0.05], color: 0x66ddff, life: 0.5 }],
      },
    ], { x: 0, y: 0, z: 0 });
    expect(vfx3d.live).toBe(4);
    vfx3d.step(0.05, cam3d);
    vfx3d.step(0.1, cam3d); // original 4 expire -> spawn 4*3 = 12 sub-emitter particles!
    expect(vfx3d.live).toBe(12);
    vfx3d.clear();
    expect(vfx3d.live).toBe(0); // clear() does NOT fire onEnd!
    vfx3d.dispose();

    // 4. Studio IBL procedural env + spherical follow(pos, up)
    const envTex = buildStudioEnvTexture({ sky: 0xaaccff, ground: 0x222222, key: 0xffffff });
    expect(envTex.type).toBe(HalfFloatType);
    expect(envTex.mapping).toBe(EquirectangularReflectionMapping);
    envTex.dispose();

    const lightScene = new Scene();
    const rigLight = makeLightRig(lightScene, { env: true });
    expect(lightScene.environment instanceof DataTexture).toBe(true);
    expect(lightScene.environmentIntensity).toBeCloseTo(0.55, 2);
    rigLight.follow({ x: 0, y: 100, z: 0 }, { x: 0, y: 1, z: 0 });
    expect(rigLight.sun.target.position.y).toBeCloseTo(100, 2);
    rigLight.follow({ x: 100, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }); // sideways planet up!
    expect(rigLight.sun.position.x).toBeGreaterThan(100);
    rigLight.dispose();
    expect(lightScene.environment).toBeNull();

    // 5. makeInstancePool: stable slots, release zero-scale, preserved updateRanges across multiple flushes
    const poolScene = new Scene();
    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshBasicMaterial();
    const pool = makeInstancePool({ parent: poolScene, geometry: geo, material: mat, capacity: 4 });
    const a = pool.acquire();
    const b = pool.acquire();
    expect(a).toBe(0);
    expect(b).toBe(1);
    pool.set(a, new Matrix4().makeTranslation(1, 2, 3), 0xff0000);
    pool.flush();
    pool.set(b, new Matrix4().makeTranslation(4, 5, 6), 0x00ff00);
    pool.flush();
    // Both flushes kept their updateRanges (never cleared before render!)
    expect(pool.mesh.instanceMatrix.updateRanges.length).toBeGreaterThanOrEqual(2);
    pool.release(b);
    expect(pool.live).toBe(1);
    expect(pool.mesh.count).toBe(1);
    pool.dispose();
    geo.dispose();
    mat.dispose();

    // 6. makeSoundBank continuous loop() handle works cleanly headlessly (safe no-op without AudioContext & validates id)
    const bank = makeSoundBank({ hum: { layers: [{ osc: { wave: "sine", freqFrom: 110 }, duration: 0.25 }] } });
    expect(() => bank.loop("missing")).toThrow(RangeError);
    const h = bank.loop("hum", { gain: 0.5, rate: 1.2 });
    h.set({ gain: 0.8, rate: 1.5 });
    h.stop(0.1);
    expect(h.active).toBe(false);
    bank.dispose();
  });

  test("v0.13.0 adversarial regressions (#1..#8 + stage.model + oxlint preset literal typing)", () => {
    // #1: Tilemap WebGL shaders start with `#version 300 es` (zero leading newline) & multiply uWorldColorAlpha!
    expect(TILEMAP_GLSL_VERT.startsWith("#version 300 es\n")).toBe(true);
    expect(TILEMAP_GLSL_FRAG.startsWith("#version 300 es\n")).toBe(true);
    expect(TILEMAP_GLSL_FRAG).toContain("uWorldColorAlpha");

    // #2 & #3: 2D sprite spawns with prev seeded (never jumps toward 0,0 on second project before capture!) & shortest-arc ±π rotation!
    const w2d = makeWorld({ plugins: [Plugin.make({ id: "reg2d", components: [Transform, Visual] })] });
    const e2d = w2d.spawn();
    w2d.attach(e2d, Transform);
    w2d.attach(e2d, Visual);
    const s2d = w2d.slotOf(e2d);
    if (s2d !== undefined) {
      w2d.write(Transform.fields.x).set(s2d, 10);
      w2d.write(Transform.fields.yaw).set(s2d, 3.1);
      w2d.write(Visual.fields.asset).set(s2d, 1);
    }
    const r2d = new Container();
    const st2d = makeStage2d({ root: r2d, plane: "xz", pixelsPerMeter: 10, assets: [{ id: "sp", texture: Texture.WHITE }] });
    st2d.bind(w2d);
    st2d.project(0.25);
    st2d.project(0.25); // second render before capture() must stay at x=100, NOT jump to 25!
    expect(st2d.sprite(e2d)?.position.x).toBeCloseTo(100, 3);
    st2d.capture();
    if (s2d !== undefined) w2d.write(Transform.fields.yaw).set(s2d, -3.1);
    st2d.project(0.5); // shortest arc between 3.1 and -3.1 passes near ±π, NOT 0!
    expect(Math.abs(st2d.sprite(e2d)?.rotation ?? 0)).toBeGreaterThan(3.0);
    st2d.dispose();

    // #4: Vfx2d capacity eviction keeps particleChildren length bounded to capacity (never grows unbounded)!
    const vfxParent = new Container();
    const v2d = makeVfx2d({ parent: vfxParent, textures: { s: Texture.WHITE }, capacityPerBatch: 4 });
    for (let i = 0; i < 20; i += 1) {
      v2d.play([{ kind: "burst", tex: "s", count: 4, speed: 10, size: [1, 1], color: 0xffffff, life: 1 }], { x: 0, y: 0 });
    }
    expect(v2d.live).toBe(4);
    const pc = vfxParent.children[0];
    expect(pc !== undefined && "particleChildren" in pc && Array.isArray(pc.particleChildren) && pc.particleChildren.length === 4).toBe(true);
    v2d.dispose();

    // #5: AnimGraph dominant-clip switch inside blend1d does NOT replay earlier events + rejects negative speed & unknown event clip!
    expect(() => defineAnimGraph({ params: {}, initial: "a", states: { a: { clip: "c", speed: -1 } }, transitions: [] })).toThrow(RangeError);
    expect(() => defineAnimGraph({ params: {}, initial: "a", states: { a: { clip: "c" } }, transitions: [], events: [{ clip: "ghost", atSec: 0.1, id: "e" }] })).toThrow(RangeError);
    const blendGraph = defineAnimGraph({
      params: { speed: 0.4 },
      initial: "loco",
      states: { loco: { blend1d: { param: "speed", points: [{ at: 0, clip: "walk" }, { at: 1, clip: "run" }] } } },
      transitions: [],
      events: [{ clip: "walk", atSec: 0.1, id: "w_step" }, { clip: "run", atSec: 0.1, id: "r_step" }],
    });
    const bi = blendGraph.instantiate(new Map([["walk", 1], ["run", 1]]));
    const evs: string[] = [];
    bi.step({ speed: 0.4 }, 0.3, (id) => { evs.push(id); }); // crosses 0.1 -> fires w_step once
    bi.step({ speed: 0.6 }, 0.05, (id) => { evs.push(id); }); // switches dominant clip at phase 0.35 -> must NOT replay r_step at 0.1!
    bi.step({ speed: 0.4 }, 0.05, (id) => { evs.push(id); }); // switches back -> must NOT replay w_step!
    expect(evs).toEqual(["w_step"]);

    // #6 & #8: LightRig follow(pos, up) is continuous near +Y pole & environmentIntensity is restored on texture/null/dispose!
    const ls = new Scene();
    ls.environmentIntensity = 1.25;
    const lr = makeLightRig(ls, { env: true });
    expect(ls.environmentIntensity).toBeCloseTo(0.55, 2);
    lr.follow({ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 });
    const poleDir = lr.sun.position.clone().normalize();
    lr.follow({ x: 0, y: 0, z: 0 }, { x: 0.002, y: 1, z: 0 });
    const nearPoleDir = lr.sun.position.clone().normalize();
    expect(poleDir.distanceTo(nearPoleDir)).toBeLessThan(0.01); // smooth! zero basis snap!
    lr.set({ env: null });
    expect(ls.environmentIntensity).toBeCloseTo(1.25, 3); // restored!
    lr.dispose();

    // #7 + stage.model(entity): Floating Origin rebases stage, CuePresenter VFX, and vfx.stepTrails + stage.model(ent) returns built model!
    const w3 = makeWorld({ plugins: [Plugin.make({ id: "fo", components: [Transform, Visual] })] });
    const e3 = w3.spawn();
    w3.attach(e3, Transform);
    w3.attach(e3, Visual);
    const s3 = w3.slotOf(e3);
    if (s3 !== undefined) {
      w3.write(Transform.fields.x).set(s3, 50_002);
      w3.write(Visual.fields.asset).set(s3, 1);
    }
    const sc3 = new Scene();
    const foOrigin = { x: 50_000, y: 0, z: 0 };
    const builtRig = defineRig({ surfaces: { a: { color: 0xffffff } }, root: { name: "r", parts: [{ shape: "box", surface: "a", size: [1, 1, 1] }] } });
    const st3 = makeStage({ scene: sc3, assets: [{ id: "m" }], builders: { m: () => builtRig.instantiate() }, origin: foOrigin });
    st3.bind(w3);
    st3.project(1);
    expect(st3.model(e3)).toBeDefined();
    expect(st3.model(e3)?.parent).toBe(st3.root(e3)?.children[0]); // directly inside pivot!
    const vfx3 = makeVfx({ scene: sc3, origin: foOrigin });
    const presenter = makeCuePresenter(
      { ping: [{ kind: "vfx", ops: [{ kind: "light", color: 0xffffff, intensity: 3, range: 5, life: 1 }] }] },
      { stage: st3, vfx: vfx3 },
    );
    w3.cues.emit({ binding: cueBinding("on_event", "ping", "ping"), source: e3, point: { x: 50_002, y: 1, z: 0 } });
    expect(presenter.present(w3.cues)).toBe(1);
    // PointLight spawned at rebased x = 2, NOT raw world x = 50002!
    const spawnedLight = sc3.children.find((c) => c.type === "PointLight" && Math.abs(c.position.x - 2) < 0.01);
    expect(spawnedLight).toBeDefined();
    vfx3.shiftOrigin(-2, 0, 0);
    expect(spawnedLight?.position.x).toBeCloseTo(0, 3);
    vfx3.dispose();
    st3.dispose();

    // InstancePool resets recycled slot color to white + @kairos/oxlint/preset preserves narrow literal types!
    const pScene = new Scene();
    const pGeo = new BoxGeometry(1, 1, 1);
    const pMat = new MeshBasicMaterial();
    const ip = makeInstancePool({ parent: pScene, geometry: pGeo, material: pMat, capacity: 2 });
    const s0 = ip.acquire();
    ip.set(s0, new Matrix4(), 0xff0000);
    ip.release(s0);
    const sReused = ip.acquire();
    expect(sReused).toBe(s0);
    // Recycled slot color was reset to white (1, 1, 1), NOT stale red (1, 0, 0)!
    expect(ip.mesh.instanceColor?.getY(sReused)).toBeCloseTo(1, 3);
    ip.dispose();
    pGeo.dispose();
    pMat.dispose();

    const oxCfg = createKairosOxlintConfig({ strict: true });
    const pluginCheck: OxlintBuiltinPlugin | undefined = oxCfg.plugins[0];
    const sevCheck: OxlintRuleSeverity = oxCfg.categories.correctness;
    expect(pluginCheck).toBe("eslint");
    expect(sevCheck).toBe("error");

    // Chrome-free CLI overlay compositing (BGRA framebuffer + 50% red RGBA overlay) & Dawn bench stats!
    const fb = new Uint8Array([0, 0, 200, 255, 0, 0, 200, 255]); // 2px BGRA -> pure red (R=200, G=0, B=0)
    const hud = new Uint8Array([0, 200, 0, 128, 0, 0, 0, 0]); // px0: 50% green, px1: transparent
    compositeRgbaOver({ bytes: fb, width: 2, height: 1, bgra: true, bytesPerRow: 8 }, { rgba: hud, width: 2, height: 1 });
    expect(fb[1]).toBeGreaterThan(90); // green blended cleanly on px0!
    expect(fb[2]).toBeLessThan(110); // red attenuated on px0!
    expect(fb[6]).toBe(200); // px1 untouched!

    const bStats = computeBenchStats([10, 12, 16, 20, 32], 42, 12_000);
    expect(bStats.p50Ms).toBe(16);
    expect(bStats.maxMs).toBe(32);
    expect(bStats.draws).toBe(42);
    expect(bStats.triangles).toBe(12_000);
    expect(bStats.summary).toContain("[kairos bench]");
  });

  test("v0.13.0 final polish regressions: AnimGraph fade/reversal events, shiftOrigin floor dy, ribbon visible+cut, StaticDrawUsage, fxClock hitstop, Camera2d pan/zoomAt/frameTargets, Grid2d, mixSoundTrackPcm & Dawn renderer error", async () => {
    // 1. AnimGraph: fading run -> idle and reversing mid-fade NEVER replays earlier run event at t=0.2!
    const fadeGraph = defineAnimGraph({
      params: { running: true },
      initial: "run",
      states: { run: { clip: "run" }, idle: { clip: "idle" } },
      transitions: [
        { from: "run", to: "idle", when: (p) => p.running === false, fade: 0.2 },
        { from: "idle", to: "run", when: (p) => p.running === true, fade: 0.2 },
      ],
      events: [{ clip: "run", atSec: 0.2, id: "step" }],
    });
    const fi = fadeGraph.instantiate(new Map([["run", 1], ["idle", 1]]));
    const fadeEvents: string[] = [];
    fi.step({ running: true }, 0.25, (id) => { fadeEvents.push(id); }); // crosses 0.2 -> fires ONCE
    fi.step({ running: true }, 0.45, (id) => { fadeEvents.push(id); }); // phase = 0.70
    for (let i = 0; i < 5; i += 1) fi.step({ running: false }, 0.016, (id) => { fadeEvents.push(id); }); // fade ticks: run still dominant at 0.71..0.78 -> 0 false events!
    fi.step({ running: true }, 0.016, (id) => { fadeEvents.push(id); }); // mid-fade reversal -> 0 false events!
    expect(fadeEvents).toEqual(["step"]);

    // 2. VFX shiftOrigin with dy != 0 shifts Particle.floor + StaticDrawUsage (no DynamicDrawUsage bandwidth waste on T480!) + ribbon hidden when empty & cut()!
    const sc = new Scene();
    const cam = new PerspectiveCamera(50, 16 / 9, 0.1, 100);
    const vfx = makeVfx({ scene: sc, capacityPerBatch: 16 });
    vfx.play([{ kind: "burst", count: 1, speed: 0, size: [0.2, 0.2], color: 0xffffff, gravity: 10, floor: 0, life: 2 }], { x: 0, y: 1000, z: 0 });
    vfx.shiftOrigin(0, -1000, 0);
    vfx.step(0.05, cam);
    const instMesh = sc.children.find((c): c is InstancedMesh => c instanceof InstancedMesh);
    expect(instMesh?.instanceMatrix.usage).toBe(StaticDrawUsage);
    // Particle bounced around y=0, NOT snapped back up to y=1000!
    const m = new Matrix4();
    instMesh?.getMatrixAt(0, m);
    expect(Math.abs(m.elements[13])).toBeLessThan(1);
    const rib = vfx.ribbon({ life: 1, color: 0xffaa00, minStep: 0.01 });
    const ribMesh = sc.children[sc.children.length - 1];
    expect(ribMesh?.visible).toBe(false); // empty ribbon never renders index count 0!
    rib.step({ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, 1, 0.016);
    rib.step({ x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, 1, 0.016);
    expect(ribMesh?.visible).toBe(true);
    rib.cut();
    rib.step({ x: 10, y: 0, z: 0 }, { x: 10, y: 1, z: 0 }, 1, 0.016);
    rib.step({ x: 11, y: 0, z: 0 }, { x: 11, y: 1, z: 0 }, 1, 0.016);
    expect(rib.pointCount).toBe(4);
    vfx.dispose();

    // 3. FxClock: shorter/weaker dilation never overwrites or shortens stronger/longer active hitstop!
    const fx = makeFxClock();
    fx.setGlobalScale(0.1, 0.2);
    fx.setGlobalScale(0.5, 0.05);
    expect(fx.globalScale).toBeCloseTo(0.1, 5);
    expect(fx.advance(0.1)).toBeCloseTo(0.01, 5); // still slowed for full 0.2s!
    expect(fx.globalScale).toBeCloseTo(0.1, 5);

    // 4. Camera2d: pan, zoomAt keeps world point under cursor fixed, and frameTargets frames multiple fighters!
    const cam2d = makeCamera2d({ zoom: [0.5, 4], initialZoom: 1 });
    cam2d.pan(100, 50);
    expect(cam2d.pose.x).toBeCloseTo(100, 3);
    const vp: readonly [number, number] = [800, 600];
    const cursor = { x: 600, y: 400 };
    const beforeWorldX = cam2d.pose.x + (cursor.x - vp[0] * 0.5) / cam2d.pose.zoom;
    cam2d.zoomAt(2, cursor, vp);
    const afterWorldX = cam2d.pose.x + (cursor.x - vp[0] * 0.5) / cam2d.pose.zoom;
    expect(afterWorldX).toBeCloseTo(beforeWorldX, 3);
    const framed = cam2d.frameTargets([{ x: 0, y: 0 }, { x: 600, y: 0 }], vp, 100);
    expect(framed.target.x).toBeCloseTo(300, 2);
    expect(framed.zoom).toBeCloseTo(1, 2);

    // 5. Grid2d occupancy (put, take, canFit, placeRect, clearRect, neighbors4, deterministic hashState)
    const g2d = makeGrid2d(8, 8);
    expect(g2d.placeRect(1, 1, 2, 2, 42)).toBe(true);
    expect(g2d.canFit(2, 2, 2, 2)).toBe(false);
    expect(g2d.put(3, 1, 99)).toBe(true);
    const nb = new Uint32Array(4);
    expect(g2d.neighbors4(2, 1, nb)).toBeGreaterThanOrEqual(2);
    g2d.clearRect(1, 1, 2, 2);
    expect(g2d.get(1, 1)).toBe(0);
    expect(g2d.take(3, 1)).toBe(99);

    // 6. mixSoundTrackPcm mixes timed cues with rate scaling + createKairosRenderer gives clear Dawn error without device!
    const track = mixSoundTrackPcm(
      { ding: { layers: [{ osc: { wave: "sine", freqFrom: 440 }, duration: 0.1 }] } },
      [{ id: "ding", atSec: 0, rate: 1 }, { id: "ding", atSec: 0.15, rate: 1.5, gain: 0.7 }],
      0.4,
      22050,
    );
    expect(track.length).toBe(Math.ceil(0.4 * 22050));
    expect(track.some((v) => Math.abs(v) > 0.1)).toBe(true);

    const fakeCanvas: unknown = { width: 64, height: 64, style: {}, getContext: () => null };
    if (isHtmlCanvas(fakeCanvas)) {
      await expect(createKairosRenderer({ canvas: fakeCanvas })).rejects.toThrow(/options\.device/u);
    }
  });
});
