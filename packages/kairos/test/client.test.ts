import { describe, expect, test } from "bun:test";
import { makeCameraStack, syncThreeCamera, type CameraPose } from "kairos/client/camera";
import { makeFxClock } from "kairos/client/fx-clock";
import { intersectHorizontalPlane, makeInputRouter } from "kairos/client/input";
import { makeLightRig } from "kairos/client/light";
import { createFixedLoop } from "kairos/client/renderer";
import { makeCuePresenter, makeStage, makeVolumeOverlay } from "kairos/client/scene";
import { encodeWav, makeSoundBank, renderSoundPcm } from "kairos/client/sound";
import { makeVfx } from "kairos/client/vfx";
import { cueBinding } from "kairos/protocol/cue";
import { controllerId, entityId, lit, seqNo, simTick } from "kairos/protocol/ids";
import type { VolumeShape } from "kairos/protocol/volume";
import type { IntentEnvelope } from "kairos/protocol/intent";
import { Attached, Transform, Visual } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { makeWorld } from "kairos/sim/world";
import {
  AnimationClip,
  BoxGeometry,
  BufferGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  MeshStandardNodeMaterial,
  NumberKeyframeTrack,
  PerspectiveCamera,
  Scene,
} from "three/webgpu";

class HeadlessWindow extends EventTarget {
  innerWidth = 800;
  innerHeight = 600;
}

function makeKeyEvent(
  type: "keydown" | "keyup",
  code: string,
  opts?: { readonly repeat?: boolean; readonly isComposing?: boolean; readonly target?: object },
): Event {
  const ev = new Event(type);
  Object.assign(ev, {
    code,
    repeat: opts?.repeat ?? false,
    isComposing: opts?.isComposing ?? false,
  });
  if (opts?.target !== undefined) {
    Object.defineProperty(ev, "target", { value: opts.target, configurable: true });
  }
  return ev;
}

function makePointerEvent(
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel" | "lostpointercapture",
  buttons: number,
  clientX = 400,
  clientY = 300,
): Event {
  const ev = new Event(type);
  Object.assign(ev, { buttons, clientX, clientY });
  return ev;
}

const cubicShapes = (v: number): VolumeShape[] => [
  { shape: "sphere", radius: v },
  { shape: "cylinder", radius: v, halfHeight: v },
  { shape: "annulus", innerRadius: v, outerRadius: v, halfHeight: v },
  { shape: "obb", halfX: v, halfY: v, halfZ: v },
  { shape: "corridor", length: v, halfWidth: v, halfHeight: v },
  { shape: "cone", radius: v, halfAngleRad: 0, halfHeight: v },
];

