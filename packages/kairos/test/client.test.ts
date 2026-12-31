import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defineApp } from "kairos/cli/app";
import { makeCameraStack, syncThreeCamera, type CameraPose } from "kairos/client/camera";
import { makeFxClock } from "kairos/client/fx-clock";
import { intersectHorizontalPlane, makeInputRouter } from "kairos/client/input";
import { makeCuePresenter, makeVisualPool, makeVolumeOverlay } from "kairos/client/scene";
import { cueBinding } from "kairos/protocol/cue";
import { controllerId, entityId, lit, simTick, socketId } from "kairos/protocol/ids";
import type { IntentEnvelope } from "kairos/protocol/intent";
import { Transform } from "kairos/sim/columns";
import { makeWorld } from "kairos/sim/world";
import { BoxGeometry, BufferGeometry, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, PerspectiveCamera, Scene } from "three/webgpu";
import { KAIROS_CLI_HELP, parseKairosCli } from "../src/cli/main.ts";
import { buildWebTarget, renderAppHtml } from "../src/cli/web.ts";

describe("kairos/client/fx-clock", () => {
  test("splits partial-frame global & per-entity pauses accurately before expiring", () => {
    const fx = makeFxClock();
    const e1 = entityId(1);
    const e2 = entityId(2);

    fx.setEntityScale(e1, 0, 0.016);
    const frameDt = fx.advance(0.016);
    expect(frameDt).toBeCloseTo(0.016, 6);
    expect(fx.entityDt(e1, frameDt)).toBeCloseTo(0, 6);
    expect(fx.entityDt(e2, frameDt)).toBeCloseTo(0.016, 6);
    expect(fx.entityScale(e1)).toBe(1);

    fx.setGlobalScale(0.25, 0.04);
    expect(fx.advance(0.1)).toBeCloseTo(0.04 * 0.25 + 0.06, 6);
    expect(fx.globalScale).toBe(1);
    expect(() => { fx.setGlobalScale(-1, 0.1); }).toThrow(RangeError);
  });
});

describe("kairos/client/camera", () => {
  test("separates CameraPose from InputBasis with latch and stays stable under dt=0.1 hitch with generic spring/wave", () => {
    const basePose: CameraPose = {
      position: { x: 100, y: 12, z: 110 },
      target: { x: 100, y: 0, z: 100 },
      up: { x: 0, y: 1, z: 0 },
      fovDeg: 50,
    };
    const stack = makeCameraStack(basePose);
    stack.addLayer({
      id: "offset",
      priority: 1,
      evaluate: (pose) => ({ ...pose, position: { x: pose.position.x, y: pose.position.y + 2, z: pose.position.z } }),
    });

    const p1 = stack.step(basePose, 1 / 60);
    expect(p1.position.y).toBe(14);
    expect(stack.inputBasis.forwardZ).toBeCloseTo(-1, 6);

    stack.latchInputBasis();
    const rotatedPose: CameraPose = {
      ...basePose,
      position: { x: 110, y: 12, z: 100 },
      target: { x: 100, y: 0, z: 100 },
    };
    stack.step(rotatedPose, 1 / 60);
    expect(stack.inputBasis.forwardZ).toBeCloseTo(-1, 6);

    stack.releaseInputBasis();
    expect(stack.inputBasis.forwardX).toBeCloseTo(-1, 6);

    stack.addSpringOffset({ x: 5, stiffness: 180, damping: 22 });
    stack.addWave({ amplitude: 0.5, frequencyHz: 20, decay: 10 });
    let last = stack.step(rotatedPose, 0.1);
    for (let i = 0; i < 20; i += 1) last = stack.step(rotatedPose, 0.1);
    expect(Math.abs(last.position.x - rotatedPose.position.x)).toBeLessThan(0.05);

    // High damping (6000) stays clamped & finite over 4 seconds!
    stack.addSpringOffset({ x: 5, stiffness: 180, damping: 6000 });
    for (let i = 0; i < 40; i += 1) last = stack.step(rotatedPose, 0.1);
    expect(Number.isFinite(last.position.x) && Math.abs(last.position.x - rotatedPose.position.x) < 0.05).toBe(true);

    const threeCam = new PerspectiveCamera(45, 16 / 9);
    syncThreeCamera(p1, threeCam);
    expect(threeCam.position.x).toBeCloseTo(100, 6);
    expect(threeCam.position.z).toBeCloseTo(110, 6);
    expect(threeCam.fov).toBe(50);
  });
});

