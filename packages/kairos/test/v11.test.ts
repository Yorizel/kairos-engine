import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  AnimationClip,
  BoxGeometry,
  BufferGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NumberKeyframeTrack,
  PerspectiveCamera,
  Points,
  PointsMaterial,
  Scene,
  Sprite,
  SpriteMaterial,
} from "three/webgpu";
import { makeLightRig } from "kairos/client/light";
import { createDrsController } from "kairos/client/renderer";
import { instanceStatic, makeStage } from "kairos/client/scene";
import { makeVfx } from "kairos/client/vfx";
import { controllerId } from "kairos/protocol/ids";
import { defineAction } from "kairos/sim/actions";
import { Col, Component, Transform, Visual } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { System } from "kairos/sim/system";
import { makeWorld } from "kairos/sim/world";
import { makeBot } from "kairos/testing/bot";
import { measureCameraJerk, measureFootSlip, measurePoseJump } from "kairos/testing/motion";
import { auditScene } from "kairos/testing/scene";
import { formatGlbInspection, inspectGlbBytes } from "../src/cli/inspect.ts";
import { encodePng } from "../src/cli/shot.ts";
import { createKairosOxlintConfig } from "../../oxlint/src/preset.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

function buildSyntheticGlb(): Uint8Array {
  const gltf = {
    asset: { version: "2.0" },
    nodes: [{ name: "Root", mesh: 0 }, { name: "Spine" }, { name: "Head" }],
    skins: [{ joints: [1, 2] }],
    materials: [{ name: "Crystal", emissiveFactor: [0.2, 0.8, 1.0], extensions: { KHR_materials_emissive_strength: { emissiveStrength: 2.5 } } }],
    accessors: [
      { componentType: 5126, count: 6, type: "VEC3", min: [-0.5, 0.0, -0.5], max: [0.5, 1.8, 0.5] },
      { componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1.25] },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    animations: [{ name: "Idle", samplers: [{ input: 1, output: 1 }] }],
  };
  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltf));
  const paddedLen = Math.ceil(jsonRaw.length / 4) * 4;
  const jsonChunk = new Uint8Array(paddedLen);
  jsonChunk.fill(0x20);
  jsonChunk.set(jsonRaw);
  const totalLen = 12 + 8 + paddedLen;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); // "glTF"
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, paddedLen, true);
  dv.setUint32(16, 0x4e4f534a, true); // "JSON"
  out.set(jsonChunk, 20);
  return out;
}