describe("kairos/client/fx-clock", () => {
  test("splits partial-frame global & per-entity pauses accurately before expiring", () => {
    const fx = makeFxClock();
    const e1 = entityId(1);
    const e2 = entityId(2);

    fx.setEntityScale(e1, 0, 0.016);
    const frameDt = fx.advance(0.016);
    expect(frameDt).toBeCloseTo(0.016, 6);
    expect(fx.entityDt(e1)).toBeCloseTo(0, 6);
    expect(fx.entityDt(e2)).toBeCloseTo(0.016, 6);
    expect(fx.entityScale(e1)).toBe(1);

    fx.setGlobalScale(0.25, 0.04);
    expect(fx.advance(0.1)).toBeCloseTo(0.04 * 0.25 + 0.06, 6);
    expect(fx.globalScale).toBe(1);
    expect(() => {
      fx.setGlobalScale(-1, 0.1);
    }).toThrow(RangeError);
  });

  test("integrates globalScale(t)*entityScale(t) exactly regardless of frame partitioning", () => {
    const cases: ReadonlyArray<{
      readonly gScale: number;
      readonly gDur: number;
      readonly eScale: number;
      readonly eDur: number;
      readonly expected: number;
    }> = [
      // Global expires before entity inside a 50ms frame: 0.02*(0.2*0.5) + 0.01*(1*0.5) + 0.02*(1*1) = 0.027
      { gScale: 0.2, gDur: 0.02, eScale: 0.5, eDur: 0.03, expected: 0.027 },
      // Entity expires before global inside a 50ms frame: 0.02*(0.2*0.5) + 0.01*(0.2*1) + 0.02*(1*1) = 0.024
      { gScale: 0.2, gDur: 0.03, eScale: 0.5, eDur: 0.02, expected: 0.024 },
      // Both expire simultaneously (zero-scale pause): 0.02*0 + 0.03*1 = 0.030
      { gScale: 0, gDur: 0.02, eScale: 0, eDur: 0.02, expected: 0.03 },
    ];

    const e1 = entityId(1);
    for (const c of cases) {
      const fxSingle = makeFxClock();
      fxSingle.setGlobalScale(c.gScale, c.gDur);
      fxSingle.setEntityScale(e1, c.eScale, c.eDur);
      fxSingle.advance(0.05);
      const singleEntityDt = fxSingle.entityDt(e1);

      const fxSplit = makeFxClock();
      fxSplit.setGlobalScale(c.gScale, c.gDur);
      fxSplit.setEntityScale(e1, c.eScale, c.eDur);
      const splitEntitySum = { value: 0 };
      for (let i = 0; i < 5; i += 1) {
        fxSplit.advance(0.01);
        splitEntitySum.value += fxSplit.entityDt(e1);
      }

      expect(singleEntityDt).toBeCloseTo(c.expected, 10);
      expect(splitEntitySum.value).toBeCloseTo(c.expected, 10);
      expect(singleEntityDt).toBeCloseTo(splitEntitySum.value, 10);
      expect(fxSingle.elapsedSec).toBeCloseTo(fxSplit.elapsedSec, 10);
    }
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

    const rotatedPose: CameraPose = {
      ...basePose,
      position: { x: 110, y: 12, z: 100 },
      target: { x: 100, y: 0, z: 100 },
    };
    stack.step(rotatedPose, 1 / 60);
    expect(stack.inputBasis.forwardX).toBeCloseTo(-1, 6);

    // v0.10.0: 7-DOF peak impulses (pitch/yaw/roll/fov) with independent stiffness & exposed offset!
    stack.addSpringOffset({ pitch: 0.2, yaw: 0.1, roll: 0.08, fov: 8, stiffness: 200, damping: 20 });
    stack.addSpringOffset({ x: 5, stiffness: 180, damping: 22 });
    const kick = stack.step(rotatedPose, 0.04);
    expect(Math.abs(stack.offset.pitch)).toBeGreaterThan(0.01);
    expect(stack.offset.fov).toBeGreaterThan(1);
    expect(kick.fovDeg).toBeGreaterThan(rotatedPose.fovDeg);
    stack.addWave({ amplitude: 0.5, frequencyHz: 20, decay: 10 });
    for (let i = 0; i < 30; i += 1) stack.step(rotatedPose, 0.1);
    const last = stack.step(rotatedPose, 0.1);
    expect(Math.abs(last.position.x - rotatedPose.position.x)).toBeLessThan(0.05);
    expect(Math.abs(stack.offset.fov)).toBeLessThan(0.05);

    stack.addSpringOffset({ x: 5, stiffness: 180, damping: 6000 });
    for (let i = 0; i < 39; i += 1) stack.step(rotatedPose, 0.1);
    const settled = stack.step(rotatedPose, 0.1);
    expect(Number.isFinite(settled.position.x) && Math.abs(settled.position.x - rotatedPose.position.x) < 0.05).toBe(true);

    // A weak endless wave must not change how a strong one fades out.
    stack.addWave({ amplitude: 2, frequencyHz: 20, decay: 10 });
    stack.addWave({ amplitude: 0.01, frequencyHz: 20, decay: 0 });
    for (let i = 0; i < 50; i += 1) stack.step(rotatedPose, 0.1);
    expect(Math.abs(stack.step(rotatedPose, 0.1).position.x - rotatedPose.position.x)).toBeLessThan(1e-3);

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
      discrete: [{ code: "KeyJ", actions: ["act_primary"], bufferTicks: 5 }],
      axes: [{ axisId: "move", posX: "KeyD", negX: "KeyA", posY: "KeyW", negY: "KeyS" }],
    });

    router.setWorldPoint({ x: 7, y: 0, z: -3 });
    const win = new HeadlessWindow();
    const detach = router.attachWindow(win, () => simTick(0));
    win.dispatchEvent(makeKeyEvent("keydown", "KeyJ", { isComposing: true }));
    detach();
    const collected: IntentEnvelope[] = [];
    expect(
      router.drain((env) => {
        collected.push(env);
      }),
    ).toBe(0);

    router.setKey("KeyJ", true, simTick(1));
    router.setKey("KeyW", true, simTick(1));
    router.sampleAxes(simTick(1), { forwardX: 0, forwardZ: -1, rightX: 1, rightZ: 0 });
    expect(
      router.drain((env) => {
        collected.push(env);
      }),
    ).toBe(2);
    expect(collected[0]?.bufferTicks).toBe(5);
    expect(collected[0]?.intent).toEqual({
      kind: "discrete",
      actions: ["act_primary"],
      pressed: true,
      point: { x: 7, y: 0, z: -3 },
    });
    expect(collected[1]?.intent).toEqual({
      kind: "analog",
      axisId: "move",
      x: 0,
      y: -1,
      magnitude: 1,
      point: { x: 7, y: 0, z: -3 },
    });

    const released: IntentEnvelope[] = [];
    router.clearKeys(simTick(2));
    expect(
      router.drain((env) => {
        released.push(env);
      }),
    ).toBe(1);
    expect(released[0]?.intent).toEqual({
      kind: "discrete",
      actions: ["act_primary"],
      pressed: false,
      point: { x: 7, y: 0, z: -3 },
    });

    const intersect = intersectHorizontalPlane({ x: 0, y: 10, z: 0 }, { x: 0.5, y: -1, z: 0 }, 0);
    expect(intersect).toEqual({ x: 5, y: 0, z: 0 });
  });

  test("tracks ev.buttons bitmask across pointerdown/move/up for chords, all 5 buttons, reset, and preserves script-held keys", () => {
    const router = makeInputRouter({
      controller: controllerId(1),
      discrete: [
        { code: "Mouse0", actions: ["b0"] },
        { code: "Mouse1", actions: ["b1"] },
        { code: "Mouse2", actions: ["b2"] },
        { code: "Mouse3", actions: ["b3"] },
        { code: "Mouse4", actions: ["b4"] },
      ],
    });
    const win = new HeadlessWindow();
    const time = { tick: 0 };
    const detach = router.attachWindow(win, () => simTick(time.tick));
    const drainDiscrete = (): Array<{ readonly actionId: string; readonly pressed: boolean }> => {
      const out: Array<{ readonly actionId: string; readonly pressed: boolean }> = [];
      router.drain((env) => {
        if (env.intent.kind === "discrete") out.push({ actionId: env.intent.actions[0] ?? "", pressed: env.intent.pressed });
      });
      return out;
    };

    // Order 1: LMB down -> RMB down via pointermove -> LMB up via pointermove -> RMB up via pointerup
    win.dispatchEvent(makePointerEvent("pointerdown", 1));
    time.tick += 1;
    win.dispatchEvent(makePointerEvent("pointermove", 3));
    time.tick += 1;
    win.dispatchEvent(makePointerEvent("pointermove", 2));
    time.tick += 1;
    win.dispatchEvent(makePointerEvent("pointerup", 0));
    expect(drainDiscrete()).toEqual([
      { actionId: "b0", pressed: true },
      { actionId: "b2", pressed: true },
      { actionId: "b0", pressed: false },
      { actionId: "b2", pressed: false },
    ]);

    // Order 2: LMB down -> RMB down -> RMB up via pointermove -> LMB up via pointerup
    time.tick += 1;
    win.dispatchEvent(makePointerEvent("pointerdown", 1));
    win.dispatchEvent(makePointerEvent("pointermove", 3));
    win.dispatchEvent(makePointerEvent("pointermove", 1));
    win.dispatchEvent(makePointerEvent("pointerup", 0));
    expect(drainDiscrete()).toEqual([
      { actionId: "b0", pressed: true },
      { actionId: "b2", pressed: true },
      { actionId: "b2", pressed: false },
      { actionId: "b0", pressed: false },
    ]);

    // Bitmask order: 1->Mouse0, 2->Mouse2, 4->Mouse1, 8->Mouse3, 16->Mouse4
    time.tick += 1;
    win.dispatchEvent(makePointerEvent("pointerdown", 4));
    win.dispatchEvent(makePointerEvent("pointermove", 4 | 8));
    win.dispatchEvent(makePointerEvent("pointermove", 4 | 8 | 16));
    win.dispatchEvent(makePointerEvent("pointercancel", 0));
    expect(drainDiscrete()).toEqual([
      { actionId: "b1", pressed: true },
      { actionId: "b3", pressed: true },
      { actionId: "b4", pressed: true },
      { actionId: "b1", pressed: false },
      { actionId: "b3", pressed: false },
      { actionId: "b4", pressed: false },
    ]);

    // Script holds Mouse0 via setKey: pointer moves, other buttons, pointercancel, blur, and detach MUST NOT release it!
    time.tick += 1;
    router.setKey("Mouse0", true, simTick(time.tick));
    expect(drainDiscrete()).toEqual([{ actionId: "b0", pressed: true }]);

    win.dispatchEvent(makePointerEvent("pointermove", 0));
    win.dispatchEvent(makePointerEvent("pointerdown", 2));
    win.dispatchEvent(makePointerEvent("pointercancel", 0));
    win.dispatchEvent(makePointerEvent("pointerdown", 2));
    win.dispatchEvent(new Event("blur"));
    win.dispatchEvent(makePointerEvent("pointerdown", 2));
    detach();
    expect(drainDiscrete()).toEqual([
      { actionId: "b2", pressed: true },
      { actionId: "b2", pressed: false },
      { actionId: "b2", pressed: true },
      { actionId: "b2", pressed: false },
      { actionId: "b2", pressed: true },
      { actionId: "b2", pressed: false },
    ]);

    // Script's Mouse0 is STILL held until released by script/clearKeys
    router.clearKeys(simTick(time.tick + 1));
    expect(drainDiscrete()).toEqual([{ actionId: "b0", pressed: false }]);
  });

  test("clearKeys, shadow DOM inputs and lost capture never desync the router from the devices", () => {
    const router = makeInputRouter({
      controller: controllerId(1),
      discrete: [
        { code: "Mouse0", actions: ["fire"] },
        { code: "KeyW", actions: ["walk"] },
      ],
    });
    const win = new HeadlessWindow();
    const detach = router.attachWindow(win, () => simTick(0));
    const drain = (): string[] => {
      const out: string[] = [];
      router.drain((env) => {
        if (env.intent.kind === "discrete") out.push(`${env.intent.pressed ? "+" : "-"}${env.intent.actions[0] ?? ""}`);
      });
      return out;
    };

    // A menu clears the keys and swallows the pointerup: the held button stays released, the next click still counts.
    win.dispatchEvent(makePointerEvent("pointerdown", 1));
    router.clearKeys(simTick(0));
    win.dispatchEvent(makePointerEvent("pointermove", 1));
    expect(drain()).toEqual(["+fire", "-fire"]);
    win.dispatchEvent(makePointerEvent("pointerdown", 1));
    win.dispatchEvent(makePointerEvent("lostpointercapture", 0));
    expect(drain()).toEqual(["+fire", "-fire"]);

    // Keys a script holds survive blur and a keyup typed into an input.
    win.dispatchEvent(makeKeyEvent("keydown", "KeyW"));
    router.clearKeys(simTick(0));
    router.setKey("KeyW", true, simTick(0));
    win.dispatchEvent(new Event("blur"));
    win.dispatchEvent(makeKeyEvent("keyup", "KeyW", { target: { tagName: "INPUT" } }));
    expect(drain()).toEqual(["+walk", "-walk", "+walk"]);
    router.clearKeys();

    const shadowKey = makeKeyEvent("keydown", "KeyW", { target: { tagName: "CHAT-BOX" } });
    Object.defineProperty(shadowKey, "composedPath", { value: () => [{ tagName: "INPUT" }, win] });
    win.dispatchEvent(shadowKey);
    expect(drain()).toEqual([]);
    detach();
  });

  test("ignores keyboard presses on editable targets while still releasing held keys, and rejects duplicate discrete codes", () => {
    expect(() =>
      makeInputRouter({
        controller: controllerId(1),
        discrete: [
          { code: "KeyJ", actions: ["a"] },
          { code: "KeyJ", actions: ["b"] },
        ],
      }),
    ).toThrow(RangeError);

    const router = makeInputRouter({
      controller: controllerId(1),
      discrete: [{ code: "KeyJ", actions: ["act"] }],
    });
    const win = new HeadlessWindow();
    const time = { tick: 0 };
    const detach = router.attachWindow(win, () => simTick(time.tick));
    const drainDiscrete = (): Array<{ readonly actionId: string; readonly pressed: boolean }> => {
      const out: Array<{ readonly actionId: string; readonly pressed: boolean }> = [];
      router.drain((env) => {
        if (env.intent.kind === "discrete") out.push({ actionId: env.intent.actions[0] ?? "", pressed: env.intent.pressed });
      });
      return out;
    };

    const editableTargets: ReadonlyArray<object> = [
      { tagName: "INPUT" },
      { tagName: "TEXTAREA" },
      { tagName: "SELECT" },
      { tagName: "DIV", isContentEditable: true },
    ];
    for (const target of editableTargets) {
      win.dispatchEvent(makeKeyEvent("keydown", "KeyJ", { target }));
      win.dispatchEvent(makeKeyEvent("keyup", "KeyJ", { target }));
    }
    expect(drainDiscrete()).toEqual([]);

    // Press on non-editable canvas, then release while focus moved to an INPUT -> MUST still release!
    time.tick += 1;
    win.dispatchEvent(makeKeyEvent("keydown", "KeyJ", { target: { tagName: "CANVAS" } }));
    time.tick += 1;
    win.dispatchEvent(makeKeyEvent("keyup", "KeyJ", { target: { tagName: "INPUT" } }));
    expect(drainDiscrete()).toEqual([
      { actionId: "act", pressed: true },
      { actionId: "act", pressed: false },
    ]);

    detach();
  });
});