describe("kairos/client/input", () => {
  test("stamps optional 3D worldPoint and bufferTicks, guards IME keydown only, releases held keys on clearKeys", () => {
    const router = makeInputRouter({
      controller: controllerId(1),
      discrete: [{ code: "KeyJ", actionId: "act_primary", bufferTicks: 5 }],
      axes: [{ axisId: "move", posX: "KeyD", negX: "KeyA", posY: "KeyW", negY: "KeyS" }],
    });

    router.setWorldPoint({ x: 7, y: 0, z: -3 });
    router.setKey("KeyJ", true, simTick(0), true);
    const collected: IntentEnvelope[] = [];
    expect(router.drain((env) => { collected.push(env); })).toBe(0);

    router.setKey("KeyJ", true, simTick(1), false);
    router.setKey("KeyW", true, simTick(1), false);
    router.sampleAxes(simTick(1), { forwardX: 0, forwardZ: -1, rightX: 1, rightZ: 0 });
    expect(router.drain((env) => { collected.push(env); })).toBe(2);
    expect(collected[0]?.bufferTicks).toBe(5);
    expect(collected[0]?.intent).toEqual({ kind: "discrete", actionId: "act_primary", pressed: true, point: { x: 7, y: 0, z: -3 } });
    expect(collected[1]?.intent).toEqual({ kind: "analog", axisId: "move", x: 0, y: -1, magnitude: 1, point: { x: 7, y: 0, z: -3 } });

    const released: IntentEnvelope[] = [];
    router.clearKeys(simTick(2));
    expect(router.drain((env) => { released.push(env); })).toBe(1);
    expect(released[0]?.intent).toEqual({ kind: "discrete", actionId: "act_primary", pressed: false, point: { x: 7, y: 0, z: -3 } });

    const intersect = intersectHorizontalPlane({ x: 0, y: 10, z: 0 }, { x: 0.5, y: -1, z: 0 }, 0);
    expect(intersect).toEqual({ x: 5, y: 0, z: 0 });
  });
});

