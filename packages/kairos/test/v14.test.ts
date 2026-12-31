import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Effect, Layer, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { Container, Sprite } from "pixi.js";
import {
  ArrayCamera,
  BoxGeometry,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
} from "three/webgpu";
import { defineEventCue, makeCuePresenter } from "kairos/client/cues";
import { makeInputRouter } from "kairos/client/input";
import { makeLightRig } from "kairos/client/light";
import { syncArrayCameraViewports } from "kairos/client/renderer";
import {
  encodeWav,
  makeSoundBank,
  makeSoundRecorder,
  makeSoundStage,
  mixSoundTrackPcm,
  polyBlepOsc,
  renderFdnImpulseResponse,
  renderSoundPcm,
  type SoundDef,
} from "kairos/client/sound";
import { SendIntent, sendIntentLayer } from "kairos/client/ui";
import { makeVfx } from "kairos/client/vfx";
import { makeRgbaTexture2d } from "kairos/client-2d/stage";
import { cueBinding } from "kairos/protocol/cue";
import { controllerId, entityId, lit, seqNo, simTick } from "kairos/protocol/ids";
import { Attached, Col, Component, denseSlot, Transform } from "kairos/sim/columns";
import { Event as KairosEvent } from "kairos/sim/events";
import { Plugin } from "kairos/sim/plugin";
import { System } from "kairos/sim/system";
import { makeWorld } from "kairos/sim/world";
import { makeBot, stepBots } from "kairos/testing/bot";
import { auditScene } from "kairos/testing/scene";
import { auditScene2d } from "kairos/testing/scene-2d";
import { decodeLocalAudioViaFfmpeg } from "../src/cli/_audio.ts";
import { computeBenchStats } from "../src/cli/bench.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { hashClientSeed, makeClientRng } from "../src/client/_rng.ts";

const IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu;
const pcmEnergy = (arr: Float32Array): number => arr.reduce((s, v) => s + v * v, 0);
const isAudioCtx = (v: unknown): v is AudioContext => typeof v === "object" && v !== null && "createGain" in v;

const makeFakeAudioParam = (init: number) => ({
  value: init,
  cancelled: 0,
  cancelScheduledValues(): void { this.cancelled += 1; },
  setValueAtTime(v: number): void { this.value = v; },
  linearRampToValueAtTime(v: number): void { this.value = v; },
  setTargetAtTime(v: number): void { this.value = v; },
});

function measureShadowTexelDrift(elev: number, pos: { x: number; y: number; z: number }, up: { x: number; y: number; z: number }): number {
  const ls = new Scene();
  const lr = makeLightRig(ls, { sun: { azimuth: 0.4, elevation: elev, color: 0xffffff, intensity: 2 }, shadowReach: 32 });
  const texel = (2 * 32) / 2048;
  lr.follow(pos, up);
  lr.sun.updateMatrixWorld(true);
  lr.sun.shadow.camera.position.copy(lr.sun.position);
  lr.sun.shadow.camera.lookAt(lr.sun.target.position);
  lr.sun.shadow.camera.updateMatrixWorld(true);
  const a = lr.sun.target.position.clone().applyMatrix4(lr.sun.shadow.camera.matrixWorldInverse);
  lr.follow({ x: pos.x + 0.001, y: pos.y + 0.001, z: pos.z + 0.001 }, up);
  lr.sun.updateMatrixWorld(true);
  lr.sun.shadow.camera.position.copy(lr.sun.position);
  lr.sun.shadow.camera.lookAt(lr.sun.target.position);
  lr.sun.shadow.camera.updateMatrixWorld(true);
  const b = lr.sun.target.position.clone().applyMatrix4(lr.sun.shadow.camera.matrixWorldInverse);
  lr.dispose();
  const du = Math.abs(b.x - a.x) / texel;
  const dv = Math.abs(b.y - a.y) / texel;
  return Math.max(Math.abs(du - Math.round(du)), Math.abs(dv - Math.round(dv)));
}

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