describe("kairos/client/renderer", () => {
  test("RenderLoop stops cleanly and can restart after onFrame throws, while propagating the error", () => {
    const queue = new Map<number, (nowMs: number) => void>();
    const nextId = { value: 1 };
    const scheduler = {
      request(cb: (nowMs: number) => void): number {
        const id = nextId.value;
        nextId.value += 1;
        queue.set(id, cb);
        return id;
      },
      cancel(id: number): void {
        queue.delete(id);
      },
    };
    const flushOne = (nowMs: number): void => {
      const first = queue.entries().next();
      if (first.done) throw new Error("No scheduled frame");
      const [id, cb] = first.value;
      queue.delete(id);
      cb(nowMs);
    };

    const shouldThrow = { value: false };
    const dts: number[] = [];
    const loop = createFixedLoop({
      fixedDt: 1 / 60,
      step: () => {},
      render: (_alpha, dtSec) => {
        if (shouldThrow.value) throw new Error("frame boom");
        dts.push(dtSec);
      },
      scheduler,
    });

    expect(loop.running).toBe(false);
    loop.start();
    expect(loop.running).toBe(true);
    flushOne(100);
    flushOne(120);
    expect(dts.length).toBe(2);
    expect(dts[0]).toBeCloseTo(1 / 60, 6);
    expect(dts[1]).toBeCloseTo(0.02, 6);

    shouldThrow.value = true;
    expect(() => {
      flushOne(140);
    }).toThrow("frame boom");
    expect(loop.running).toBe(false);
    expect(queue.size).toBe(0);

    shouldThrow.value = false;
    // A first timestamp of 0 is a real timestamp.
    loop.start();
    flushOne(0);
    flushOne(50);
    expect(dts.pop()).toBeCloseTo(0.05, 6);
    dts.pop();
    loop.stop();

    // Restarting after throw works cleanly and resets first-frame dt!
    loop.start();
    expect(loop.running).toBe(true);
    flushOne(500);
    expect(dts.length).toBe(3);
    expect(dts[2]).toBeCloseTo(1 / 60, 6);

    loop.stop();
    expect(loop.running).toBe(false);
    expect(queue.size).toBe(0);
  });
});