describe("kairos/client/scene (generic param springs + declarative CuePresenter + VolumeOverlay +Z)", () => {
  test("drives generic VisualParam springs via CuePresenter reading ReadonlySnapshot + CueQueue and renders +Z Cone", () => {
    const scene = new Scene();
    const pool = makeVisualPool(scene);
    const fx = makeFxClock();
    const world = makeWorld();
    const e = world.spawn();
    const slot = world.slotOf(e);
    if (slot !== undefined) {
      world.write(Transform.fields.x).set(slot, 15);
      world.write(Transform.fields.z).set(slot, 12);
    }

    const root = new Group();
    const mat = new MeshStandardMaterial({ color: 0x8899aa, emissive: 0xffffff, emissiveIntensity: 0.5 });
    const body = new Mesh(new BoxGeometry(1, 2, 1), mat);
    const crest = new Mesh(new BoxGeometry(0.4, 0.4, 0.4), mat);
    const handSocket = new Group();
    root.add(body, crest, handSocket);

    pool.attach(e, root);
    pool.registerSocket(e, socketId("hand_r"), handSocket);
    const prop = new Mesh(new BoxGeometry(0.1, 1, 0.1), mat);
    pool.attachToSocket(e, socketId("hand_r"), prop);
    expect(handSocket.children.includes(prop)).toBe(true);

    pool.registerSubMesh(e, body, 0);
    pool.registerSubMesh(e, crest, 1);
    pool.setVisibilityMask(e, 0b01);
    expect(body.visible).toBe(true);
    expect(crest.visible).toBe(false);

    // Declarative cueId -> generic visual actions reading ReadonlySnapshot + CueQueue!
    const presenter = makeCuePresenter(
      {
        "vfx.flash": [
          { kind: "paramSpring", on: "source", param: "emissive", peak: 2.0, decay: 12 },
          { kind: "paramSpring", on: "source", param: "scaleX", peak: 1.3, decay: 12 },
          { kind: "timeScale", on: "source", scale: 0, durationSec: 0.05 },
        ],
      },
      { visuals: pool, fxClock: fx },
    );
    world.cues.emit({ binding: cueBinding("on_event", "k", "vfx.flash"), source: e });
    expect(presenter.present(world.cues, world.snapshot())).toBe(3);
    expect(root.position.x).toBeCloseTo(15, 6);
    expect(root.position.z).toBeCloseTo(12, 6);
    expect(mat.emissiveIntensity).toBeCloseTo(2.5, 6);
    expect(root.scale.x).toBeCloseTo(1.3, 6);
    expect(fx.entityScale(e)).toBe(0);

    const frameDt = fx.advance(1.0);
    pool.stepPresentation(fx, frameDt);
    expect(mat.emissiveIntensity).toBeCloseTo(0.5, 6);
    expect(root.scale.x).toBeCloseTo(1, 6);

    const overlay = makeVolumeOverlay(scene);
    overlay.show({
      id: "cone_z",
      shape: { shape: "cone", radius: 4, halfAngleRad: Math.PI / 6, halfHeight: 1 },
      pose: { x: 10, y: 0, z: 10, yaw: 0 },
      style: { color: 0xff3344, opacity: 0.4 },
    });
    const coneMesh = scene.children.find((obj): obj is Mesh => obj instanceof Mesh);
    expect(coneMesh).toBeDefined();
    if (coneMesh !== undefined && coneMesh.geometry instanceof BufferGeometry) {
      // VolumeOverlay MUST use MeshBasicMaterial with fog: false!
      expect(coneMesh.material instanceof MeshBasicMaterial).toBe(true);
      if (coneMesh.material instanceof MeshBasicMaterial) expect(coneMesh.material.fog).toBe(false);
      const posAttr = coneMesh.geometry.getAttribute("position");
      let maxZ = -999;
      let minZ = 999;
      for (let i = 0; i < posAttr.count; i += 1) {
        const z = posAttr.getZ(i);
        if (z > maxZ) maxZ = z;
        if (z < minZ) minZ = z;
      }
      expect(maxZ).toBeGreaterThan(3.5);
      expect(minZ).toBeGreaterThanOrEqual(-1e-5);

      // v0.4.1 DX: VolumeOverlay.setPose updates pose & scale in place without recreating mesh/geometry/material!
      const geomRef = coneMesh.geometry;
      const matRef = coneMesh.material;
      overlay.setPose("cone_z", { x: 25, y: 1, z: -4, yaw: Math.PI / 2 }, 1.5);
      expect(coneMesh.geometry).toBe(geomRef);
      expect(coneMesh.material).toBe(matRef);
      expect(coneMesh.position.x).toBeCloseTo(25, 6);
      expect(coneMesh.position.y).toBeCloseTo(1.04, 6); // preserves elevationY=0.04!
      expect(coneMesh.position.z).toBeCloseTo(-4, 6);
      expect(coneMesh.rotation.y).toBeCloseTo(Math.PI / 2, 6);
      expect(coneMesh.scale.x).toBeCloseTo(1.5, 6);
      overlay.setPose("cone_z", { x: 25, y: 1, z: -4, yaw: 0 }, { x: 2, y: 1, z: 3 });
      expect(coneMesh.scale.z).toBeCloseTo(3, 6);
      expect(() => { overlay.setPose("cone_z", { x: 99, y: 0, z: 0, yaw: 0 }, 0); }).toThrow(RangeError);
      expect(coneMesh.position.x).toBeCloseTo(25, 6); // failed setPose did NOT partially mutate mesh!
    }

    // v0.4.1 DX: VisualPool.refreshMaterials picks up async-loaded child meshes (even mid-flash) and restores removed ones!
    const asyncRoot = new Group();
    const oldMat = new MeshStandardMaterial({ color: 0x334455, emissive: 0xffffff, emissiveIntensity: 0.4 });
    const oldMesh = new Mesh(new BoxGeometry(1, 1, 1), oldMat);
    asyncRoot.add(oldMesh);
    const asyncEnt = entityId(12);
    pool.attach(asyncEnt, asyncRoot);
    pool.setParamSpring(asyncEnt, "emissive", 1.8, 12);
    expect(oldMat.emissiveIntensity).toBeCloseTo(2.2, 6);
    asyncRoot.remove(oldMesh);
    const glbMat = new MeshStandardMaterial({ color: 0xaabbcc, emissive: 0xffffff, emissiveIntensity: 0.25 });
    const glbMesh = new Mesh(new BoxGeometry(1, 1, 1), glbMat);
    asyncRoot.add(glbMesh);
    pool.refreshMaterials(asyncEnt);
    expect(oldMat.emissiveIntensity).toBeCloseTo(0.4, 6); // removed material restored immediately!
    expect(glbMat.emissiveIntensity).toBeCloseTo(2.05, 6); // active emissive spring immediately applied!
    const dtAsync = fx.advance(1.0);
    pool.stepPresentation(fx, dtAsync);
    expect(glbMat.emissiveIntensity).toBeCloseTo(0.25, 6); // restores authored 0.25!
    pool.detach(asyncEnt);

    // MUST-FIX #14: shared material ref-counted restore, mid-flash detach restore, and authored rest scale!
    const sharedMat = new MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.5 });
    const gA = new Group();
    gA.scale.set(2, 2, 2);
    gA.add(new Mesh(new BoxGeometry(1, 1, 1), sharedMat));
    const gB = new Group();
    gB.add(new Mesh(new BoxGeometry(1, 1, 1), sharedMat));
    const ea = entityId(10);
    const eb = entityId(11);
    pool.attach(ea, gA);
    pool.attach(eb, gB);
    pool.setParamSpring(ea, "scaleX", 3.0, 20);
    pool.setParamSpring(ea, "emissive", 2.0, 20);
    pool.setParamSpring(eb, "emissive", 2.0, 20);
    expect(sharedMat.emissiveIntensity).toBeCloseTo(2.5, 6);
    pool.detach(eb); // detaching B while A still flashes keeps A's flash, then stepping restores to 0.5!
    const dt2 = fx.advance(1.0);
    pool.stepPresentation(fx, dt2);
    expect(sharedMat.emissiveIntensity).toBeCloseTo(0.5, 6);
    expect(gA.scale.x).toBeCloseTo(2, 6); // authored scale=2 preserved!

    pool.setParamSpring(ea, "emissive", 2.0, 20);
    pool.detach(ea); // detaching mid-flash restores immediately!
    expect(sharedMat.emissiveIntensity).toBeCloseTo(0.5, 6);

    overlay.clear();
    expect(overlay.activeCount).toBe(0);
    pool.dispose();
  });
});