describe("v0.14.0: Zero-Base Cut, Sound Engine v2 Hybrid, Full-ECS Cues/SoundStage, Three-free 2D CLI & Co-op Ergonomics", () => {
  test("Block 1 & 3 isolation: _dawn.ts, _dedupe.ts, cues.ts, preview.ts, doctor.ts, scene-2d.ts have ZERO Three.js imports + world.isRegistered + _rng strictly < 1", () => {
    const srcRoot = resolve(import.meta.dir, "../src");
    for (const rel of ["cli/_dawn.ts", "cli/_dedupe.ts", "cli/preview.ts", "cli/doctor.ts", "cli/bench.ts", "client/cues.ts", "testing/scene-2d.ts"]) {
      const deps = walkStaticImports(join(srcRoot, rel));
      const leakedThree = Array.from(deps).filter((d) => d === "three" || d.startsWith("three/"));
      expect(leakedThree).toEqual([]);
    }

    const wNoAttach = makeWorld({ plugins: [] });
    expect(wNoAttach.isRegistered(Transform)).toBe(true);
    expect(wNoAttach.isRegistered(Attached)).toBe(false);
    const wWithAttach = makeWorld({ plugins: [Plugin.make({ id: "att", components: [Attached] })] });
    expect(wWithAttach.isRegistered(Attached)).toBe(true);

    // _rng divides by 2^32 so outputs are strictly in [0, 1) and per-key hashClientSeed differs across cues!
    const rng = makeClientRng(7);
    for (let i = 0; i < 200; i += 1) {
      const u = rng.next();
      expect(u >= 0 && u < 1).toBe(true);
    }
    expect(hashClientSeed(1, "cue_a")).not.toBe(hashClientSeed(1, "cue_b"));
  });

  test("Block 2 Sound Engine v2 Hybrid: PolyBLEP, Modal, Karplus, FDN Reverb IR, lazy bank + warm + onPlay + minGapSec + resilient loop, stereo pan + ducking + UrlSoundDef via ffmpeg, and makeSoundStage", () => {
    // 1. Clean DSP: PolyBLEP, Modal resonator, Karplus plucked string, 8-line FDN IR
    expect(Number.isFinite(polyBlepOsc("sawtooth", 0.001, 0.01))).toBe(true);
    const modalPcm = renderSoundPcm({
      layers: [{ modal: { modes: [{ freq: 520, amp: 1, decaySec: 0.25 }, { freq: 1180, amp: 0.6, decaySec: 0.18 }] }, duration: 0.2 }],
    }, 22050, 3);
    expect(modalPcm.some((v) => Math.abs(v) > 0.1)).toBe(true);
    const kpPcm = renderSoundPcm({
      layers: [{ karplus: { freq: 220, damping: 0.2, brightness: 0.8 }, duration: 0.25 }],
    }, 22050, 5);
    expect(kpPcm.some((v) => Math.abs(v) > 0.1)).toBe(true);
    const ir = renderFdnImpulseResponse(0.3, 16000);
    expect(ir.left.length).toBeGreaterThan(1000);
    expect(ir.right.some((v) => Math.abs(v) > 0.01)).toBe(true);

    // 2. Different cues with same seed produce distinct noise (fixed seed bug!) + lazy bank warm/muted/onPlay/minGapSec/resilient loop
    const noiseDef: SoundDef = { layers: [{ noise: "white", duration: 0.05 }], minGapSec: 0.1 };
    const pA = renderSoundPcm(noiseDef, 16000, hashClientSeed(1, "a"));
    const pB = renderSoundPcm(noiseDef, 16000, hashClientSeed(1, "b"));
    expect(pA[10]).not.toBe(pB[10]);

    const clock = { sec: 1.0 };
    const played: string[] = [];
    const bank = makeSoundBank(
      {
        snap: noiseDef,
        hum: { layers: [{ osc: { wave: "sine", freqFrom: 110 }, duration: 0.1 }] },
      },
      { nowSec: () => clock.sec, muted: true, onPlay: (ev) => { played.push(ev.id); } },
    );
    expect(bank.muted).toBe(true);
    bank.setMuted(false);
    expect(bank.muted).toBe(false);
    bank.warm(["snap"]);
    bank.play("snap");
    bank.play("snap"); // throttled by minGapSec=0.1!
    clock.sec = 1.2;
    bank.play("snap"); // allowed after gap!
    expect(played).toEqual(["snap", "snap"]);
    const lh = bank.loop("hum", { gain: 0.4, rate: 1.2 });
    expect(lh.active).toBe(true); // resilient virtual handle (never dead while waiting for AudioContext!)
    lh.set({ gain: 0.7, rate: 1.5 });
    lh.stop(0.05);
    expect(lh.active).toBe(false);
    bank.dispose();

    // 3. Stereo pan + Sidechain ducking + Data containers (Random/Switch/Layer) + UrlSoundDef decoded via ffmpeg + throw on unknown ID!
    const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
    mkdirSync(base, { recursive: true });
    const tmp = mkdtempSync(join(base, "kairos-v14-snd-"));
    try {
      const samplePath = join(tmp, "ping.wav");
      const samplePcm = renderSoundPcm({ layers: [{ osc: { wave: "sine", freqFrom: 880 }, duration: 0.08 }] }, 22050, 9);
      writeFileSync(samplePath, encodeWav(samplePcm, 22050));
      expect(() => decodeLocalAudioViaFfmpeg("https://example.com/bad.wav", 22050)).toThrow(RangeError);

      const defs: Readonly<Record<string, SoundDef>> = {
        music: { bus: "music", layers: [{ osc: { wave: "triangle", freqFrom: 180 }, duration: 0.4, gain: 0.8 }] },
        clang: {
          kind: "layer",
          bus: "sfx",
          reverbSend: 0.3,
          duck: { targets: ["music"], db: 12, riseSec: 0.01, holdSec: 0.15, releaseSec: 0.1 },
          parts: [
            { url: samplePath, gain: 0.8 },
            { layers: [{ osc: { wave: "sine", freqFrom: 120, freqTo: 48 }, duration: 0.12, gain: 0.7 }] },
          ],
        },
        step: {
          kind: "switch",
          defaultVariant: "stone",
          cases: {
            stone: { layers: [{ noise: "white", duration: 0.04 }] },
            wood: { layers: [{ noise: "pink", duration: 0.04 }] },
          },
        },
      };
      expect(() => mixSoundTrackPcm(defs, [{ id: "missing", atSec: 0 }], 0.2)).toThrow(RangeError);
      // Pan right (+x = +8) -> right channel energy strictly greater than left channel!
      const panned = mixSoundTrackPcm(
        defs,
        [{ id: "clang", atSec: 0.05, x: 8, y: 0, z: -1 }],
        0.35,
        { sampleRate: 22050, decodeUrl: (u, r) => decodeLocalAudioViaFfmpeg(u, r) },
      );
      expect(pcmEnergy(panned.right)).toBeGreaterThan(pcmEnergy(panned.left) * 1.5);
      const stereoWav = encodeWav(panned, 22050);
      expect(new DataView(stereoWav.buffer).getUint16(22, true)).toBe(2); // 2-channel stereo WAV!

      // 4. Full-ECS makeSoundStage driving offline makeSoundRecorder -> stereo mixSoundTrackPcm!
      const EngineComp = Component.define("Engine", { rpm: Col.f64 });
      const w = makeWorld({ plugins: [Plugin.make({ id: "snd_st", components: [EngineComp] })] });
      const car = w.spawn();
      w.attach(car, EngineComp);
      const sl = w.slotOf(car);
      if (sl !== undefined) w.write(EngineComp.fields.rpm).set(sl, 0.8);
      const rec = makeSoundRecorder({ motor: { layers: [{ osc: { wave: "sawtooth", freqFrom: 90 }, duration: 0.1 }] } });
      const stage = makeSoundStage(rec, {
        loops: [{ id: "car_eng", soundId: "motor", query: { all: [EngineComp] }, gain: (world, e) => (e !== undefined ? world.get(e, EngineComp.fields.rpm) : 0), rate: () => 1.4, nearest: true }],
        listener: () => ({ pos: { x: 0, y: 0, z: 0 }, forward: { x: 0, y: 0, z: -1 } }),
      });
      stage.step(w);
      rec.advance(0.15);
      stage.step(w);
      rec.advance(0.15);
      stage.dispose();
      const tr = rec.toTrack(22050);
      expect((tr.loops ?? []).length).toBe(1);
      const mixedLoop = mixSoundTrackPcm(tr.defs, tr.events, tr.durationSec ?? 0.3, { sampleRate: 22050, loops: tr.loops ?? [] });
      expect(pcmEnergy(mixedLoop.left)).toBeGreaterThan(0.01);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Block 2 & 3 & 4: EventCueRule (minGapSec + maxPerTick), auditScene (layers.mask===0 + Ortho/ArrayCamera) + auditScene2d + doctor 2D + bench n/a", async () => {
    // 1. EventCueRule on Three-free kairos/client/cues!
    const PingEv = KairosEvent.define("ping", { amount: Col.f64 });
    const EmitSys = System.define({
      id: "v14.emit",
      phase: 10,
      owns: [PingEv],
      reads: [],
      run: (v) => {
        v.emit(PingEv, { amount: 1 });
        v.emit(PingEv, { amount: 2 });
        v.emit(PingEv, { amount: 3 });
      },
    });
    const w = makeWorld({ plugins: [Plugin.make({ id: "evp", events: [PingEv], systems: [EmitSys] })] });
    const seenAmounts: number[] = [];
    const clk = { s: 0 };
    const presenter = makeCuePresenter(
      {},
      {
        nowSec: () => clk.s,
        events: [
          defineEventCue({
            event: PingEv,
            maxPerTick: 2,
            run: (view, idx) => { seenAmounts.push(view.get("amount", idx)); },
          }),
        ],
      },
    );
    w.step();
    expect(presenter.presentEvents(w)).toBe(2); // capped at maxPerTick=2!
    expect(seenAmounts).toEqual([1, 2]);

    // 2. auditScene: skips layers.mask===0 hidden meshes & accepts OrthographicCamera + ArrayCamera sub-viewport sync!
    const scene = new Scene();
    const ortho = new OrthographicCamera(-5, 5, 5, -5, 0.1, 100);
    ortho.position.set(0, 5, 5);
    ortho.lookAt(0, 0, 0);
    const hiddenLayerMesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
    hiddenLayerMesh.layers.mask = 0; // invisible to camera -> must be ignored!
    hiddenLayerMesh.matrixWorld.elements[0] = Number.NaN;
    scene.add(hiddenLayerMesh);
    const rep = auditScene(scene, ortho);
    expect(rep.ok).toBe(true);
    expect(rep.metrics.drawCalls).toBe(0);

    const subA = new PerspectiveCamera(50, 1, 0.1, 100);
    subA.userData.normViewport = { x: 0, y: 0, w: 0.5, h: 1 };
    const arrCam = new ArrayCamera([subA]);
    syncArrayCameraViewports(arrCam, 1280, 720, 1.5, true);
    expect(subA.viewport?.z).toBe(960); // 0.5 * 1280 * 1.5 physical pixels in post pipeline!

    // 3. Light-space shadow texel snap: 0.000 texel drift even at low 5deg elevation!
    const lScene = new Scene();
    const rig = makeLightRig(lScene, { sun: { azimuth: 0.6, elevation: 0.09, color: 0xffffff, intensity: 2 }, shadowReach: 32 });
    rig.follow(10.001, -4.001);
    const p1 = rig.sun.target.position.clone();
    rig.follow(10.002, -4.002);
    const p2 = rig.sun.target.position.clone();
    // Tiny sub-texel move produces zero lateral jump in light space!
    const sunDir = rig.sun.position.clone().sub(rig.sun.target.position).normalize();
    const delta = p2.clone().sub(p1);
    const lateral = delta.sub(sunDir.multiplyScalar(delta.dot(sunDir))).length();
    expect(lateral).toBeLessThan(1e-6);
    rig.dispose();

    // 4. Built-in VFX textures (`soft`, `spark`, `puff`) work with zero custom textures!
    const vfx = makeVfx({ scene });
    vfx.play([{ kind: "burst", tex: "spark", count: 3, speed: 2, size: [0.2, 0.1], color: 0xffffff, life: 0.2 }], { x: 0, y: 0, z: 0 });
    expect(vfx.live).toBe(3);
    vfx.dispose();

    // 5. auditScene2d + makeRgbaTexture2d + doctor 2D + bench `n/a`
    const root2d = new Container();
    const tex2d = makeRgbaTexture2d(new Uint8Array(4 * 4 * 4).fill(255), 4, 4, { scaleMode: "nearest" });
    const sp = new Sprite(tex2d);
    root2d.addChild(sp);
    const rep2d = auditScene2d(root2d, { maxDraws: 10, maxTextureSize: 1024 });
    expect(rep2d.ok).toBe(true);
    expect(rep2d.metrics.drawEstimate).toBe(1);
    expect(rep2d.metrics.maxTextureDim).toBe(4);
    tex2d.destroy(true);

    const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
    mkdirSync(base, { recursive: true });
    const tmp = mkdtempSync(join(base, "kairos-v14-doc2d-"));
    try {
      const f2d = join(tmp, "scene2d.ts");
      const pixiPath = Bun.resolveSync("pixi.js", import.meta.dir);
      writeFileSync(f2d, `import { Container, Sprite, Texture } from ${JSON.stringify(pixiPath)}; export function view2d() { const c = new Container(); c.addChild(new Sprite(Texture.WHITE)); return c; }`, "utf8");
      const doc = await runDoctor(f2d, { maxDraws: 50, maxTextureSize: 1024 });
      expect(doc.ok).toBe(true);
      expect(doc.summary).toContain("[kairos doctor 2d]");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    expect(computeBenchStats([10, 12]).summary).toContain("draws=n/a tris=n/a");
  });

  test("Block 4 Co-op & Strategy/Cards: Intent value/target deterministic hash, Gamepad merged with keyboard, preventDefault before repeat, SendIntent multi-controller & stepBots", async () => {
    // 1. Intent value & target change deterministic world StateHash!
    const wA = makeWorld({ plugins: [] });
    const wB = makeWorld({ plugins: [] });
    const c1 = controllerId(1);
    const t1 = entityId(1);
    wA.intents.push({ tick: simTick(0), controller: c1, seq: seqNo(0), intent: { kind: "discrete", actions: lit(["play_card"]), pressed: true, value: 3, target: t1 } });
    wB.intents.push({ tick: simTick(0), controller: c1, seq: seqNo(0), intent: { kind: "discrete", actions: lit(["play_card"]), pressed: true, value: 4, target: t1 } });
    expect(wA.snapshot().stateHash).not.toBe(wB.snapshot().stateHash);

    // 2. Gamepad merges cleanly with keyboard into ONE analog intent (idle stick never zeroes held keyboard!) + preventDefault fires on repeat!
    const router = makeInputRouter({
      controller: c1,
      axes: [{ axisId: "move", posX: "KeyD", negX: "KeyA", posY: "KeyW", negY: "KeyS", space: "raw" }],
      gamepad: { index: 0, stick: { axisId: "move", deadzone: 0.2, space: "raw" }, buttons: [{ button: 0, actions: ["jump"] }] },
    });
    router.setKey("KeyD", true, simTick(0));
    router.pollGamepad(simTick(0), { axes: [0, 0], buttons: [{ pressed: true }] });
    router.sampleAxes(simTick(0));
    const drained: Array<{ readonly kind: string; readonly x?: number }> = [];
    router.drain((env) => {
      drained.push(env.intent.kind === "analog" ? { kind: "analog", x: env.intent.x } : { kind: "discrete" });
    });
    const analogs = drained.filter((d) => d.kind === "analog");
    expect(analogs.length).toBe(1); // merged into ONE intent!
    expect(analogs[0]?.x).toBeCloseTo(1, 3); // keyboard NOT zeroed by idle stick!

    const listeners = new Map<string, (ev: Event) => void>();
    const fakeWin = {
      innerWidth: 800,
      innerHeight: 600,
      addEventListener: (t: string, cb: (ev: Event) => void): void => { listeners.set(t, cb); },
      removeEventListener: (t: string): void => { listeners.delete(t); },
    };
    const detach = router.attachWindow(fakeWin, () => simTick(1));
    const repeatEv = new Event("keydown", { cancelable: true });
    Object.defineProperty(repeatEv, "code", { value: "ArrowDown" });
    Object.defineProperty(repeatEv, "repeat", { value: true });
    listeners.get("keydown")?.(repeatEv);
    expect(repeatEv.defaultPrevented).toBe(true); // preventDefault fired even on repeat!
    detach();

    // 3. SendIntent multi-controller Map + value/target payload via real headless HtmlPlay!
    const r2 = makeInputRouter({ controller: controllerId(2) });
    const BidMsg = UiSchema.TaggedEnum({ Bid: {} });
    const BidBtn = Html.component({ name: "BidBtn", model: Schema.Null, message: BidMsg }).make({
      init: () => null,
      update: { Bid: ($) => $.run(SendIntent.make({ actionId: "bid", value: 9, target: 1, controller: 2 })) },
      view: (h) => h.button.on("click", BidMsg.Bid()).children("Bid"),
    });
    const liveLayer = sendIntentLayer(new Map([[c1, router], [controllerId(2), r2]]), () => simTick(5)).pipe(Layer.provideMerge(TestHost.layer()));
    await Effect.gen(function*() {
      const play = yield* HtmlPlay.make(BidBtn, {});
      yield* play.click(HtmlLocator.role("button", { name: "Bid" }));
    }).pipe(Effect.scoped, Effect.provide(liveLayer), Effect.runPromise);
    const got: Array<{ readonly v?: number; readonly t?: number }> = [];
    r2.drain((env) => {
      if (env.intent.kind === "discrete") got.push({ ...(env.intent.value === undefined ? {} : { v: env.intent.value }), ...(env.intent.target === undefined ? {} : { t: env.intent.target }) });
    });
    expect(got).toEqual([{ v: 9, t: 1 }]);

    // 4. stepBots updates BOTH bots' .cues buffers across ticks!
    const CoopEmit = System.define({
      id: "v14.coop_emit",
      phase: 10,
      owns: [],
      reads: [],
      run: (v) => {
        if (v.clock.tick === 1 && v.entityCount > 0) {
          v.cues.emit({ binding: cueBinding("on_event", "hi", "hi"), source: v.entityAt(denseSlot(0)) });
        }
      },
    });
    const wCoop = makeWorld({ plugins: [Plugin.make({ id: "coop", systems: [CoopEmit] })] });
    const p1 = wCoop.spawn();
    const p2 = wCoop.spawn();
    const b1 = makeBot(wCoop, controllerId(1), p1);
    const b2 = makeBot(wCoop, controllerId(2), p2);
    stepBots(wCoop, [b1, b2], 2, (t) => { if (t === 0) b1.press("wave"); });
    expect(b1.cues.some((c) => c.cueId === "hi")).toBe(true);
    expect(b2.cues.some((c) => c.cueId === "hi")).toBe(true);
  });

  test("v0.14.0 adversarial regressions (#1..#13): live AudioContext random/switch/warm/loops/ramps/volume/pending, C1 limiter, recorder setListener, 80deg & planet-up shadow snap, CPU premul 2D alpha & gamepad release", () => {
    // Minimal real-shape WebAudio context to test live SoundBank behavior without a browser!
    const startedBuffers = new Set<unknown>();
    const liveSources = new Set<object>();
    const totalStarted = { n: 0 };
    const convolvers: Array<{ normalize: boolean }> = [];
    const gainNodes: Array<{ readonly gain: ReturnType<typeof makeFakeAudioParam> }> = [];
    const listeners: Array<() => void> = [];
    const fakeCtx = {
      state: "running",
      currentTime: 0,
      sampleRate: 22050,
      destination: {},
      listener: { positionX: makeFakeAudioParam(0), positionY: makeFakeAudioParam(0), positionZ: makeFakeAudioParam(0), forwardX: makeFakeAudioParam(0), forwardY: makeFakeAudioParam(0), forwardZ: makeFakeAudioParam(-1) },
      addEventListener(_t: string, cb: () => void): void { listeners.push(cb); },
      resume(): Promise<void> { this.state = "running"; for (const cb of listeners) cb(); return Promise.resolve(); },
      close(): Promise<void> { return Promise.resolve(); },
      createGain() { const n = { gain: makeFakeAudioParam(1), connect(): void {}, disconnect(): void {} }; gainNodes.push(n); return n; },
      createBiquadFilter() { return { type: "lowpass", frequency: makeFakeAudioParam(20000), connect(): void {}, disconnect(): void {} }; },
      createDynamicsCompressor() { return { threshold: makeFakeAudioParam(0), knee: makeFakeAudioParam(0), ratio: makeFakeAudioParam(1), connect(): void {}, disconnect(): void {} }; },
      createStereoPanner() { return { pan: makeFakeAudioParam(0), connect(): void {}, disconnect(): void {} }; },
      createConvolver() { const c = { normalize: true, buffer: null, connect(): void {}, disconnect(): void {} }; convolvers.push(c); return c; },
      createBuffer(_ch: number, len: number, sr: number) {
        const data = new Float32Array(len);
        return { length: len, sampleRate: sr, data, copyToChannel(src: Float32Array): void { data.set(src.subarray(0, len)); } };
      },
      createBufferSource() {
        const ended: Array<() => void> = [];
        const holder: { buffer: unknown } = { buffer: null };
        const src = {
          get buffer(): unknown { return holder.buffer; },
          set buffer(v: unknown) { holder.buffer = v; },
          loop: false,
          playbackRate: makeFakeAudioParam(1),
          connect(): void {},
          addEventListener(_t: string, cb: () => void): void { ended.push(cb); },
          start(): void { totalStarted.n += 1; startedBuffers.add(holder.buffer); liveSources.add(src); },
          stop(): void { liveSources.delete(src); for (const cb of ended.splice(0)) cb(); },
        };
        return src;
      },
    };
    if (!isAudioCtx(fakeCtx)) throw new Error("unreachable");

    // #1 & #2: random container varies across buffers + warm() caches switch cases under exact keys!
    const rndBank = makeSoundBank(
      {
        rnd: {
          kind: "random",
          variants: [
            { layers: [{ osc: { wave: "sine", freqFrom: 200 }, duration: 0.05 }] },
            { layers: [{ osc: { wave: "sine", freqFrom: 400 }, duration: 0.05 }] },
            { layers: [{ osc: { wave: "sine", freqFrom: 800 }, duration: 0.05 }] },
          ],
        },
        sw: {
          kind: "switch",
          defaultVariant: "wood",
          cases: {
            stone: { layers: [{ osc: { wave: "sine", freqFrom: 120 }, duration: 0.05 }] },
            wood: { layers: [{ osc: { wave: "sine", freqFrom: 660 }, duration: 0.05 }] },
          },
        },
      },
      { context: fakeCtx, sampleRate: 22050, maxVoices: 4, snapshots: { pause: { buses: { music: 0.1, master: 0.5 }, lpfHz: 800 } } },
    );
    rndBank.warm();
    for (let i = 0; i < 25; i += 1) rndBank.play("rnd");
    expect(startedBuffers.size).toBeGreaterThanOrEqual(2); // #1: genuinely distinct buffers!
    expect(convolvers[0]?.normalize).toBe(false); // ConvolverNode auto-normalize disabled!

    // Verify #2: warmed switch default ("wood") plays 660Hz buffer, NOT "stone" 120Hz!
    startedBuffers.clear();
    rndBank.play("sw");
    const woodBuf = Array.from(startedBuffers)[0];
    startedBuffers.clear();
    rndBank.play("sw", { variant: "stone" });
    const stoneBuf = Array.from(startedBuffers)[0];
    expect(woodBuf).not.toBe(stoneBuf);

    // #3: 6 equal-priority loops on 4 voices do NOT thrash or leak sources!
    const loops = Array.from({ length: 6 }, () => rndBank.loop("sw"));
    const startsAfterSpawn = totalStarted.n;
    for (const h of loops) h.set({ gain: 0.5 });
    expect(totalStarted.n - startsAfterSpawn).toBe(0); // zero thrashing!
    for (const h of loops) h.stop(0);
    expect(liveSources.size).toBe(0); // zero leaked sources!

    // #4 & #5: setSnapshot cancels previous ramps + master gain preserved across mute -> unmute!
    rndBank.setBusGain("master", 0.25, 0);
    rndBank.setMuted(true);
    rndBank.setMuted(false);
    expect(gainNodes[0]?.gain.value).toBeCloseTo(0.25, 3);
    rndBank.setSnapshot("pause", 1.0);
    rndBank.setSnapshot(null, 0.15);
    expect(gainNodes[0]?.gain.cancelled).toBeGreaterThan(0);
    expect(gainNodes[0]?.gain.value).toBeCloseTo(0.25, 3);
    rndBank.dispose();

    // #7: suspended context pending replay does NOT duplicate onPlay or drop due to minGapSec!
    fakeCtx.state = "suspended";
    const onPlayLog: string[] = [];
    const suspBank = makeSoundBank(
      { ding: { layers: [{ osc: { wave: "sine", freqFrom: 440 }, duration: 0.05 }], minGapSec: 0.5 } },
      { context: fakeCtx, nowSec: () => 1.0, onPlay: (ev) => { onPlayLog.push(ev.id); } },
    );
    const beforeSuspStarts = totalStarted.n;
    suspBank.play("ding");
    void fakeCtx.resume();
    expect(onPlayLog).toEqual(["ding"]); // onPlay fired ONCE!
    expect(totalStarted.n).toBe(beforeSuspStarts + 1); // sound actually played on resume despite minGapSec!
    suspBank.dispose();

    // #9: C1-continuous soft-knee limiter has NO step crackle on a full-scale 100Hz sine!
    const loudSine = mixSoundTrackPcm(
      { s: { layers: [{ osc: { wave: "sine", freqFrom: 100 }, duration: 0.05, rise: 0, release: 0, gain: 1.2 }] } },
      [{ id: "s", atSec: 0, gain: 1.0 }],
      0.05,
      { sampleRate: 22050 },
    );
    const maxStep = { v: 0 };
    for (let i = 5; i < loudSine.left.length - 5; i += 1) {
      const d = Math.abs((loudSine.left[i] ?? 0) - (loudSine.left[i - 1] ?? 0));
      if (d > maxStep.v) maxStep.v = d;
    }
    expect(maxStep.v).toBeLessThan(0.05); // smooth C1 curve (was 0.19 crackle!)

    // #10: SoundRecorder records setListener -> sound at listener pos (1000,0,0) renders centered at full energy!
    const recL = makeSoundRecorder({ b: { layers: [{ osc: { wave: "sine", freqFrom: 300 }, duration: 0.08 }] } });
    recL.setListener({ x: 1000, y: 0, z: 0 }, { x: 0, y: 0, z: -1 });
    recL.play("b", { x: 1000, y: 0, z: 0 });
    recL.advance(0.1);
    const trL = recL.toTrack(22050);
    const mixedL = mixSoundTrackPcm(trL.defs, trL.events, 0.1, { sampleRate: 22050, ...(trL.listeners === undefined ? {} : { listeners: trL.listeners }) });
    expect(pcmEnergy(mixedL.left)).toBeCloseTo(pcmEnergy(mixedL.right), 3);
    expect(pcmEnergy(mixedL.left)).toBeGreaterThan(5);

    // #11: Shadow texel snapping matches Three.js shadow camera axes at BOTH 80deg Y-up AND planet up=+X!
    expect(measureShadowTexelDrift((80 * Math.PI) / 180, { x: 10, y: 0, z: 5 }, { x: 0, y: 1, z: 0 })).toBeLessThan(1e-4);
    expect(measureShadowTexelDrift((45 * Math.PI) / 180, { x: 100, y: 3, z: 2 }, { x: 1, y: 0, z: 0 })).toBeLessThan(1e-4);

    // #12: makeRgbaTexture2d CPU-premultiplies RGB by alpha & rejects oversized buffers!
    const tPremul = makeRgbaTexture2d(new Uint8Array([255, 0, 0, 64]), 1, 1);
    expect(tPremul.source.alphaMode).toBe("premultiplied-alpha");
    const resBytes = tPremul.source.resource;
    expect(resBytes instanceof Uint8Array && resBytes[0] === 64 && resBytes[3] === 64).toBe(true);
    tPremul.destroy(true);
    expect(() => makeRgbaTexture2d(new Uint8Array(16), 1, 1)).toThrow(RangeError);

    // #13: Gamepad unplug & clearKeys emit pressed:false for held buttons!
    const gpRouter = makeInputRouter({
      controller: controllerId(1),
      gamepad: { index: 0, buttons: [{ button: 0, actions: ["fire"] }] },
    });
    gpRouter.pollGamepad(simTick(0), { axes: [], buttons: [{ pressed: true }] });
    gpRouter.drain(() => {});
    gpRouter.pollGamepad(simTick(1), null); // unplugged!
    const released: boolean[] = [];
    gpRouter.drain((env) => { if (env.intent.kind === "discrete") released.push(env.intent.pressed); });
    expect(released).toEqual([false]);
  });
});