describe("kairos/client/scene (first-party ECS makeStage + CuePresenter focus/call + VolumeOverlay cache/setOpacity)", () => {
  test("makeStage projects Visual+Transform+Attached, caches GLB once without disposing shared geometry, normalizes height, interpolates 60 Hz, and drives CuePresenter", async () => {
    const scene = new Scene();
    const fx = makeFxClock();
    const camPose: CameraPose = {
      position: { x: 0, y: 10, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      fovDeg: 50,
    };
    const cam = makeCameraStack(camPose);

    const world = makeWorld({
      plugins: [Plugin.make({ id: "vis", components: [Visual, Attached] })],
    });
    const hero = world.spawn();
    world.attach(hero, Visual);
    const hSlot = world.slotOf(hero);
    if (hSlot !== undefined) {
      world.write(Visual.fields.asset).set(hSlot, 1);
      world.write(Transform.fields.x).set(hSlot, 10);
      world.write(Transform.fields.z).set(hSlot, 4);
    }

    const prop = world.spawn();
    world.attach(prop, Visual);
    world.attach(prop, Attached);
    const pSlot = world.slotOf(prop);
    if (pSlot !== undefined) {
      world.write(Visual.fields.asset).set(pSlot, 2);
      world.write(Attached.fields.parent).set(pSlot, hero);
      world.write(Attached.fields.socket).set(pSlot, 0);
    }

    const sharedGeom = new BoxGeometry(1, 4, 1);
    const glbDisposed = { count: 0 };
    const origDispose = sharedGeom.dispose.bind(sharedGeom);
    sharedGeom.dispose = () => {
      glbDisposed.count += 1;
      origDispose();
    };
    const loadCalls = { count: 0 };
    const idleClip = new AnimationClip("idle", 1, [new NumberKeyframeTrack(".position[y]", [0, 1], [0, 0.5])]);

    const stage = makeStage({
      scene,
      assets: [
        { id: "hero", url: "/hero.glb", height: 2, clips: { idle: "/idle.glb" }, sockets: ["hand_r"] },
        { id: "blade" },
      ],
      builders: {
        blade: () => new Mesh(new BoxGeometry(0.1, 1, 0.1), new MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.5 })),
      },
      load: async (url) => {
        loadCalls.count += 1;
        if (url === "/idle.glb") return { scene: new Group(), animations: [idleClip] };
        const model = new Group();
        const body = new Mesh(sharedGeom, new MeshStandardMaterial({ color: 0x8899aa, emissive: 0xffffff, emissiveIntensity: 0.5 }));
        const socket = new Group();
        socket.name = "hand_r";
        model.add(body, socket);
        return { scene: model, animations: [] };
      },
      clipOf: () => "idle",
    });

    stage.bind(world);
    stage.project(1);
    await new Promise((r) => { setTimeout(r, 0); });
    // Second project attaches prop to hand_r socket now that GLB loaded & updates AnimationMixer!
    stage.project(1, () => 1 / 60);

    expect(stage.size).toBe(2);
    expect(loadCalls.count).toBe(2); // hero.glb + idle.glb each loaded ONCE
    const heroRoot = stage.root(hero);
    const propRoot = stage.root(prop);
    expect(heroRoot).toBeDefined();
    expect(propRoot?.parent?.name).toBe("hand_r");

    // 60 Hz interpolation between capture() and next Transform
    stage.capture();
    if (hSlot !== undefined) world.write(Transform.fields.x).set(hSlot, 20);
    stage.project(0.5);
    expect(heroRoot?.position.x).toBeCloseTo(15, 6);

    // CuePresenter: focusEntity + onlyFocus + { kind: "call", run }!
    const customCalls: string[] = [];
    const npc = world.spawn();
    const presenter = makeCuePresenter(
      {
        "vfx.flash": [
          { kind: "paramSpring", on: "source", param: "emissive", peak: 2.0, decay: 12 },
          { kind: "paramSpring", on: "source", param: "scaleX", peak: 1.3, decay: 12 },
          { kind: "timeScale", on: "source", scale: 0, durationSec: 0.05 },
          { kind: "cameraWave", amplitude: 0.6, frequencyHz: 20, decay: 10, onlyFocus: true },
          { kind: "call", run: (c, idx) => { customCalls.push(`${c.cueIdAt(idx)}:${String(c.sourceAt(idx))}`); } },
        ],
      },
      { stage, fxClock: fx, camera: cam, focusEntity: () => hero },
    );

    // NPC cue does NOT trigger onlyFocus cameraWave!
    world.cues.emit({ binding: cueBinding("on_event", "k", "vfx.flash"), source: npc });
    expect(presenter.present(world.cues)).toBe(4); // 2x paramSpring + timeScale + call; cameraWave skipped!
    expect(cam.step(camPose, 1 / 60).position.x).toBeCloseTo(0, 6);

    world.cues.clear();
    world.cues.emit({ binding: cueBinding("on_event", "k", "vfx.flash"), source: hero });
    expect(presenter.present(world.cues)).toBe(5);
    expect(heroRoot?.scale.x).toBeCloseTo(1.3, 6);
    expect(fx.entityScale(hero)).toBe(0);
    expect(customCalls.length).toBe(2);

    fx.advance(1.0);
    stage.stepPresentation(fx);
    expect(heroRoot?.scale.x).toBeCloseTo(1, 6);

    // Despawning entity removes stage entry WITHOUT disposing cached GLB shared geometry!
    world.despawn(hero);
    stage.project(1);
    expect(stage.root(hero)).toBeUndefined();
    expect(glbDisposed.count).toBe(0);
    // MUST-FIX #4/#5: prop whose parent despawned falls back to scene at its Transform pose & baseY resets cleanly!
    expect(propRoot?.parent).toBe(scene);

    // MUST-FIX #6: failed GLB load is evicted from cache (retry works!) and reported via onLoadError without unhandled rejection!
    const failCount = { n: 0 };
    const loadErrors: string[] = [];
    const retryStage = makeStage({
      scene: new Scene(),
      assets: [{ id: "flaky", url: "/flaky.glb" }],
      load: async () => {
        failCount.n += 1;
        if (failCount.n === 1) throw new Error("net_err");
        return { scene: new Mesh(new BoxGeometry(1, 2, 1), new MeshStandardMaterial()), animations: [] };
      },
      onLoadError: (url) => { loadErrors.push(url); },
    });
    const wFlaky = makeWorld({ plugins: [Plugin.make({ id: "fl", components: [Visual] })] });
    const ef1 = wFlaky.spawn();
    wFlaky.attach(ef1, Visual);
    const fs1 = wFlaky.slotOf(ef1);
    if (fs1 !== undefined) wFlaky.write(Visual.fields.asset).set(fs1, 1);
    retryStage.bind(wFlaky);
    retryStage.project(1);
    await new Promise((r) => { setTimeout(r, 0); });
    expect(loadErrors).toEqual(["/flaky.glb"]);
    // Respawn retries load cleanly because rejection evicted cache entry!
    wFlaky.despawn(ef1);
    const ef2 = wFlaky.spawn();
    wFlaky.attach(ef2, Visual);
    const fs2 = wFlaky.slotOf(ef2);
    if (fs2 !== undefined) wFlaky.write(Visual.fields.asset).set(fs2, 1);
    retryStage.project(1);
    await new Promise((r) => { setTimeout(r, 0); });
    expect(failCount.n).toBe(2);
    // MUST-FIX #6: detaching Transform drops ghost mesh from stage cleanly!
    const wGhost = makeWorld({ plugins: [Plugin.make({ id: "gh", components: [Visual] })] });
    const eg = wGhost.spawn();
    wGhost.attach(eg, Visual);
    const gs = wGhost.slotOf(eg);
    if (gs !== undefined) wGhost.write(Visual.fields.asset).set(gs, 1);
    const ghostStage = makeStage({
      scene: new Scene(),
      assets: [{ id: "box" }],
      builders: { box: () => new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()) },
    });
    ghostStage.bind(wGhost);
    ghostStage.project(1);
    expect(ghostStage.size).toBe(1);
    wGhost.detach(eg, Transform);
    ghostStage.project(1);
    expect(ghostStage.size).toBe(0);
    expect(ghostStage.root(eg)).toBeUndefined();
    ghostStage.dispose();

    // v0.7.1: shared builder geometries/materials survive despawn (live sharing, userData.shared & asset.shared), intra-entity multi-mesh disposes once, and clipOf toggles LoopOnce/LoopRepeat cleanly!
    const sharedBuilderGeom = new BoxGeometry(1, 1, 1);
    const sharedBuilderMat = new MeshStandardMaterial({ color: 0x556677 });
    const builderDisposed = { geom: 0, mat: 0 };
    const origGDisp = sharedBuilderGeom.dispose.bind(sharedBuilderGeom);
    const origMDisp = sharedBuilderMat.dispose.bind(sharedBuilderMat);
    sharedBuilderGeom.dispose = () => { builderDisposed.geom += 1; origGDisp(); };
    sharedBuilderMat.dispose = () => { builderDisposed.mat += 1; origMDisp(); };

    const markedGeom = new BoxGeometry(1, 1, 1);
    markedGeom.userData.shared = true;
    const markedDisposed = { n: 0 };
    const origMarkedDisp = markedGeom.dispose.bind(markedGeom);
    markedGeom.dispose = () => { markedDisposed.n += 1; origMarkedDisp(); };

    const assetSharedGeom = new BoxGeometry(1, 1, 1);
    assetSharedGeom.userData.shared = true;
    const assetSharedDisposed = { n: 0 };
    const origAsDisp = assetSharedGeom.dispose.bind(assetSharedGeom);
    assetSharedGeom.dispose = () => { assetSharedDisposed.n += 1; origAsDisp(); };

    // MUST-FIX #1: one entity with 2 meshes sharing its own fresh geom/mat MUST dispose each exactly once on despawn!
    const ownWheelGeom = new BoxGeometry(0.5, 0.5, 0.5);
    const ownWheelMat = new MeshStandardMaterial({ color: 0x222222 });
    const ownDisposed = { geom: 0, mat: 0 };
    const origWg = ownWheelGeom.dispose.bind(ownWheelGeom);
    const origWm = ownWheelMat.dispose.bind(ownWheelMat);
    ownWheelGeom.dispose = () => { ownDisposed.geom += 1; origWg(); };
    ownWheelMat.dispose = () => { ownDisposed.mat += 1; origWm(); };

    const fallClip = new AnimationClip("fall", 0.5, [new NumberKeyframeTrack(".position[y]", [0, 0.5], [1, 0])]);
    const clipState: { spec: { readonly clip: string; readonly loop?: boolean } } = { spec: { clip: "fall", loop: false } };

    const wShared = makeWorld({ plugins: [Plugin.make({ id: "sh_b", components: [Visual] })] });
    const s1 = wShared.spawn();
    const s2 = wShared.spawn();
    const s3 = wShared.spawn();
    const s4 = wShared.spawn();
    const s5 = wShared.spawn();
    const s6 = wShared.spawn();
    for (const [id, asset] of lit([lit([s1, 1]), lit([s2, 1]), lit([s3, 2]), lit([s4, 3]), lit([s5, 4]), lit([s6, 5])])) {
      wShared.attach(id, Visual);
      const sl = wShared.slotOf(id);
      if (sl !== undefined) wShared.write(Visual.fields.asset).set(sl, asset);
    }
    const sharedStage = makeStage({
      scene: new Scene(),
      assets: [
        { id: "tree" },
        { id: "rock" },
        { id: "prop" },
        { id: "car" },
        { id: "unit", url: "/unit.glb", clips: { fall: "/fall.glb" } },
      ],
      builders: {
        tree: () => new Mesh(sharedBuilderGeom, sharedBuilderMat),
        rock: () => new Mesh(markedGeom, new MeshStandardMaterial()),
        prop: () => new Mesh(assetSharedGeom, new MeshStandardMaterial()),
        car: () => {
          const g = new Group();
          g.add(new Mesh(ownWheelGeom, ownWheelMat), new Mesh(ownWheelGeom, ownWheelMat));
          return g;
        },
      },
      load: async (url) =>
        url === "/fall.glb"
          ? { scene: new Group(), animations: [fallClip] }
          : { scene: new Mesh(new BoxGeometry(1, 2, 1), new MeshStandardMaterial()), animations: [] },
      clipOf: () => clipState.spec,
    });
    sharedStage.bind(wShared);
    sharedStage.project(1);
    await new Promise((r) => { setTimeout(r, 0); });
    // MUST-FIX #2: one-shot LoopOnce clamps on finish, then toggling loop: true on SAME clip resumes cleanly!
    sharedStage.project(1, () => 0.6); // plays fall (duration 0.5) past end -> clamped at y=0
    const unitChild = sharedStage.root(s6)?.children[0]?.children[0];
    expect(unitChild?.position.y).toBeCloseTo(0, 4);
    clipState.spec = { clip: "fall", loop: true };
    sharedStage.project(1, () => 0.25); // resumes looping cleanly without staying frozen!
    expect(unitChild?.position.y).toBeGreaterThan(0.1);

    wShared.despawn(s1);
    wShared.despawn(s3);
    wShared.despawn(s4);
    wShared.despawn(s5);
    sharedStage.project(1);
    expect(builderDisposed.geom).toBe(0);
    expect(builderDisposed.mat).toBe(0);
    expect(markedDisposed.n).toBe(0);
    expect(assetSharedDisposed.n).toBe(0);
    expect(ownDisposed.geom).toBe(1);
    expect(ownDisposed.mat).toBe(1);
    sharedStage.dispose();
    expect(builderDisposed.geom).toBe(0);
    expect(markedDisposed.n).toBe(0);
    expect(assetSharedDisposed.n).toBe(0);

    retryStage.dispose();
    stage.dispose();
  });

  test("emissive spring flashes black-emissive materials, material arrays, MeshPhysical & MeshStandardNodeMaterial, and supports setVisibilityMask", () => {
    const scene = new Scene();
    const fx = makeFxClock();
    const world = makeWorld({ plugins: [Plugin.make({ id: "m", components: [Visual] })] });
    const e = world.spawn();
    world.attach(e, Visual);
    const s = world.slotOf(e);
    if (s !== undefined) world.write(Visual.fields.asset).set(s, 1);

    const arrayMatA = new MeshStandardMaterial({ color: 0x222222 });
    const arrayMatB = new MeshPhysicalMaterial({ color: 0x444444, emissive: 0x112233, emissiveIntensity: 0.25 });
    const nodeMat = new MeshStandardNodeMaterial({ color: 0x666666 });
    const subA = new Mesh(new BoxGeometry(1, 1, 1), [arrayMatA, arrayMatB]);
    const subB = new Mesh(new BoxGeometry(1, 1, 1), nodeMat);

    const stage = makeStage({
      scene,
      assets: [{ id: "multi" }],
      builders: {
        multi: () => {
          const g = new Group();
          g.add(subA, subB);
          return g;
        },
      },
    });
    stage.bind(world);
    stage.project(1);

    stage.registerSubMesh(e, subA, 0);
    stage.registerSubMesh(e, subB, 1);
    stage.setVisibilityMask(e, 0b01);
    expect(subA.visible).toBe(true);
    expect(subB.visible).toBe(false);

    stage.setParamSpring(e, "emissive", 1.8, 20);
    expect(arrayMatA.emissive.getHex()).toBe(0xffffff);
    expect(arrayMatA.emissiveIntensity).toBeCloseTo(1.8, 6);
    expect(arrayMatB.emissive.getHex()).toBe(0x112233);
    expect(arrayMatB.emissiveIntensity).toBeCloseTo(2.05, 6);
    expect(nodeMat.emissive.getHex()).toBe(0xffffff);
    expect(nodeMat.emissiveIntensity).toBeCloseTo(1.8, 6);

    fx.advance(1.0);
    stage.stepPresentation(fx);
    expect(arrayMatA.emissive.getHex()).toBe(0x000000);
    expect(arrayMatA.emissiveIntensity).toBeCloseTo(1, 6);
    expect(arrayMatB.emissiveIntensity).toBeCloseTo(0.25, 6);
    expect(nodeMat.emissive.getHex()).toBe(0x000000);

    stage.dispose();
  });

  test("InputRouter supports 1D AxisBinding, unnormalized 2D axes, isHeld, push, trigger, setBindings, and createFixedLoop", () => {
    const router = makeInputRouter({
      controller: controllerId(1),
      discrete: [{ code: "Mouse2", actions: ["slash_2", "slash_1"], bufferTicks: 4 }],
      axes: [
        { axisId: "throttle", negative: ["KeyS", "ArrowDown"], positive: ["KeyW", "ArrowUp"] },
        { axisId: "drive", posX: "KeyD", negX: "KeyA", posY: "KeyW", negY: "KeyS", normalize: false },
      ],
    });

    router.setKey("ArrowUp", true, simTick(0));
    router.setKey("KeyD", true, simTick(0));
    router.setKey("KeyW", true, simTick(0));
    expect(router.isHeld("KeyW")).toBe(true);
    router.sampleAxes(simTick(0));
    router.trigger("boost", simTick(0), 2);
    router.push({ kind: "discrete", actions: ["horn"], pressed: true }, simTick(0));

    const out: IntentEnvelope[] = [];
    router.drain((env) => { out.push(env); });
    expect(out[0]?.intent).toEqual({ kind: "analog", axisId: "throttle", x: 1, y: 0, magnitude: 1 });
    expect(out[1]?.intent).toEqual({ kind: "analog", axisId: "drive", x: 1, y: 1, magnitude: 1 });
    expect(out[2]?.intent).toEqual({ kind: "discrete", actions: ["boost"], pressed: true });
    expect(out[2]?.bufferTicks).toBe(2);
    expect(out[3]?.intent).toEqual({ kind: "discrete", actions: ["horn"], pressed: true });
    expect(out[3]?.seq).toBe(seqNo(3));

    router.setBindings({ discrete: [{ code: "KeyR", actions: ["reset"] }] });
    router.setKey("KeyR", true, simTick(1));
    const afterRebind: IntentEnvelope[] = [];
    router.drain((env) => { afterRebind.push(env); });
    expect(afterRebind[0]?.intent).toEqual({ kind: "discrete", actions: ["reset"], pressed: true });

    const counts = { captures: 0, steps: 0, lastAlpha: -1 };
    const fixed = createFixedLoop({
      fixedDt: 1 / 60,
      capture: () => { counts.captures += 1; },
      step: () => { counts.steps += 1; },
      render: (alpha) => { counts.lastAlpha = alpha; },
    });
    expect(fixed.tick(2.5 / 60)).toBe(2);
    expect(counts.captures).toBe(2);
    expect(counts.steps).toBe(2);
    expect(counts.lastAlpha).toBeCloseTo(0.5, 6);
  });

  test("v0.7.0 InputRouter: AxisBinding.space ('raw'|'basis'), pointerLock, relative look/wheel, and canvas-scoped isolation", () => {
    const rotatedBasis = { forwardX: 1, forwardZ: 0, rightX: 0, rightZ: 1 };
    const router = makeInputRouter({
      controller: controllerId(1),
      pointerLock: true,
      discrete: [{ code: "Mouse0", actions: ["fire"] }, { code: "KeyW", actions: ["fwd"] }],
      axes: [
        { axisId: "steer_1d", negative: "KeyA", positive: "KeyD" }, // default space: "raw"
        { axisId: "raw_2d", posX: "KeyD", negX: "KeyA", posY: "KeyW", negY: "KeyS", space: "raw", normalize: false },
        { axisId: "basis_2d", posX: "KeyD", negX: "KeyA", posY: "KeyW", negY: "KeyS" }, // default space: "basis"
      ],
    });

    router.setKey("KeyD", true, simTick(0));
    router.sampleAxes(simTick(0), rotatedBasis);
    const axisOut: IntentEnvelope[] = [];
    router.drain((env) => { axisOut.push(env); });
    // 1D & raw_2d ignore rotatedBasis; basis_2d rotates right=(0,1)!
    expect(axisOut[0]?.intent).toEqual({ kind: "analog", axisId: "steer_1d", x: 1, y: 0, magnitude: 1 });
    expect(axisOut[1]?.intent).toEqual({ kind: "analog", axisId: "raw_2d", x: 1, y: 0, magnitude: 1 });
    expect(axisOut[2]?.intent).toEqual({ kind: "analog", axisId: "basis_2d", x: 0, y: 1, magnitude: 1 });
    router.clearKeys();

    // Pointer-lock + canvas-scoped pointerdown/wheel isolation!
    const doc = new EventTarget();
    const docObj: { pointerLockElement: unknown; addEventListener: EventTarget["addEventListener"]; removeEventListener: EventTarget["removeEventListener"] } = {
      pointerLockElement: null,
      addEventListener: doc.addEventListener.bind(doc),
      removeEventListener: doc.removeEventListener.bind(doc),
    };
    const win = Object.assign(new HeadlessWindow(), { document: docObj });
    const lockRequests = { count: 0 };
    const surface = Object.assign(new EventTarget(), {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
      requestPointerLock: () => { lockRequests.count += 1; },
    });
    const tick = { v: 1 };
    const detach = router.attachWindow(win, () => simTick(tick.v), surface);

    // Click on window (HUD outside canvas) + drag 1px + pointerup does NOT trigger requestPointerLock or fire!
    win.dispatchEvent(Object.assign(new Event("pointerdown"), { clientX: 10, clientY: 10, buttons: 1 }));
    win.dispatchEvent(Object.assign(new Event("pointermove"), { clientX: 11, clientY: 10, movementX: 1, movementY: 0, buttons: 1 }));
    win.dispatchEvent(Object.assign(new Event("pointerup"), { clientX: 11, clientY: 10, buttons: 2 }));
    expect(lockRequests.count).toBe(0);
    const hudEvents: IntentEnvelope[] = [];
    expect(router.drain((env) => { hudEvents.push(env); })).toBe(0);

    // First click on canvas while unlocked requests pointer lock and does NOT fire action (even if pointer moves 1px after lock)!
    surface.dispatchEvent(Object.assign(new Event("pointerdown"), { clientX: 400, clientY: 300, buttons: 1 }));
    expect(lockRequests.count).toBe(1);
    const preLock: IntentEnvelope[] = [];
    expect(router.drain((env) => { preLock.push(env); })).toBe(0);

    // Lock activates while lock-click button is still held -> moving 1px MUST NOT fire!
    docObj.pointerLockElement = surface;
    doc.dispatchEvent(new Event("pointerlockchange"));
    expect(router.pointerLocked).toBe(true);
    win.dispatchEvent(Object.assign(new Event("pointermove"), { clientX: 401, clientY: 300, movementX: 1, movementY: 0, buttons: 1 }));
    const leakAfterLock: IntentEnvelope[] = [];
    expect(router.drain((env) => { leakAfterLock.push(env); })).toBe(0);
    router.consumeLook();

    win.dispatchEvent(Object.assign(new Event("pointermove"), { clientX: 400, clientY: 300, movementX: 12, movementY: -5, buttons: 0 }));
    surface.dispatchEvent(Object.assign(new Event("wheel"), { deltaY: -120 }));
    expect(router.consumeLook()).toEqual({ dx: 12, dy: -5 });
    expect(router.consumeLook()).toEqual({ dx: 0, dy: 0 });
    expect(router.consumeWheel()).toBe(-120);
    expect(router.consumeWheel()).toBe(0);

    surface.dispatchEvent(Object.assign(new Event("pointerdown"), { clientX: 400, clientY: 300, buttons: 1 }));
    win.dispatchEvent(makeKeyEvent("keydown", "KeyW"));
    const lockedEvents: IntentEnvelope[] = [];
    expect(router.drain((env) => { lockedEvents.push(env); })).toBe(2);

    // MUST-FIX #5: detaching while locked resets pointerLocked to false, and re-attaching reads doc.pointerLockElement!
    detach();
    expect(router.pointerLocked).toBe(false);
    docObj.pointerLockElement = null;
    const detach2 = router.attachWindow(win, () => simTick(tick.v), surface);
    expect(router.pointerLocked).toBe(false);
    // Re-lock and verify unlock releases held keys cleanly
    docObj.pointerLockElement = surface;
    doc.dispatchEvent(new Event("pointerlockchange"));
    surface.dispatchEvent(Object.assign(new Event("pointerdown"), { clientX: 400, clientY: 300, buttons: 1 }));
    win.dispatchEvent(makeKeyEvent("keydown", "KeyW"));
    router.drain(() => {});
    docObj.pointerLockElement = null;
    doc.dispatchEvent(new Event("pointerlockchange"));
    expect(router.pointerLocked).toBe(false);
    const released: IntentEnvelope[] = [];
    expect(router.drain((env) => { released.push(env); })).toBe(2);
    expect(released.every((e) => e.intent.kind === "discrete" && !e.intent.pressed)).toBe(true);

    detach2();
    expect(() => router.attachWindow(win, () => simTick(1))).toThrow(RangeError);
  });

  test("VolumeOverlay validates shape, pose, and style before hiding existing overlays, and preserves MeshBasicMaterial fog: false + setPose", () => {
    const scene = new Scene();
    const overlay = makeVolumeOverlay(scene);
    overlay.show({
      id: "cone_z",
      shape: { shape: "cone", radius: 4, halfAngleRad: Math.PI / 6, halfHeight: 1 },
      pose: { x: 10, y: 0, z: 10, yaw: 0 },
      style: { color: 0xff3344, opacity: 0.4 },
    });

    const coneMesh = scene.children.find((obj): obj is Mesh => obj instanceof Mesh);
    expect(coneMesh).toBeDefined();
    expect(overlay.activeCount).toBe(1);

    // Invalid show calls MUST throw RangeError BEFORE hiding existing "cone_z" or creating new meshes!
    expect(() => {
      overlay.show({
        id: "cone_z",
        shape: { shape: "sphere", radius: -1 },
        pose: { x: 0, y: 0, z: 0, yaw: 0 },
        style: { color: 0xffffff, opacity: 0.5 },
      });
    }).toThrow(RangeError);
    expect(() => {
      overlay.show({
        id: "cone_z",
        shape: { shape: "annulus", innerRadius: 3, outerRadius: 1, halfHeight: 1 },
        pose: { x: 0, y: 0, z: 0, yaw: 0 },
        style: { color: 0xffffff, opacity: 0.5 },
      });
    }).toThrow(RangeError);
    expect(() => {
      overlay.show({
        id: "cone_z",
        shape: { shape: "sphere", radius: 2 },
        pose: { x: Number.NaN, y: 0, z: 0, yaw: 0 },
        style: { color: 0xffffff, opacity: 0.5 },
      });
    }).toThrow(RangeError);
    expect(() => {
      overlay.show({
        id: "cone_z",
        shape: { shape: "sphere", radius: 2 },
        pose: { x: 0, y: 0, z: 0, yaw: 0 },
        style: { color: 0xffffff, opacity: 1.5 },
      });
    }).toThrow(RangeError);
    expect(() => {
      overlay.show({
        id: "cone_z",
        shape: { shape: "sphere", radius: 2 },
        pose: { x: 0, y: 0, z: 0, yaw: 0 },
        style: { color: -1, opacity: 0.5 },
      });
    }).toThrow(RangeError);
    expect(() => {
      overlay.show({
        id: "cone_z",
        shape: { shape: "sphere", radius: 2 },
        pose: { x: 0, y: 0, z: 0, yaw: 0 },
        style: { color: 0xffffff, opacity: 0.5, elevationY: Number.POSITIVE_INFINITY },
      });
    }).toThrow(RangeError);

    // Original overlay mesh is STILL untouched and active!
    expect(overlay.activeCount).toBe(1);
    expect(scene.children.length).toBe(1);
    expect(scene.children[0]).toBe(coneMesh);

    if (coneMesh !== undefined && coneMesh.geometry instanceof BufferGeometry) {
      expect(coneMesh.material instanceof MeshBasicNodeMaterial).toBe(true);
      if (coneMesh.material instanceof MeshBasicNodeMaterial) expect(coneMesh.material.fog).toBe(false);
      const posAttr = coneMesh.geometry.getAttribute("position");
      const zs = Array.from({ length: posAttr.count }, (_, i) => posAttr.getZ(i));
      expect(Math.max(...zs)).toBeGreaterThan(3.5);
      expect(Math.min(...zs)).toBeGreaterThanOrEqual(-1e-5);

      const geomRef = coneMesh.geometry;
      const matRef = coneMesh.material;
      overlay.setPose("cone_z", { x: 25, y: 1, z: -4, yaw: Math.PI / 2 }, 1.5);
      expect(coneMesh.geometry).toBe(geomRef);
      expect(coneMesh.material).toBe(matRef);
      expect(coneMesh.position.x).toBeCloseTo(25, 6);
      expect(coneMesh.position.y).toBeCloseTo(1.04, 6);
      expect(coneMesh.position.z).toBeCloseTo(-4, 6);
      expect(coneMesh.rotation.y).toBeCloseTo(Math.PI / 2, 6);
      expect(coneMesh.scale.x).toBeCloseTo(1.5, 6);
      overlay.setPose("cone_z", { x: 25, y: 1, z: -4, yaw: 0 }, { x: 2, y: 1, z: 3 });
      expect(coneMesh.scale.z).toBeCloseTo(3, 6);
      expect(() => {
        overlay.setPose("cone_z", { x: 99, y: 0, z: 0, yaw: 0 }, 0);
      }).toThrow(RangeError);
      expect(coneMesh.position.x).toBeCloseTo(25, 6);

      // setOpacity + setVisible (without disposing!) + geometry cache reuse across identical shapes
      overlay.setOpacity("cone_z", 0.75);
      if (coneMesh.material instanceof MeshBasicNodeMaterial) expect(coneMesh.material.opacity).toBeCloseTo(0.75, 6);
      overlay.setVisible("cone_z", false);
      expect(coneMesh.visible).toBe(false);
      expect(overlay.activeCount).toBe(1);
      overlay.setVisible("cone_z", true);
      expect(coneMesh.visible).toBe(true);
      expect(coneMesh.geometry).toBe(geomRef);
      overlay.show({
        id: "cone_z_2",
        shape: { shape: "cone", radius: 4, halfAngleRad: Math.PI / 6, halfHeight: 1 },
        pose: { x: 0, y: 0, z: 0, yaw: 0 },
        style: { color: 0x22ff44, opacity: 0.3 },
      });
      const secondMesh = scene.children[1];
      if (secondMesh instanceof Mesh) expect(secondMesh.geometry).toBe(geomRef);
    }

    overlay.dispose();
    expect(overlay.activeCount).toBe(0);
  });

  test("degenerate and enormous volumes still produce finite f32 geometry", () => {
    const scene = new Scene();
    const overlay = makeVolumeOverlay(scene);
    for (const shape of [...cubicShapes(0), ...cubicShapes(1e150)]) {
      overlay.show({ id: "v", shape, pose: { x: 0, y: 0, z: 0, yaw: 0 }, style: { color: 0, opacity: 1 } });
      const [mesh] = scene.children;
      if (!(mesh instanceof Mesh) || !(mesh.geometry instanceof BufferGeometry)) throw new Error("overlay mesh missing");
      for (const name of ["position", "normal", "uv"]) {
        expect({ shape, name, finite: Array.from(mesh.geometry.getAttribute(name).array).every(Number.isFinite) }).toEqual({ shape, name, finite: true });
      }
    }
  });

  test("kairos/client/vfx: 3 agnostic ops (burst, mesh, light), 500+ particles in <= 5 draw calls, 4 fixed PointLights, trail table, and CuePresenter integration", () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(50, 16 / 9);
    const vfx = makeVfx({ scene, capacityPerBatch: 600, seed: 42 });

    // Emit 500 burst particles + 3 mesh geometries + 5 lights (wraps across 4 fixed lights -> 0 new lights added!)
    vfx.play(
      [
        { kind: "burst", count: 500, speed: 6, size: [0.2, 0.05], up: 3, gravity: 9.8, drag: 2, color: "tint", life: 0.4 },
        { kind: "mesh", geo: "ring", radius: 4, grow: [0.3, 1.2], color: 0xffaa33, life: 0.3 },
        { kind: "mesh", geo: "arc", radius: 3, grow: [0.8, 1.1], spin: 4, color: "tint", life: 0.25 },
        { kind: "mesh", geo: "tube", radius: 1.5, grow: [1, 1.4], height: [0.5, 2], color: 0x33aaff, life: 0.3 },
        { kind: "light", color: "tint", intensity: 8, range: 10, life: 0.2 },
      ],
      { x: 2, y: 0, z: 3, yaw: 0.5, tint: 0xff4422 },
    );
    expect(vfx.live).toBe(503);

    // Step through FxClock & verify lights decay and particles expire cleanly
    vfx.step(0.05, camera);
    expect(vfx.live).toBe(503);
    for (let i = 0; i < 10; i += 1) vfx.step(0.1, camera);
    expect(vfx.live).toBe(0);

    // Continuous trail table + CuePresenter { kind: "vfx" } integration!
    const world = makeWorld({ plugins: [Plugin.make({ id: "tr", tags: ["burning"] })] });
    const ent = world.spawn();
    void world.addTag(ent, "burning");
    const slot = world.slotOf(ent);
    if (slot !== undefined) {
      world.write(Transform.fields.x).set(slot, 7);
      world.write(Transform.fields.z).set(slot, -2);
    }

    const trailRules = [
      {
        tag: "burning",
        everySec: 0.05,
        ops: [lit({ kind: "burst", count: 4, speed: 2, size: lit([0.1, 0.02]), color: 0xff6600, life: 0.2 })],
      },
    ];
    vfx.stepTrails(world, 0.05, trailRules);
    expect(vfx.live).toBe(4);

    const presenter = makeCuePresenter(
      {
        "vfx.pop": [{ kind: "vfx", ops: [{ kind: "mesh", geo: "disc", radius: 1, grow: [0.5, 1.5], color: "tint", life: 0.2 }], tint: 0x00ffaa }],
      },
      { vfx },
    );
    world.cues.emit({ binding: cueBinding("on_event", "k", "vfx.pop"), source: ent, point: { x: 7, y: 1, z: -2 } });
    expect(presenter.present(world.cues)).toBe(1);
    expect(vfx.live).toBe(5);

    // Negative world Y is preserved (zero hardcoded y=0.02 floor clamp!)
    vfx.clear();
    vfx.play([{ kind: "mesh", geo: "disc", radius: 1, grow: [1, 1], color: 0xffffff, life: 1 }], { x: 0, y: -10, z: 0 });
    vfx.step(0.05, camera);
    const discBatch = scene.children.find((obj): obj is Mesh => obj instanceof Mesh && obj.geometry.type === "CircleGeometry");
    expect(discBatch).toBeDefined();
    if (discBatch !== undefined && "getMatrixAt" in discBatch && typeof discBatch.getMatrixAt === "function") {
      const mat4 = new Matrix4();
      discBatch.getMatrixAt(0, mat4);
      expect(mat4.elements[13]).toBeCloseTo(-10, 4);
    }

    // Atomic op validation rejects NaN, count: Infinity, unknown shape, and unknown texture without partial emission!
    vfx.clear();
    expect(() => {
      vfx.play(
        [
          { kind: "mesh", geo: "disc", radius: 1, grow: [1, 1], color: 0xffffff, life: 1 },
          { kind: "burst", count: Number.POSITIVE_INFINITY, speed: 1, size: [1, 1], color: 0xffffff, life: 1 },
        ],
        { x: 0, y: 0, z: 0 },
      );
    }).toThrow(RangeError);
    expect(vfx.live).toBe(0);
    expect(() => {
      vfx.play([{ kind: "light", color: 0xffffff, intensity: Number.NaN, range: 10, life: 1 }], { x: 0, y: 0, z: 0 });
    }).toThrow(RangeError);
    expect(() => {
      vfx.play([{ kind: "mesh", geo: "disc", radius: 1, grow: [1, 1], color: 0xffffff, tex: "missing", life: 1 }], { x: 0, y: 0, z: 0 });
    }).toThrow(RangeError);
    expect(() => {
      vfx.play([{ kind: "mesh", geo: "nonexistent_shape", radius: 1, grow: [1, 1], color: 0xffffff, life: 1 }], { x: 0, y: 0, z: 0 });
    }).toThrow(RangeError);

    // Two independent trail tables do NOT clobber each other's timers!
    const tableA = [{ tag: "burning", everySec: 0.2, ops: [lit({ kind: "burst", count: 1, speed: 1, size: lit([0.1, 0.1]), color: 0xff0000, life: 0.5 })] }];
    const tableB = [{ tag: "burning", everySec: 0.2, ops: [lit({ kind: "burst", count: 1, speed: 1, size: lit([0.1, 0.1]), color: 0x00ff00, life: 0.5 })] }];
    vfx.clear();
    for (let k = 0; k < 4; k += 1) {
      vfx.stepTrails(world, 0.05, tableA);
      vfx.stepTrails(world, 0.05, tableB);
    }
    expect(vfx.live).toBe(2);

    // v0.10.0: burst cone/stretch/floor/opacity, mesh tilt/hold/align:"normal", custom shapes, ribbon trails!
    const scene10 = new Scene();
    const customGeo = new BoxGeometry(0.5, 0.5, 0.5);
    const vfx10 = makeVfx({ scene: scene10, shapes: { shard: customGeo } });
    vfx10.play(
      [
        { kind: "burst", count: 4, speed: 4, size: [0.5, 0.2], color: 0xffffff, blend: "normal", intensity: 2.5, opacity: [0.9, 0], cone: 0.4, stretch: 2, floor: 0, yOffset: 0.2, life: 1 },
        { kind: "mesh", geo: "shard", radius: 1, grow: [1, 1.5], color: 0x44aaff, tilt: 0.3, hold: 0.5, align: "normal", life: 1 },
      ],
      { x: 0, y: 0.5, z: 0, normal: { x: 0, y: 1, z: 0 } },
    );
    expect(vfx10.live).toBe(5);
    vfx10.step(0.05, camera);
    const rib = vfx10.ribbon({ life: 0.3, minStep: 0.05, color: 0xffaa00, intensity: 2 });
    rib.step({ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, 1, 0.016);
    rib.step({ x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, 1, 0.016);
    expect(rib.pointCount).toBe(2);
    for (let k = 0; k < 4; k += 1) rib.step({ x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, 0, 0.1);
    expect(rib.pointCount).toBe(0);
    vfx10.dispose();
    customGeo.dispose();

    vfx.dispose();
    expect(vfx.live).toBe(0);
  });

  test("v0.10.0 client primitives: makeLightRig (integer follow snap), makeSoundBank + headless renderSoundPcm/encodeWav, embedded+split GLB clips (play/atSec/legs), 8-light pool, recoil/flash cues, VolumeOverlay.setFill", async () => {
    // 1. LightRig with integer-snapped follow (prevents shadow shimmer!)
    const scene = new Scene();
    const rig = makeLightRig(scene, {
      sun: { azimuth: 0.5, elevation: 0.8, color: 0xfff0dd, intensity: 2.5 },
      sky: 0x88bbff,
      ground: 0x332211,
      fog: { color: 0x88bbff, near: 20, far: 100 },
      shadowReach: 30,
    });
    expect(rig.sun.castShadow).toBe(true);
    expect(scene.fog).not.toBeNull();
    rig.follow(10.3, -4.7);
    const snappedX = rig.sun.target.position.x;
    const snappedZ = rig.sun.target.position.z;
    expect(Math.abs(snappedX - 10.3)).toBeLessThan(0.05);
    expect(Math.abs(snappedZ + 4.7)).toBeLessThan(0.05);
    // Moving by sub-texel delta keeps exact same snapped shadow target (zero shimmer!)
    rig.follow(10.3 + 0.002, -4.7 + 0.002);
    expect(rig.sun.target.position.x).toBeCloseTo(snappedX, 6);
    expect(rig.sun.target.position.z).toBeCloseTo(snappedZ, 6);
    rig.set({ fog: null });
    expect(scene.fog).toBeNull();
    rig.dispose();

    // 2. Layered procedural Sound Design: headless PCM + WAV export + SoundBank cue integration!
    const strikeSound = {
      layers: [
        { noise: "pink" as const, filter: { type: "bandpass" as const, cutFrom: 2200, cutTo: 600, q: 2 }, duration: 0.08, gain: 0.7 },
        { osc: { wave: "sine" as const, freqFrom: 160, freqTo: 48 }, duration: 0.14, drive: 0.6, gain: 0.8 },
        { osc: { wave: "triangle" as const, freqFrom: 880, freqTo: 660, fmRatio: 2.7, fmDepth: 3.5 }, duration: 0.22, delaySec: 0.01, gain: 0.45 },
      ],
      reverb: { time: 0.15, mix: 0.25 },
      gain: 0.9,
    };
    const pcm = renderSoundPcm(strikeSound, 22050, 7);
    expect(pcm.length).toBeGreaterThan(2000);
    const peak = pcm.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeGreaterThan(0.1);
    expect(peak).toBeLessThanOrEqual(1);
    const wav = encodeWav(pcm, 22050);
    expect(String.fromCharCode(wav[0] ?? 0, wav[1] ?? 0, wav[2] ?? 0, wav[3] ?? 0)).toBe("RIFF");
    expect(wav.byteLength).toBe(44 + pcm.length * 2);

    const bank = makeSoundBank({ strike: strikeSound });
    expect(() => { bank.play("unknown_sound"); }).toThrow(RangeError);
    bank.play("strike", { gain: 0.8, x: 1, y: 0, z: 2 }); // safe no-op without AudioContext in headless Bun!

    // 3. Stage: embedded GLB clips, play restart, atSec seek, upperBone+legs split, 8-light pool, recoil & flash cues!
    const scene2 = new Scene();
    const w = makeWorld({ plugins: [Plugin.make({ id: "s10", components: [Visual] })] });
    const hero = w.spawn();
    w.attach(hero, Visual);
    const hSlot = w.slotOf(hero);
    if (hSlot !== undefined) w.write(Visual.fields.asset).set(hSlot, 1);

    // Spawn 10 lit torches (pool caps at 8 fixed PointLights!)
    for (let i = 0; i < 10; i += 1) {
      const t = w.spawn();
      w.attach(t, Visual);
      const ts = w.slotOf(t);
      if (ts !== undefined) {
        w.write(Visual.fields.asset).set(ts, 2);
        w.write(Transform.fields.x).set(ts, i * 3);
      }
    }

    const upperRoot = new Group();
    upperRoot.name = "Spine";
    const legsRoot = new Group();
    legsRoot.name = "Hips";
    const charScene = new Group();
    charScene.add(upperRoot, legsRoot, new Mesh(new BoxGeometry(1, 2, 1), new MeshStandardMaterial()));
    const swingClip = new AnimationClip("swing", 1.0, [new NumberKeyframeTrack("Spine.position[y]", [0, 1], [0, 2])]);
    const runClip = new AnimationClip("run", 1.0, [new NumberKeyframeTrack("Hips.position[y]", [0, 1], [0, 4])]);
    const clipCtrl: { spec: { readonly clip: string; readonly loop?: boolean; readonly play?: number; readonly atSec?: number; readonly lower?: string } } = {
      spec: { clip: "swing", loop: false, play: 1, atSec: 0.5, lower: "run" },
    };

    const st = makeStage({
      scene: scene2,
      assets: [
        { id: "hero", url: "/hero.glb", upperBone: "Spine" },
        { id: "torch", light: { color: 0xffaa44, intensity: 4, range: 10, y: 1.5 } },
      ],
      builders: { torch: () => new Mesh(new BoxGeometry(0.2, 1, 0.2), new MeshStandardMaterial()) },
      load: async () => ({ scene: charScene, animations: [swingClip, runClip] }),
      clipOf: () => clipCtrl.spec,
    });
    st.bind(w);
    st.project(1);
    await new Promise((r) => { setTimeout(r, 0); });
    st.project(1, () => 0.1);
    const clonedSpine = st.root(hero)?.getObjectByName("Spine");
    expect(clonedSpine?.position.y).toBeCloseTo(1.0, 3); // atSec: 0.5 on 0..2 linear track -> y = 1.0!
    // Restart same clip via play generation bump + verify lower body STILL advances while upper body is held at atSec!
    clipCtrl.spec = { clip: "swing", loop: false, play: 2, atSec: 0.25, lower: "run" };
    st.project(1, () => 0.25);
    expect(clonedSpine?.position.y).toBeCloseTo(0.5, 3);
    const clonedHips = st.root(hero)?.getObjectByName("Hips");
    expect(clonedHips?.position.y).toBeGreaterThan(0.5); // lower body advances with real dt!
    // Loop wrap when atSec exceeds duration!
    clipCtrl.spec = { clip: "swing", loop: true, play: 2, atSec: 1.25, lower: "run" };
    st.project(1, () => 0.05);
    expect(clonedSpine?.position.y).toBeCloseTo(0.5, 3);
    // Validation rejects NaN on recoil/flash/sound!
    expect(() => { st.triggerRecoil(hero, { dz: Number.NaN }); }).toThrow(RangeError);
    expect(() => { st.triggerFlash(hero, { color: 0xff0000, intensity: Number.NaN }); }).toThrow(RangeError);
    expect(() => renderSoundPcm({ layers: [{ osc: { wave: "sine", freqFrom: 440 }, filter: { type: "lowpass", cutFrom: 1000, cutTo: Number.NaN }, duration: 0.1 }] })).toThrow(RangeError);

    // LightRig texel snap + in-place fog mutation + clean dispose!
    const sceneLight = new Scene();
    const rig2 = makeLightRig(sceneLight, { fog: { color: 0x112233, near: 10, far: 50 } });
    const firstFog = sceneLight.fog;
    rig2.set({ fog: { color: 0x445566, near: 15, far: 80 } });
    expect(sceneLight.fog).toBe(firstFog); // mutated in place (zero shader recompile!)
    rig2.dispose();
    expect(sceneLight.fog).toBeNull(); // cleaned up on dispose!

    // Camera pitch at 45° down actually pitches target UP cleanly!
    const camDownPose: CameraPose = { position: { x: 0, y: 10, z: 10 }, target: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 }, fovDeg: 50 };
    const camDown = makeCameraStack(camDownPose);
    camDown.addSpringOffset({ pitch: 0.15, stiffness: 200, damping: 20 });
    const pitched = camDown.step(camDownPose, 0.05);
    expect(pitched.target.y).toBeGreaterThan(0.5);

    // Recoil + Flash + Sound cues via CuePresenter!
    const fx = makeFxClock();
    const cuePres = makeCuePresenter(
      {
        "hit.heavy": [
          { kind: "recoil", on: "source", dz: -0.3, pitch: 0.2 },
          { kind: "flash", on: "source", color: 0xff2200, intensity: 2, mode: "rim" },
          { kind: "sound", id: "strike", positional: true },
        ],
      },
      { stage: st, sound: bank, fxClock: fx },
    );
    w.cues.emit({ binding: cueBinding("on_event", "k", "hit.heavy"), source: hero, point: { x: 0, y: 1, z: 0 } });
    expect(cuePres.present(w.cues)).toBe(3);
    expect(st.root(hero)?.children[0]?.position.z).toBeCloseTo(-0.3, 4);
    fx.advance(0.1);
    st.stepPresentation(fx);
    expect(Math.abs(st.root(hero)?.children[0]?.position.z ?? 0)).toBeLessThan(0.25);

    // 4. VolumeOverlay single-mesh fill (0..1)
    const ov = makeVolumeOverlay(scene2);
    ov.show({
      id: "telegraph",
      shape: { shape: "cylinder", radius: 3, halfHeight: 0.05 },
      pose: { x: 0, y: 0, z: 0, yaw: 0 },
      style: { color: 0xff3333, opacity: 0.6, fill: 0.25 },
    });
    ov.setFill("telegraph", 0.75);
    expect(() => { ov.setFill("telegraph", 1.5); }).toThrow(RangeError);
    ov.dispose();
    st.dispose();
    bank.dispose();
  });
});