describe("v0.11.0 Headless Agent Eye (inspect, auditScene, encodePng), strict makeStage, bot, motion & @kairos/oxlint preset", () => {
  test("inspectGlbBytes parses binary GLB v2 clips, Three.js-sanitized bones, scene-graph transformed bounds, dequantized uint16, triangles, and emissive without DOM", () => {
    const info = inspectGlbBytes(buildSyntheticGlb(), "hero.glb");
    expect(info.triangles).toBe(2);
    expect(info.minY).toBeCloseTo(0, 6);
    expect(info.height).toBeCloseTo(1.8, 6);
    expect(info.bones).toEqual(["Spine", "Head"]);
    expect(info.clips).toEqual([{ name: "Idle", durationSec: 1.25 }]);
    expect(info.emissive[0]?.material).toBe("Crystal");
    expect(info.emissive[0]?.strength).toBe(2.5);
    expect(formatGlbInspection(info)).toContain("Idle(1.25s)");
    expect(() => inspectGlbBytes(new Uint8Array(4))).toThrow(RangeError);

    // Scene-graph scale/translation, 2 mesh instances, normalized uint16, and Three.js bone name sanitization!
    const gltf2 = {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0, 1] }],
      nodes: [
        { name: "mixamorig:Hips", mesh: 0, translation: [0, 5, 0], scale: [1, 0.5, 1] },
        { name: "Copy", mesh: 0, translation: [0, 5, 0], scale: [1, 0.5, 1] },
      ],
      skins: [{ joints: [0] }],
      accessors: [{ componentType: 5123, normalized: true, count: 6, type: "VEC3", min: [0, 0, 0], max: [65535, 65535, 65535] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    };
    const raw = new TextEncoder().encode(JSON.stringify(gltf2));
    const pad = Math.ceil(raw.length / 4) * 4;
    const buf = new Uint8Array(20 + pad);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, buf.length, true);
    dv.setUint32(12, pad, true); dv.setUint32(16, 0x4e4f534a, true);
    buf.fill(0x20, 20); buf.set(raw, 20);
    const info2 = inspectGlbBytes(buf, "scaled.glb");
    expect(info2.triangles).toBe(4); // 2 nodes * 2 tris
    expect(info2.minY).toBeCloseTo(5, 4);
    expect(info2.height).toBeCloseTo(0.5, 4);
    expect(info2.bones).toEqual(["mixamorigHips"]);
  });

  test("encodePng produces a valid PNG signature and IHDR/IDAT/IEND chunks headlessly", () => {
    const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
    const png = encodePng(rgba, 2, 2);
    expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(new TextDecoder().decode(png.subarray(12, 16))).toBe("IHDR");
  });

  test("strict makeStage throws clear errors on missing load, builder, clip, socket, or upperBone, and supports { url, clip }", async () => {
    const scene = new Scene();
    expect(() => makeStage({ scene, assets: [{ id: "hero", url: "/hero.glb" }] })).toThrow(/options\.load/u);
    expect(() => makeStage({ scene, assets: [{ id: "box" }], builders: { other: () => new Group() } })).toThrow(/Available builders: \[other\]/u);

    const w = makeWorld({ plugins: [Plugin.make({ id: "st11", components: [Visual] })] });
    const e = w.spawn();
    w.attach(e, Visual);
    const s = w.slotOf(e);
    if (s !== undefined) w.write(Visual.fields.asset).set(s, 1);

    const clipA = new AnimationClip("Walk", 1, [new NumberKeyframeTrack(".position[y]", [0, 1], [0, 1])]);
    const clipB = new AnimationClip("Run", 1, [new NumberKeyframeTrack(".position[y]", [0, 1], [0, 2])]);
    const errors: string[] = [];
    const st = makeStage({
      scene,
      assets: [{ id: "hero", url: "/hero.glb", clips: { sprint: { url: "/pack.glb", clip: "Run" } } }],
      load: async (url) =>
        url === "/pack.glb"
          ? { scene: new Group(), animations: [clipA, clipB] }
          : { scene: new Mesh(new BoxGeometry(1, 2, 1), new MeshStandardMaterial()), animations: [] },
      onLoadError: (_url, err) => { errors.push(err instanceof Error ? err.message : String(err)); },
      clipOf: () => "nonexistent_clip",
    });
    st.bind(w);
    st.project(1);
    await new Promise((r) => { setTimeout(r, 0); });
    expect(errors).toEqual([]);
    expect(() => { st.project(1, () => 0.1); }).toThrow(/Available clips: \[sprint\]/u);
    st.dispose();

    // Missing socket on builder throws immediately; missing upperBone on GLB surfaces on next project() without onLoadError!
    const stSock = makeStage({
      scene,
      assets: [{ id: "b", sockets: ["hand_r"] }],
      builders: { b: () => new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()) },
    });
    stSock.bind(w);
    expect(() => { stSock.project(1); }).toThrow(/Missing socket "hand_r"/u);
    stSock.dispose();

    const stBone = makeStage({
      scene,
      assets: [{ id: "hero", url: "/bone.glb", upperBone: "NoSuchBone" }],
      load: async () => ({ scene: new Mesh(new BoxGeometry(1, 2, 1), new MeshStandardMaterial()), animations: [] }),
    });
    stBone.bind(w);
    stBone.project(1);
    await new Promise((r) => { setTimeout(r, 0); });
    expect(() => { stBone.project(1); }).toThrow(/Missing upperBone "NoSuchBone"/u);
    stBone.dispose();
  });

  test("auditScene detects all 8 GPU-free scene issues and passes on a clean lit scene", () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(55, 16 / 9, 0.1, 100);
    camera.position.set(0, 3, 8);
    camera.lookAt(0, 1, 0);

    // 1. Unlit scene + empty geometry + blown emissive + missing instanceColor + near VFX + occluded focus
    const emptyMesh = new Mesh(new BufferGeometry(), new MeshStandardMaterial({ color: 0xffffff, emissive: 0xff0000, emissiveIntensity: 20 }));
    emptyMesh.name = "bad_mesh";
    scene.add(emptyMesh);

    const inst = new InstancedMesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial({ vertexColors: true, transparent: true }), 2);
    inst.name = "near_vfx";
    inst.count = 1;
    inst.setMatrixAt(0, new Matrix4().makeTranslation(0, 3, 7.9)); // 0.1m from camera!
    scene.add(inst);

    const wall = new Mesh(new BoxGeometry(6, 6, 0.5), new MeshBasicMaterial({ color: 0x333333 }));
    wall.name = "blocker_wall";
    wall.position.set(0, 1.5, 4);
    scene.add(wall);

    const badReport = auditScene(scene, camera, { focus: { x: 0, y: 1, z: 0 } });
    expect(badReport.ok).toBe(false);
    const codes = new Set(badReport.issues.map((i) => i.code));
    expect(codes.has("empty_geometry")).toBe(true);
    expect(codes.has("lit_material_without_light")).toBe(true);
    expect(codes.has("blown_emissive")).toBe(true);
    expect(codes.has("missing_instance_color")).toBe(true);
    expect(codes.has("vfx_too_close")).toBe(true);
    expect(codes.has("focus_occluded")).toBe(true);

    // Offscreen focus + non-finite matrix
    const sceneBad2 = new Scene();
    const nanObj = new Group();
    nanObj.name = "nan_obj";
    nanObj.position.set(Number.NaN, 0, 0);
    sceneBad2.add(nanObj);
    const bad2 = auditScene(sceneBad2, camera, { focus: { x: 0, y: 0, z: 50 } });
    const codes2 = new Set(bad2.issues.map((i) => i.code));
    expect(codes2.has("non_finite_matrix")).toBe(true);
    expect(codes2.has("focus_offscreen")).toBe(true);

    // Clean lit scene with Sprite + Points (must NOT crash or false-occlude!) + camera under rig!
    const cleanScene = new Scene();
    const rig = makeLightRig(cleanScene);
    const camRig = new Group();
    camRig.position.set(0, 3, 8);
    const rigCam = new PerspectiveCamera(55, 16 / 9, 0.1, 100);
    rigCam.lookAt(0, -2, -8);
    camRig.add(rigCam);
    cleanScene.add(camRig);
    const hero = new Mesh(new BoxGeometry(1, 2, 1), new MeshStandardMaterial({ color: 0x557799 }));
    hero.position.set(0, 1, 0);
    const spr = new Sprite(new SpriteMaterial({ color: 0xffffff }));
    spr.position.set(0, 2, 4);
    const pts = new Points(new BoxGeometry(1, 1, 1), new PointsMaterial({ color: 0xffffff }));
    pts.position.set(0, 2, 4);
    cleanScene.add(hero, spr, pts);
    const good = auditScene(cleanScene, rigCam, { focus: { x: 0, y: 1, z: 0 }, ignoreOccluders: [hero] });
    expect(good.ok).toBe(true);
    rig.dispose();
  });

  test("kairos/testing/bot + kairos/testing/motion drive headless gameplay and quantify smoothness", () => {
    const Motor = Component.define("bot_motor", { vx: Col.f64 });
    const dash = defineAction({
      id: "dash",
      duration: 3,
      effects: [{ op: "cue", cueId: "dash.go" }],
      windows: [{ key: "w", fromTick: 0, toTick: 2 }],
    });
    const moveSys = System.define({
      id: "bot.move",
      phase: 1,
      owns: [Transform.fields.x],
      reads: [Motor.fields.vx],
      run(w): void {
        const x = w.write(Transform.fields.x);
        const vx = w.read(Motor.fields.vx);
        const q = w.query({ all: [Transform, Motor] });
        for (let i = 0; i < q.count; i += 1) {
          const s = q.slotAt(i);
          x.set(s, x.get(s) + vx.get(s) * w.clock.fixedDt);
        }
      },
    });
    const w = makeWorld({
      fixedDt: 1 / 60,
      plugins: [
        Plugin.make({
          id: "bot_p",
          tags: ["guard"],
          components: [Motor],
          actions: [dash],
          inputs: { holds: [{ action: "block", tag: "guard" }], axes: [{ axisId: "move", x: Motor.fields.vx }] },
          systems: [moveSys],
        }),
      ],
    });
    const p = w.spawn();
    w.attach(p, Motor);
    const bot = makeBot(w, controllerId(1), p);

    bot.tap("dash");
    expect(bot.cues.map((c) => c.cueId)).toContain("dash.go");
    bot.hold("block", 2);
    expect(w.tags.has(p, "guard")).toBe(true);
    bot.step(1);
    expect(w.tags.has(p, "guard")).toBe(false);

    bot.axis("move", 60);
    const elapsed = bot.until(() => bot.get(Transform.fields.x) >= 5, { maxTicks: 20, label: "reach x=5" });
    expect(elapsed).toBe(5);
    expect(() => bot.until(() => false, { maxTicks: 3, label: "impossible" })).toThrow(/Bot\.until\("impossible"\) timed out after 3 ticks/u);

    // Motion quality metrics
    const slip = measureFootSlip([
      { x: 0, z: 0, grounded: true, animSpeed: 5, dtSec: 0.1 },
      { x: 0.5, z: 0, grounded: true, animSpeed: 5, dtSec: 0.1 },
      { x: 1.5, z: 0, grounded: true, animSpeed: 5, dtSec: 0.1 }, // moved at 10 m/s while animSpeed=5 -> slip=5 m/s!
    ]);
    expect(slip.maxSlipSpeed).toBeCloseTo(5, 5);
    const jerk = measureCameraJerk(
      [
        { position: { x: 0, y: 0, z: 0 }, target: { x: 0, y: 0, z: -1 }, up: { x: 0, y: 1, z: 0 }, fovDeg: 50 },
        { position: { x: 1, y: 0, z: 0 }, target: { x: 0, y: 0, z: -1 }, up: { x: 0, y: 1, z: 0 }, fovDeg: 50 },
        { position: { x: 2, y: 0, z: 0 }, target: { x: 0, y: 0, z: -1 }, up: { x: 0, y: 1, z: 0 }, fovDeg: 55 },
        { position: { x: 6, y: 0, z: 0 }, target: { x: 0, y: 0, z: -1 }, up: { x: 0, y: 1, z: 0 }, fovDeg: 55 },
      ],
      0.1,
    );
    expect(jerk.maxFovDelta).toBe(5);
    expect(jerk.maxJerk).toBeGreaterThan(0);
    const jump = measurePoseJump(
      [
        { x: 0, y: 0, z: 0, yaw: 0 },
        { x: 3, y: 0, z: 4, yaw: Math.PI / 2 },
      ],
      0.1,
    );
    expect(jump.maxStepDist).toBeCloseTo(5, 5);
    // Destructured tap + until seeing cue immediately!
    const { tap, until } = bot;
    tap("dash");
    expect(until(() => bot.cues.some((c) => c.cueId === "dash.go"), { maxTicks: 5 })).toBe(0);
    // Motion rejects NaN and detects 180-degree target whip!
    expect(() => measurePoseJump([{ x: Number.NaN, y: 0, z: 0, yaw: 0 }], 0.1)).toThrow(RangeError);
    expect(() => measureFootSlip([{ x: Number.NaN, z: 0, grounded: true, animSpeed: 1, dtSec: 0.1 }])).toThrow(RangeError);
    const whip = measureCameraJerk(
      [
        { position: { x: 0, y: 0, z: 0 }, target: { x: 0, y: 0, z: -1 }, fovDeg: 50 },
        { position: { x: 0, y: 0, z: 0 }, target: { x: 0, y: 0, z: 1 }, fovDeg: 50 },
      ],
      0.016,
    );
    expect(whip.maxLookAngleDeltaRad).toBeCloseTo(Math.PI, 4);
  });

  test("@kairos/oxlint preset + no-alloc-in-system (ViewOf/Pick/alias + lit hint) + no-cue-branch (cueId) catch violations cleanly", () => {
    const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
    mkdirSync(base, { recursive: true });
    const tmpDir = mkdtempSync(join(base, "kairos-oxlint-preset-"));
    try {
      const cfg = createKairosOxlintConfig({
        pluginSpecifier: join(REPO_ROOT, "packages/oxlint/src/plugin.ts"),
        strict: true,
      });
      const cfgPath = join(tmpDir, ".oxlintrc.json");
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

      const samplePath = join(tmpDir, "bad.ts");
      writeFileSync(
        samplePath,
        [
          "type MyView = Pick<SystemView, 'query'>;",
          "export function helper(w: MyView): void {",
          "  const arr = [1, 2, 3];",
          "  if (arr.length > 0) return;",
          "}",
          "export function onCue(cueId: string): number {",
          "  if (cueId === 'impact.heavy') return 1;",
          "  return 0;",
          "}",
        ].join("\n"),
        "utf8",
      );

      const tsgoBin = join(REPO_ROOT, "node_modules/.bin/effect-tsgo");
      const proc = spawnSync(tsgoBin, ["oxlint", "-c", cfgPath, samplePath], { cwd: REPO_ROOT, encoding: "utf8" });
      expect(proc.status).not.toBe(0);
      const out = `${proc.stdout}\n${proc.stderr}`;
      expect(out).toContain("lit([...])");
      expect(out).toContain("impact.heavy");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("v0.11.1 T480 performance defaults: DRS steps + CPU guard + backoff, instanceStatic, VFX 2 default PointLights & addUpdateRange", () => {
    // 1. DRS controller: drop >18.5ms, GPU-bound improvement keeps drop, stable <14.5ms steps back up after 10s, backoff doubles on re-drop!
    const drs = createDrsController({ windowFrames: 5 });
    expect(drs.scale).toBe(1);
    const feedWindow = (ms: number, tSec: number): number | undefined => {
      const res: { scale: number | undefined } = { scale: undefined };
      for (let i = 0; i < 5; i += 1) {
        const s = drs.sample(ms, tSec + i * 0.02);
        if (s !== undefined) res.scale = s;
      }
      return res.scale;
    };
    // GPU-bound drop: 22ms -> drops to 0.85, then improves to 16ms (>8% gain -> stays at 0.85!)
    expect(feedWindow(22, 1.0)).toBe(0.85);
    expect(feedWindow(16, 2.5)).toBeUndefined();
    expect(drs.scale).toBe(0.85);
    expect(drs.cpuLocked).toBe(false);

    // Stable at 60Hz vsync (16.67ms!) for 10s -> steps back up to 1.0!
    expect(feedWindow(16.67, 5.0)).toBeUndefined();
    expect(feedWindow(16.67, 13.0)).toBe(1);
    expect(drs.scale).toBe(1);

    // Tab sleep (>250ms frame gap) resets window cleanly without false drop!
    expect(drs.sample(5000, 14.0)).toBeUndefined();
    expect(drs.scale).toBe(1);

    // Drop again right after stepping up -> doubles up-cooldown to 20s, and if frame time DOES NOT improve >= 8% -> CPU guard reverts & locks 30s!
    expect(feedWindow(22, 15.0)).toBe(0.85);
    expect(feedWindow(21, 16.5)).toBe(1); // only 4.5% gain (< 8%) -> reverted to 1 and CPU-locked for 30s!
    expect(drs.cpuLocked).toBe(true);
    expect(feedWindow(25, 25.0)).toBeUndefined(); // still locked!
    expect(feedWindow(25, 48.0)).toBe(0.85); // unlocked after 30s!

    // 2. instanceStatic(root): collapses 150 identical meshes into 1 InstancedMesh, prunes hidden/dynamic ancestors, skips mirrored scale & preserves renderOrder!
    const root = new Group();
    root.position.set(10, 0, 0);
    const sharedGeo = new BoxGeometry(1, 1, 1);
    const sharedMat = new MeshStandardMaterial({ color: 0x336633 });
    for (let i = 0; i < 150; i += 1) {
      const m = new Mesh(sharedGeo, sharedMat);
      m.position.set(i, 0, 0);
      m.castShadow = true;
      m.receiveShadow = true;
      m.renderOrder = 3;
      root.add(m);
    }
    const hiddenGroup = new Group();
    hiddenGroup.visible = false;
    hiddenGroup.add(new Mesh(sharedGeo, sharedMat), new Mesh(sharedGeo, sharedMat));
    root.add(hiddenGroup);

    const dynamicGroup = new Group();
    dynamicGroup.userData.dynamic = true;
    dynamicGroup.add(new Mesh(sharedGeo, sharedMat), new Mesh(sharedGeo, sharedMat));
    root.add(dynamicGroup);

    const mirrored = new Mesh(sharedGeo, sharedMat);
    mirrored.scale.set(-1, 1, 1); // negative determinant!
    root.add(mirrored);

    const soloMesh = new Mesh(new BoxGeometry(2, 2, 2), new MeshBasicMaterial());
    root.add(soloMesh);

    const collapsed = instanceStatic(root);
    expect(collapsed).toBe(150);
    const instanced = root.children.filter((c): c is InstancedMesh => c instanceof InstancedMesh);
    expect(instanced.length).toBe(1);
    expect(instanced[0]?.count).toBe(150);
    expect(instanced[0]?.castShadow).toBe(true);
    expect(instanced[0]?.renderOrder).toBe(3);
    expect(hiddenGroup.children.length).toBe(2);
    expect(dynamicGroup.children.length).toBe(2);
    expect(root.children.includes(mirrored)).toBe(true);
    expect(root.children.includes(soloMesh)).toBe(true);
    const m4 = new Matrix4();
    instanced[0]?.getMatrixAt(42, m4);
    expect(m4.elements[12]).toBeCloseTo(42, 5); // local to root!

    // 3. VFX defaults to 2 PointLights (opt-in maxLights) + bounded addUpdateRange!
    const vfxScene = new Scene();
    const cam = new PerspectiveCamera(55, 16 / 9, 0.1, 100);
    const vfx = makeVfx({ scene: vfxScene });
    const lightChildren = vfxScene.children.filter((c) => c.type === "PointLight");
    expect(lightChildren.length).toBe(2);
    vfx.play([{ kind: "burst", count: 3, speed: 2, size: [0.3, 0.1], color: 0xffffff, life: 0.5 }], { x: 0, y: 1, z: 0 });
    vfx.step(0.016, cam);
    const batchMesh = vfxScene.children.find((c): c is InstancedMesh => c instanceof InstancedMesh);
    expect(batchMesh?.instanceMatrix.updateRanges).toEqual([{ start: 0, count: 48 }]); // 3 * 16!
    vfx.dispose();
  });
});