describe("kairos/cli (Schema-validated defineApp + zero-temp-file Vite 8 web build)", () => {
  test("validates config safely via Schema and builds web target without touching source dir", async () => {
    const app = defineApp({ title: "Sandbox", entry: "./src/main.ts", targets: lit(["web"]) });
    expect(app.entry).toBe("src/main.ts");
    expect(renderAppHtml(app)).toContain('<script type="module" src="/src/main.ts"></script>');

    expect(() => defineApp({ title: "Bad", entry: "//evil.com/x.js" })).toThrow();
    expect(() => defineApp({ title: "Bad", entry: "../escape.ts" })).toThrow();
    expect(() => defineApp({ title: "Bad", entry: "src/main.ts", outDir: ".." })).toThrow();

    expect(parseKairosCli(["dev", "--port", "5200"]).port).toBe(5200);
    expect(parseKairosCli(["build", "--target", "web"]).target).toBe("web");
    expect(parseKairosCli(["--help"]).command).toBe("help");
    expect(parseKairosCli(["-h"]).command).toBe("help");
    expect(parseKairosCli(["dev", "--help"]).command).toBe("help");
    expect(() => parseKairosCli(["unknown"])).toThrow(RangeError);

    // v0.4.1 CLI: entrypoint is executable (+x) and handles --help cleanly with exit 0!
    const mainPath = resolve(import.meta.dir, "../src/cli/main.ts");
    expect((statSync(mainPath).mode & 0o111) !== 0).toBe(true);
    const helpProc = Bun.spawnSync([mainPath, "--help"], { stdout: "pipe", stderr: "pipe" });
    expect(helpProc.exitCode).toBe(0);
    expect(new TextDecoder().decode(helpProc.stdout).trim()).toBe(KAIROS_CLI_HELP);

    const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, "kairos-web-build-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/main.ts"), "export const boot = 1; console.log(boot);\n", "utf8");
      const outDir = await buildWebTarget(dir, defineApp({ title: "Test App", entry: "src/main.ts" }));
      expect(existsSync(join(outDir, "index.html"))).toBe(true);
      expect(existsSync(join(dir, "index.html"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
