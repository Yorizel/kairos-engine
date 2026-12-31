import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineApp } from "kairos/cli/app";
import { makeCameraStack, syncThreeCamera, type CameraPose } from "kairos/client/camera";
import { makeFxClock } from "kairos/client/fx-clock";
import { intersectHorizontalPlane, makeInputRouter } from "kairos/client/input";
import { makeCameraOrigin, PerspectiveCamera, Scene } from "kairos/client/renderer";
import { BufferGeometry } from "three";
import {
  BoxGeometry,
  Group,
  makeVisualPool,
  makeVolumeOverlay,
  Mesh,
  MeshStandardMaterial,
} from "kairos/client/scene";
import { controllerId, entityId, lit, simTick, socketId } from "kairos/protocol/ids";
import type { IntentEnvelope } from "kairos/protocol/intent";
import { parseKairosCli } from "../src/cli/main.ts";
import { buildWebTarget, renderAppHtml } from "../src/cli/web.ts";

describe("kairos/client/fx-clock", () => {
  test("splits partial-frame global & per-entity pauses accurately before expiring", () => {
    const fx = makeFxClock();
    const e1 = entityId(1);
    const e2 = entityId(2);

    // 1-frame pause (duration === realDt) MUST yield entityDt === 0 on that frame!
    fx.setEntityScale(e1, 0, 0.016);
    const frameDt = fx.advance(0.016);
    expect(frameDt).toBeCloseTo(0.016, 6);
    expect(fx.entityDt(e1, frameDt)).toBeCloseTo(0, 6);
    expect(fx.entityDt(e2, frameDt)).toBeCloseTo(0.016, 6);
    expect(fx.entityScale(e1)).toBe(1);

    // Global dilation splits across boundary accurately
    fx.setGlobalScale(0.25, 0.04);
    expect(fx.advance(0.1)).toBeCloseTo(0.04 * 0.25 + 0.06, 6);
    expect(fx.globalScale).toBe(1);
    expect(() => { fx.setGlobalScale(-1, 0.1); }).toThrow(RangeError);
  });
});

describe("kairos/client/camera & renderer origin", () => {
  test("separates CameraPose from InputBasis with latch and stays stable under dt=0.1 hitch", () => {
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

    // Stability proof: 100ms frame hitch must NOT explode spring!
    stack.addImpulse(5, 0, 0, 180, 22);
    stack.addOscillation(0.5, 20, 10);
    let last = stack.step(rotatedPose, 0.1);
    for (let i = 0; i < 20; i += 1) last = stack.step(rotatedPose, 0.1);
    expect(Math.abs(last.position.x - rotatedPose.position.x)).toBeLessThan(0.05);

    const origin = makeCameraOrigin(100, 0, 100);
    const threeCam = new PerspectiveCamera(45, 16 / 9);
    syncThreeCamera(p1, origin, threeCam);
    expect(threeCam.position.x).toBeCloseTo(0, 6);
    expect(threeCam.position.z).toBeCloseTo(10, 6);
    expect(threeCam.fov).toBe(50);
  });
});

describe("kairos/client/input", () => {
  test("maps arbitrary bindings, guards IME keydown only, releases held keys on clearKeys, and projects ray-plane", () => {
    const router = makeInputRouter({
      controller: controllerId(1),
      discrete: [{ code: "KeyJ", actionId: "act_primary" }],
      axes: [{ axisId: "move", posX: "KeyD", negX: "KeyA", posY: "KeyW", negY: "KeyS" }],
    });

    router.setKey("KeyJ", true, simTick(0), true);
    const collected: IntentEnvelope[] = [];
    expect(router.drain((env) => { collected.push(env); })).toBe(0);

    router.setKey("KeyJ", true, simTick(1), false);
    router.setKey("KeyW", true, simTick(1), false);
    router.sampleAxes(simTick(1), { forwardX: 0, forwardZ: -1, rightX: 1, rightZ: 0 });
    expect(router.drain((env) => { collected.push(env); })).toBe(2);
    expect(collected[0]?.intent).toEqual({ kind: "discrete", actionId: "act_primary", pressed: true });
    expect(collected[1]?.intent).toEqual({ kind: "analog", axisId: "move", x: 0, y: -1, magnitude: 1 });

    // clearKeys(tick) emits pressed: false for held discrete bindings (no stuck keys on blur!)
    const released: IntentEnvelope[] = [];
    router.clearKeys(simTick(2));
    expect(router.drain((env) => { released.push(env); })).toBe(1);
    expect(released[0]?.intent).toEqual({ kind: "discrete", actionId: "act_primary", pressed: false });

    const hit = intersectHorizontalPlane({ x: 0, y: 10, z: 0 }, { x: 0.5, y: -1, z: 0 }, 0);
    expect(hit).toEqual({ x: 5, y: 0, z: 0 });
  });
});

describe("kairos/client/scene (VisualPool + VolumeOverlay +Z alignment)", () => {
  test("manages sockets, VisibilityMask, base-preserving emissive pulse, and +Z aligned Cone overlay", () => {
    const scene = new Scene();
    const origin = makeCameraOrigin(10, 0, 10);
    const pool = makeVisualPool(scene);
    const fx = makeFxClock();
    const e = entityId(1);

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

    pool.setTransform(e, 15, 0, 12, Math.PI / 4, origin);
    expect(root.position.x).toBeCloseTo(5, 6);
    expect(root.position.z).toBeCloseTo(2, 6);

    pool.triggerScaleSpring(e, 1.3, 0.8, 1.3, 12);
    pool.triggerEmissivePulse(e, 2.0, 12);
    expect(mat.emissiveIntensity).toBeCloseTo(2.5, 6);
    pool.stepPresentation(fx, 1.0);
    expect(mat.emissiveIntensity).toBeCloseTo(0.5, 6); // preserves base intensity!

    // Verify Cone overlay vertices point strictly toward +Z (NOT -Z!)
    const overlay = makeVolumeOverlay(scene);
    overlay.show("cone_z", { shape: "cone", radius: 4, halfAngleRad: Math.PI / 6, halfHeight: 1 }, 10, 0, 10, 0, { color: 0xff3344, opacity: 0.4 }, origin);
    const coneMesh = scene.children.find((obj): obj is Mesh => obj instanceof Mesh);
    expect(coneMesh).toBeDefined();
    if (coneMesh !== undefined && coneMesh.geometry instanceof BufferGeometry) {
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
    }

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

    // Security validations: reject protocol/traversal entries and outDir traversal
    expect(() => defineApp({ title: "Bad", entry: "//evil.com/x.js" })).toThrow();
    expect(() => defineApp({ title: "Bad", entry: "../escape.ts" })).toThrow();
    expect(() => defineApp({ title: "Bad", entry: "src/main.ts", outDir: ".." })).toThrow();

    expect(parseKairosCli(["dev", "--port", "5200"]).port).toBe(5200);
    expect(parseKairosCli(["build", "--target", "web"]).target).toBe("web");
    expect(() => parseKairosCli(["unknown"])).toThrow(RangeError);

    const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, "kairos-web-build-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/main.ts"), "export const boot = 1; console.log(boot);\n", "utf8");
      const outDir = await buildWebTarget(dir, defineApp({ title: "Test App", entry: "src/main.ts" }));
      expect(existsSync(join(outDir, "index.html"))).toBe(true);
      expect(existsSync(join(dir, "index.html"))).toBe(false); // NEVER writes index.html to game folder!
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
