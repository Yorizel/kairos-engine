import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  bladeSmear,
  defineClip,
  defineRig,
  makeInertializer,
  makeSpringChain,
  makeTwoBoneIk,
  retargetClip,
  sampleClipRootPath,
  solveTwoBoneIk,
} from "kairos/client/anim";
import { createSlashFlowTexture, makeSlashMesh, strikeWindow } from "kairos/client/slash";
import { makeVfx, type VfxOp } from "kairos/client/vfx";
import { measureClipJoints } from "kairos/testing/scene";
import { AnimationClip, Bone, Group, InstancedMesh, PerspectiveCamera, Quaternion, Scene, Vector3, VectorKeyframeTrack } from "three/webgpu";
import { decodeImageToRgba } from "../src/cli/_dawn.ts";
import { runPreviewDetailed } from "../src/cli/preview.ts";
import { startWebDev } from "../src/cli/web.ts";

describe("v0.18.0: AAA Animation Solvers, Mocap Retarget/RootPath, TSL Slash 32x4, measureClipJoints, --compare, --json, dev --entry & vfx.reset/resetRng", () => {
  test("1. solveTwoBoneIk (< 2e-8 m precision, NaN guard) & makeTwoBoneIk (+X/+Z rest axes, 2x parent scale, overhead continuity & release() on constant track)", () => {
    // Analytic 2-bone IK precision & NaN rejection
    const root = new Vector3(0, 1.4, 0);
    const target = new Vector3(0.42, 0.95, 0.31);
    const pole = new Vector3(0, 1.1, 1.2);
    const sol = solveTwoBoneIk({ root, target, pole, upper: 0.48, lower: 0.46 });
    expect(Math.abs(sol.joint.distanceTo(root) - 0.48)).toBeLessThan(2e-8);
    expect(Math.abs(sol.end.distanceTo(sol.joint) - 0.46)).toBeLessThan(2e-8);
    expect(sol.end.distanceTo(target)).toBeLessThan(2e-8);
    expect(() => solveTwoBoneIk({ root, target: new Vector3(Number.NaN, 0, 0), pole, upper: 0.5, lower: 0.5 })).toThrow(RangeError);

    // makeTwoBoneIk on +X and +Z rest bones AND 2x scaled parent!
    const cases: ReadonlyArray<readonly [Vector3, number]> = [
      [new Vector3(0.5, 0, 0), 1],
      [new Vector3(0, 0, 0.5), 1],
      [new Vector3(0, -0.5, 0), 2],
    ];
    for (const [axisVec, scale] of cases) {
      const parent = new Group();
      parent.scale.setScalar(scale);
      const upper = new Bone();
      const lower = new Bone();
      lower.position.copy(axisVec);
      const tip = new Bone();
      tip.position.copy(axisVec);
      upper.add(lower);
      lower.add(tip);
      parent.add(upper);

      const ik = makeTwoBoneIk(upper, lower, tip);
      const initQ = upper.quaternion.clone();
      const goal = new Vector3(0.35 * scale, 0.45 * scale, 0.25 * scale);
      ik.solve(goal, new Vector3(0, 0, 1 * scale));
      const actualTip = tip.getWorldPosition(new Vector3());
      expect(actualTip.distanceTo(goal)).toBeLessThan(1e-4);

      // release() restores exact pre-IK animated quaternion even on constant tracks!
      ik.release();
      expect(upper.quaternion.angleTo(initQ)).toBeLessThan(1e-6);
    }

    // Overhead sweep continuity (no 2.8 rad flip!)
    const uO = new Bone(); const lO = new Bone(); const tO = new Bone();
    lO.position.set(0, -0.5, 0); tO.position.set(0, -0.5, 0);
    uO.add(lO); lO.add(tO);
    const ikO = makeTwoBoneIk(uO, lO, tO);
    ikO.solve(new Vector3(0, 0.8, 0.002), new Vector3(0, 0, 1));
    const qBefore = uO.quaternion.clone();
    ikO.solve(new Vector3(0, 0.8, -0.002), new Vector3(0, 0, 1));
    expect(uO.quaternion.angleTo(qBefore)).toBeLessThan(0.2);

    // MUST-FIX #1 & #2: Rolled GLB-style bone chain solved to its OWN pose has ZERO twist (< 1e-5 rad) & release() restores LAST animated pose!
    const rootG = new Group();
    rootG.rotation.set(0.2, 0.7, -0.15);
    const uRolled = new Bone();
    uRolled.rotation.set(0.4, 0.8, 0.25);
    const lRolled = new Bone();
    lRolled.position.set(0.1, -0.45, 0.05);
    lRolled.rotation.set(0.65, 1.57, -0.2); // 90 deg rolled lower bone!
    const tRolled = new Bone();
    tRolled.position.set(0, -0.42, 0.08);
    uRolled.add(lRolled); lRolled.add(tRolled); rootG.add(uRolled);
    rootG.updateMatrixWorld(true);

    const ikRolled = makeTwoBoneIk(uRolled, lRolled, tRolled);
    const origUW = uRolled.getWorldQuaternion(new Quaternion());
    const origLW = lRolled.getWorldQuaternion(new Quaternion());
    const ownTip = tRolled.getWorldPosition(new Vector3());
    const ownJoint = lRolled.getWorldPosition(new Vector3());
    ikRolled.solve(ownTip, ownJoint);
    expect(uRolled.getWorldQuaternion(new Quaternion()).angleTo(origUW)).toBeLessThan(1e-5);
    expect(lRolled.getWorldQuaternion(new Quaternion()).angleTo(origLW)).toBeLessThan(1e-5);

    // Simulate mixer advancing to a brand-new animated frame, then IK solve + release() -> MUST restore the NEW animated frame!
    const newAnimQ = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.9);
    uRolled.quaternion.copy(newAnimQ);
    ikRolled.solve(new Vector3(0.3, -0.3, 0.4), new Vector3(0, 0, 1));
    ikRolled.release();
    expect(uRolled.quaternion.angleTo(newAnimQ)).toBeLessThan(1e-6);

    // Near-straight flex sweep (+0.02 -> 0 -> -0.01 rad) with fixed goal & pole MUST NOT flip roll by ~180 deg!
    const uStr = new Bone();
    const lStr = new Bone();
    const tStr = new Bone();
    lStr.position.set(0, -0.5, 0);
    tStr.position.set(0, -0.5, 0);
    uStr.add(lStr); lStr.add(tStr);
    const ikStr = makeTwoBoneIk(uStr, lStr, tStr);
    const fixedGoal = new Vector3(0, -0.92, 0.15);
    const fixedPole = new Vector3(0, -0.5, 1.0);
    const prevSw: { q: Quaternion | undefined; maxJump: number } = { q: undefined, maxJump: 0 };
    for (let i = 0; i <= 20; i += 1) {
      const flex = 0.02 - (i / 20) * 0.03; // +0.02 -> -0.01 rad across 0!
      uStr.quaternion.identity();
      lStr.quaternion.setFromAxisAngle(new Vector3(1, 0, 0), flex);
      ikStr.solve(fixedGoal, fixedPole);
      const curQ = uStr.quaternion.clone();
      if (prevSw.q !== undefined) prevSw.maxJump = Math.max(prevSw.maxJump, curQ.angleTo(prevSw.q));
      prevSw.q = curQ;
    }
    expect(prevSw.maxJump).toBeLessThan(0.15); // zero 180-deg roll flip!
  });

  test("2. makeSpringChain (hitstop freeze dt=0, capsule bound, shiftOrigin), makeInertializer (no velocity double-count) & bladeSmear", () => {
    const chain = makeSpringChain({ count: 4, length: 0.2, frequencyHz: 6, damping: 0.65, gravity: 9.8 });
    const origin = new Vector3(0, 1.2, 0);
    const dir = new Vector3(0, -1, 0);
    const cap = { a: new Vector3(0, 0.4, 0), b: new Vector3(0, 1.0, 0), radius: 0.18 };
    chain.reset(origin, dir, origin);
    for (let i = 0; i < 30; i += 1) chain.step(new Vector3(0.05, 1.2, 0), dir, 1 / 60, origin, [cap]);

    // dt === 0 freezes cleanly!
    const frozen = chain.points.map((p) => p.clone());
    chain.step(new Vector3(0.2, 1.2, 0), dir, 0, origin, [cap]);
    for (let i = 0; i < frozen.length; i += 1) expect(chain.points[i]?.distanceTo(frozen[i] ?? new Vector3())).toBe(0);

    // shiftOrigin translates entire history cleanly without whipping on resume!
    chain.shiftOrigin(100, 0, -50);
    expect(chain.points[0]?.x ?? 0).toBeGreaterThan(99);
    const shifted = chain.points[0]?.clone() ?? new Vector3();
    chain.step(new Vector3(100.05, 1.2, -50), dir, 1 / 60, new Vector3(100, 1.2, -50));
    expect((chain.points[0]?.distanceTo(shifted) ?? 99)).toBeLessThan(0.25);

    // MUST-FIX #4: reset(origin, dir) WITHOUT center followed by step(..., center=(50,1,0)) does NOT fling the chain!
    const cNoCenter = makeSpringChain({ count: 3, length: 0.2, frequencyHz: 6, damping: 0.7, gravity: 9.8 });
    cNoCenter.reset(new Vector3(50, 1.2, 0), new Vector3(0, -1, 0));
    cNoCenter.step(new Vector3(50, 1.2, 0), new Vector3(0, -1, 0), 1 / 60, new Vector3(50, 1.0, 0));
    expect(Math.abs((cNoCenter.points[0]?.x ?? 0) - 50)).toBeLessThan(0.05);

    // MUST-FIX #3: Inertializer is exact C1 continuous (0 mm error when only eventKey changes on continuous target!)
    const inerCont = makeInertializer(20);
    const dt = 1 / 60;
    for (let i = 0; i < 10; i += 1) inerCont.step(new Vector3(i * dt * 2, 0, 0), 0, dt);
    const expectedPos = new Vector3(10 * dt * 2, 0, 0);
    const onSwitch = inerCont.step(expectedPos, 1, dt);
    expect(onSwitch.distanceTo(expectedPos)).toBeLessThan(1e-6);

    // Switching target with offset NEVER double-counts velocity!
    const iner = makeInertializer(20);
    const prev = { v: new Vector3() };
    for (let i = 0; i < 10; i += 1) prev.v = iner.step(new Vector3(i * dt * 2, 0, 0), 0, dt).clone();
    const maxSpeed = { v: 0 };
    for (let i = 10; i < 35; i += 1) {
      const next = iner.step(new Vector3(i * dt * 2 + 0.15, 0, 0), 1, dt);
      const spd = next.distanceTo(prev.v) / dt;
      if (spd > maxSpeed.v) maxSpeed.v = spd;
      prev.v.copy(next);
    }
    expect(maxSpeed.v).toBeLessThan(3.5);

    // MUST-FIX #5: bladeSmear has fog:false so additive smear never washes out to grey in foggy scenes!
    const sm = bladeSmear({ arcRad: 0.7, inner: 0.2, outer: 1.2, color: 0x00eaff });
    expect(sm.geometry.getAttribute("position").count).toBe(34);
    expect(sm.material.forceSinglePass).toBe(true);
    expect(sm.material.fog).toBe(false);
    sm.geometry.dispose();
    sm.material.dispose();
  });

  test("3. retargetClip (boneMap + prefix normalization + stripRootXZ + hipScale) & sampleClipRootPath (extras.path + rootBone.position)", () => {
    const srcClip = new AnimationClip("walk_mocap", 1.0, [
      new VectorKeyframeTrack("mixamorig:Hips.position", [0, 0.5, 1.0], [0, 1.0, 0, 0.5, 1.1, 1.0, 1.0, 1.0, 2.0]),
      new VectorKeyframeTrack("DEF-spine.position", [0, 1.0], [0, 0.2, 0, 0, 0.2, 0]),
      new VectorKeyframeTrack("orphan_extra.position", [0, 1.0], [0, 0, 0, 0, 0, 0]),
    ]);
    srcClip.userData = { path: [{ t: 0, x: 0, z: 0, yaw: 0 }, { t: 0.5, x: 0.5, z: 1.0, yaw: 0.2 }, { t: 1.0, x: 1.0, z: 2.0, yaw: 0.4 }] };

    const ret = retargetClip(srcClip, {
      boneMap: { "mixamorig:Hips": "pelvis" },
      targetBones: ["pelvis", "spine"],
      rootBone: "pelvis",
      stripRootXZ: true,
      hipScale: 0.9,
    });
    expect(ret.tracks.map((t) => t.name)).toEqual(["pelvis.position", "spine.position"]); // orphan pruned!
    const pelvisVals = ret.tracks[0]?.values;
    // XZ stripped to initial 0, vertical Y bounce preserved & scaled by 0.9!
    expect(pelvisVals?.[3]).toBe(0);
    expect(pelvisVals?.[4]).toBeCloseTo(1.1 * 0.9, 5);
    expect(pelvisVals?.[5]).toBe(0);
    // Source clip untouched!
    expect(srcClip.tracks[0]?.values[3]).toBe(0.5);

    const path = sampleClipRootPath(ret);
    expect(path.totalDx).toBeCloseTo(1.0 * 0.9, 5); // hipScale also scales userData.path!
    expect(path.totalDz).toBeCloseTo(2.0 * 0.9, 5);
    const mid = path.sample(0.25);
    expect(mid.x).toBeCloseTo(0.25 * 0.9, 5);
    expect(mid.z).toBeCloseTo(0.5 * 0.9, 5);
    const d = path.delta(0.25, 0.75);
    expect(d.x).toBeCloseTo(0.5 * 0.9, 5);
    expect(d.z).toBeCloseTo(1.0 * 0.9, 5);
    // Loop wraparound delta moves forward cleanly instead of pulling backward!
    const wrapped = path.delta(0.9, 0.1, undefined, true);
    expect(wrapped.z).toBeGreaterThan(0);

    // MUST-FIX #7: Duplicate normalized bones (DEF-hips + ORG-hips) deduplicate to 1 track, duplicate boneMap target throws, stripRootXZ without rootBone throws!
    const dupClip = new AnimationClip("dup", 0.5, [
      new VectorKeyframeTrack("DEF-hips.position", [0, 0.5], [0, 1, 0, 0, 1, 0]),
      new VectorKeyframeTrack("ORG-hips.position", [0, 0.5], [0, 3, 0, 0, 3, 0]),
    ]);
    const deduped = retargetClip(dupClip, { targetBones: ["hips"] });
    expect(deduped.tracks.length).toBe(1);
    expect(deduped.tracks[0]?.values[1]).toBe(1);
    expect(() => retargetClip(dupClip, { boneMap: { "DEF-hips": "pelvis", "ORG-hips": "pelvis" } })).toThrow(/Duplicate boneMap/u);
    expect(() => retargetClip(dupClip, { stripRootXZ: true })).toThrow(/rootBone/u);
  });

  test("4. kairos/client/slash: 32x4 (165 verts / 256 tris), starts visible for warm, strikeWindow timing & contains() active sector", () => {
    const flow = createSlashFlowTexture(64);
    const slash = makeSlashMesh({ arcRad: 4.65, inner: 0.24, outer: 1.29, thickness: 0.09, tilt: 0.18 }, flow);
    expect(slash.mesh.geometry.getAttribute("position").count).toBe(165);
    expect((slash.mesh.geometry.getIndex()?.count ?? 0) / 3).toBe(256);
    expect(slash.mesh.visible).toBe(true); // visible at boot so kr.warm compiles pipeline!
    expect(slash.contains(new Vector3(0, 0.8, 0))).toBe(false); // inactive before sample!

    const w0 = strikeWindow(0);
    expect(w0.active).toBe(true);
    expect(w0.visible).toBe(true);
    expect(w0.phase).toBeCloseTo(3 / 8, 5);
    expect(() => strikeWindow(0, { lead: 2, active: 1, decay: 0 })).toThrow(RangeError);

    slash.sample({ edge: 0x9a130d, body: 0xff3400, hot: 0xffd800 }, 0);
    slash.mesh.updateMatrixWorld(true);
    expect(slash.contains(new Vector3(0, 0.8, 0))).toBe(true);
    expect(slash.contains(new Vector3(0, 3.0, 0))).toBe(false); // outside outer radius!
    slash.sample({ edge: 0x9a130d, body: 0xff3400, hot: 0xffd800 }, 10);
    expect(slash.mesh.visible).toBe(false);
    expect(slash.contains(new Vector3(0, 0.8, 0))).toBe(false);
    slash.dispose();
    flow.dispose();
  });

  test("5. measureClipJoints (joint ranges, spine-pelvis twist, tip arc, foot Y, loop closure) & vfx.reset/resetRng determinism across warm()", async () => {
    const rig = defineRig({
      surfaces: { body: { color: 0x667788 } },
      root: {
        name: "pelvis",
        at: [0, 0.9, 0],
        children: [
          {
            name: "spine",
            at: [0, 0.3, 0],
            children: [{ name: "blade_tip", at: [0, 0.4, 0.8], parts: [{ shape: "box", surface: "body", size: [0.1, 0.1, 0.1] }] }],
          },
          { name: "left_foot", at: [-0.15, -0.9, 0], parts: [{ shape: "box", surface: "body", size: [0.1, 0.1, 0.1] }] },
        ],
      },
    });
    const clip = defineClip(rig, "twist_step", {
      duration: 0.6,
      joints: {
        pelvis: [{ at: 0, rot: [0, 0, 0] }, { at: 0.3, rot: [0, -20, 0] }, { at: 0.6, rot: [0, 0, 0] }],
        spine: [{ at: 0, rot: [0, 0, 0] }, { at: 0.3, rot: [0, 45, 0] }, { at: 0.6, rot: [0, 0, 0] }],
        left_foot: [{ at: 0, pos: [0, 0, 0] }, { at: 0.3, pos: [0, 0.25, 0] }, { at: 0.6, pos: [0, 0, 0] }],
      },
    });
    const root = rig.instantiate([clip]);
    const rep = measureClipJoints(root, clip, { frames: 25 });
    expect(rep.joints.spine?.spanRad ?? 0).toBeGreaterThan(0.7); // ~45 deg
    expect(rep.maxSpinePelvisTwistRad).toBeGreaterThan(0.7);
    expect(rep.tipArcLength).toBeGreaterThan(0.5);
    expect(rep.minFootY).toBeCloseTo(0, 3);
    expect(rep.maxFootY).toBeCloseTo(0.25, 2);
    expect(rep.seamDist).toBeLessThan(1e-5);
    expect(rep.seamAngleRad).toBeLessThan(1e-5);

    // MUST-FIX #6: Open clip ending 90 deg & +0.5m away MUST report real non-zero seamDist/seamAngleRad & exact final maxFootY!
    const openClip = defineClip(rig, "open_strike", {
      duration: 0.5,
      joints: {
        spine: [{ at: 0, rot: [0, 0, 0] }, { at: 0.5, rot: [0, 90, 0], ease: "linear" }],
        left_foot: [{ at: 0, pos: [0, 0, 0] }, { at: 0.5, pos: [0, 0.5, 0], ease: "linear" }],
      },
    });
    const openRep = measureClipJoints(root, openClip, { frames: 11 });
    expect(openRep.maxFootY).toBeCloseTo(0.5, 4);
    expect(openRep.seamDist).toBeGreaterThan(0.45);
    expect(openRep.seamAngleRad).toBeGreaterThan(1.4);
    expect(openRep.maxAngleDeltaRad).toBeCloseTo(Math.PI / 20, 3); // exact 9 deg/step, zero LoopRepeat wrap spike!

    // vfx.reset(seed) & vfx.resetRng(seed): identical particle matrices before & after warm()!
    const scene = new Scene();
    const cam = new PerspectiveCamera();
    const vfx = makeVfx({ scene, seed: 42 });
    const burst: ReadonlyArray<VfxOp> = [{ kind: "burst", count: 6, speed: 3, life: 0.2, size: [0.2, 0.1], color: 0xffaa00 }];
    vfx.play(burst, { x: 0, y: 0, z: 0 });
    vfx.step(0.05, cam);
    const meshA = scene.children.find((c): c is InstancedMesh => c instanceof InstancedMesh);
    const snapA = Array.from(meshA?.instanceMatrix.array ?? []);

    await vfx.warm({}, scene, cam, [[{ kind: "burst", count: 1, speed: 1, life: 0.1, size: [0.1, 0.1], color: 0x00ffff, tex: "spark" }]]);
    vfx.reset(42);
    vfx.play(burst, { x: 0, y: 0, z: 0 });
    vfx.step(0.05, cam);
    const snapB = Array.from(meshA?.instanceMatrix.array ?? []);
    expect(snapB).toEqual(snapA);
    vfx.resetRng(99);
    vfx.dispose();
  });

  test("6. CLI Studio Gaps: `--compare` BEFORE|AFTER (including compare===out), `--json` with noisy console.log, and `dev --entry` isolated preview", async () => {
    const scratch = join(homedir(), ".cache", "ci-tmp", "kairos-engine", `v18_cli_${String(process.pid)}`);
    mkdirSync(scratch, { recursive: true });
    try {
      const sfxMod = join(scratch, "noisy_sfx.ts");
      writeFileSync(
        sfxMod,
        [
          'console.log("NOISY_USER_MODULE_LOG_MUST_NOT_POLLUTE_JSON");',
          'console.dir({ noisyDir: true });',
          'export const SOUNDS = { hit: { layers: [{ osc: { wave: "sine", freqFrom: 240, freqTo: 60, pitchDecaySec: 0.03 }, duration: 0.15, gain: 0.6 }] } };',
        ].join("\n"),
      );
      const pngPath = join(scratch, "sound.png");
      await runPreviewDetailed({ file: sfxMod, sound: "hit", out: pngPath });
      const beforeDec = await decodeImageToRgba(new Uint8Array(readFileSync(pngPath)));
      // --compare === --out reads BEFORE first, composites BEFORE | AFTER (width = 2*W + 4)!
      const cmp = await runPreviewDetailed({ file: sfxMod, sound: "hit", out: pngPath, compare: pngPath });
      expect(cmp.compare?.before).toBe(pngPath);
      expect(cmp.compare?.rmsDiff).toBe(0);
      expect(cmp.compare?.changedPct).toBe(0);
      const afterDec = await decodeImageToRgba(new Uint8Array(readFileSync(pngPath)));
      expect(afterDec.width).toBe(beforeDec.width * 2 + 4);
      expect(afterDec.height).toBe(beforeDec.height);

      // `--json` on `doctor --audio` and `preview --sound` outputs pure valid JSON even with user console.log!
      const cliMain = resolve(import.meta.dir, "../src/cli/main.ts");
      const docRes = spawnSync("bun", [cliMain, "doctor", sfxMod, "--audio", "--json"], { encoding: "utf8" });
      expect(docRes.status).toBe(0);
      const docJson: unknown = JSON.parse(docRes.stdout.trim());
      expect(typeof docJson === "object" && docJson !== null && "ok" in docJson && docJson.ok === true).toBe(true);
      expect(docRes.stderr).toContain("NOISY_USER_MODULE_LOG_MUST_NOT_POLLUTE_JSON");

      const prevRes = spawnSync("bun", [cliMain, "preview", sfxMod, "--sound", "hit", "--out", join(scratch, "j.png"), "--json"], { encoding: "utf8" });
      expect(prevRes.status).toBe(0);
      const prevJson: unknown = JSON.parse(prevRes.stdout.trim());
      expect(typeof prevJson === "object" && prevJson !== null && "mode" in prevJson && prevJson.mode === "sound").toBe(true);

      // `dev --entry` serves virtual HTML + `/@kairos-entry` bypassing disk `index.html` without needing kairos.config.ts!
      writeFileSync(join(scratch, "index.html"), "<html><body>DISK_HTML_SHOULD_BE_BYPASSED</body></html>");
      const isoFile = join(scratch, "iso_model.ts");
      writeFileSync(isoFile, "export const marker = 1;\n");
      // Missing --entry file throws immediately instead of printing "dev running"!
      await expect(
        startWebDev(scratch, { title: "Missing", entry: "nope.ts", outDir: "dist", port: 0, lang: "en" }, { isolatedEntry: "does_not_exist.ts" }),
      ).rejects.toThrow(/not found/u);

      const srv = await startWebDev(
        scratch,
        { title: "Isolated", entry: isoFile, outDir: "dist", port: 0, lang: "en" },
        { isolatedEntry: isoFile },
      );
      try {
        const htmlResp = await fetch(srv.url);
        const htmlText = await htmlResp.text();
        expect(htmlText).toContain("/@kairos-entry");
        expect(htmlText).not.toContain("DISK_HTML_SHOULD_BE_BYPASSED");
        const entryResp = await fetch(`${srv.url}@kairos-entry`);
        const entryText = await entryResp.text();
        expect(entryText).toContain("mountPreviewEntry");
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
