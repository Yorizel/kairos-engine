import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defineClip, defineRig, retargetClip } from "kairos/client/anim";
import { encodeWav, inspectAudioPcm, renderSoundPcm, validateSoundDef, type SoundDef } from "kairos/client/sound";
import { measureClipJoints } from "kairos/testing/scene";
import { AnimationClip, Bone, Euler, Group, Quaternion, QuaternionKeyframeTrack, Vector3 } from "three/webgpu";
import { decodeImageToRgba } from "../src/cli/_dawn.ts";
import { renderSoundSpectrogramPng } from "../src/cli/_preview_sound.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { runPreviewDetailed } from "../src/cli/preview.ts";

describe("v0.18.1: Kairos Studio v0.2 DX Gaps (structured audio metrics, per-frame joints + rest-twist, rest-pose retarget + slerp defineClip, compare diff, spectrogram labels & validateSoundDef)", () => {
  test("1 & 4. doctor --audio --json returns structured metrics for EVERY sound (including clean ones) & preview --json returns metrics + numeric compare diff", async () => {
    const scratch = join(homedir(), ".cache", "ci-tmp", "kairos-engine", `v18_1_${String(process.pid)}`);
    mkdirSync(scratch, { recursive: true });
    try {
      const modPath = join(scratch, "studio_sfx.ts");
      writeFileSync(
        modPath,
        [
          "export const SOUNDS = {",
          '  cleanA: { layers: [{ osc: { wave: "sine", freqFrom: 220, freqTo: 65, pitchDecaySec: 0.03 }, duration: 0.16, gain: 0.55 }] },',
          '  cleanB: { layers: [{ osc: { wave: "triangle", freqFrom: 660 }, duration: 0.14, gain: 0.5 }] },',
          "};",
        ].join("\n"),
      );

      const doc = await runDoctor(modPath, { audio: true });
      expect(doc.ok).toBe(true);
      expect(doc.sounds?.length).toBe(2);
      for (const s of doc.sounds ?? []) {
        expect(s.ok).toBe(true);
        expect(s.issues).toEqual([]);
        expect(typeof s.metrics?.rmsDb).toBe("number");
        expect(typeof s.metrics?.peakDb).toBe("number");
        expect(typeof s.metrics?.crest).toBe("number");
        expect(typeof s.metrics?.dc).toBe("number");
        expect(typeof s.metrics?.durationSec).toBe("number");
        expect(typeof s.metrics?.bands.sub).toBe("number");
        expect(typeof s.metrics?.bands.high).toBe("number");
      }

      // Real CLI `--json` check for both `doctor --audio` & `preview --sound --compare`
      const cliMain = resolve(import.meta.dir, "../src/cli/main.ts");
      const docCli = spawnSync("bun", [cliMain, "doctor", modPath, "--audio", "--json"], { encoding: "utf8" });
      expect(docCli.status).toBe(0);
      const parsedDoc: { readonly sounds?: ReadonlyArray<{ readonly id: string; readonly metrics?: { readonly peakDb: number } }> } = JSON.parse(docCli.stdout.trim());
      expect(parsedDoc.sounds?.length).toBe(2);
      expect(typeof parsedDoc.sounds?.[0]?.metrics?.peakDb).toBe("number");

      const pngA = join(scratch, "a.png");
      const pngB = join(scratch, "b.png");
      const resA = await runPreviewDetailed({ file: modPath, sound: "cleanA", out: pngA });
      expect(typeof resA.metrics.rmsDb).toBe("number");
      expect(typeof resA.metrics.peakDb).toBe("number");

      const resB = await runPreviewDetailed({ file: modPath, sound: "cleanB", out: pngB, compare: pngA });
      expect(resB.compare?.before).toBe(pngA);
      expect((resB.compare?.rmsDiff ?? 0)).toBeGreaterThan(0.01);
      expect((resB.compare?.maxDiff ?? 0)).toBeGreaterThan(0.05);
      expect((resB.compare?.changedPct ?? 0)).toBeGreaterThan(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("2. measureClipJoints returns per-frame series & subtracts GLB rest-pose rotation from spinePelvisTwistRad", () => {
    // Build a GLB-style skeleton where spine has a 60 deg rotated rest pose relative to pelvis!
    const root = new Group();
    const pelvis = new Bone(); pelvis.name = "pelvis";
    const spine = new Bone(); spine.name = "spine";
    spine.position.set(0, 0.4, 0);
    spine.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 3); // 60 deg rest twist!
    const tip = new Bone(); tip.name = "blade_tip";
    tip.position.set(0, 0.5, 0.5);
    const foot = new Bone(); foot.name = "left_foot";
    foot.position.set(0, 0, 0);
    pelvis.add(spine, foot);
    spine.add(tip);
    root.add(pelvis);
    root.updateMatrixWorld(true);

    // Clip holds exact rest pose -> rest-compensated twist MUST be 0 (NOT 60 deg!)
    const restQ = spine.quaternion;
    const stillClip = new AnimationClip("still", 0.5, [
      new QuaternionKeyframeTrack("spine.quaternion", [0, 0.5], [restQ.x, restQ.y, restQ.z, restQ.w, restQ.x, restQ.y, restQ.z, restQ.w]),
    ]);
    const stillRep = measureClipJoints(root, stillClip, { frames: 6 });
    expect(stillRep.frames.length).toBe(6);
    expect(stillRep.maxSpinePelvisTwistRad).toBeLessThan(1e-5);
    expect(stillRep.frames[0]?.sec).toBe(0);
    expect(stillRep.frames[5]?.sec).toBeCloseTo(0.5, 5);
    expect(stillRep.frames[0]?.tipPos?.length).toBe(3);
    expect(typeof stillRep.frames[0]?.footMinY).toBe("number");

    // Rotate spine +30 deg from rest -> twist reports exact 30 deg (pi/6)!
    const rot30 = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 6).multiply(restQ);
    const turnClip = new AnimationClip("turn30", 0.5, [
      new QuaternionKeyframeTrack("spine.quaternion", [0, 0.5], [restQ.x, restQ.y, restQ.z, restQ.w, rot30.x, rot30.y, rot30.z, rot30.w]),
    ]);
    const turnRep = measureClipJoints(root, turnClip, { frames: 6 });
    expect(turnRep.maxSpinePelvisTwistRad).toBeCloseTo(Math.PI / 6, 4);
    expect(turnRep.frames[5]?.spinePelvisTwistRad).toBeCloseTo(Math.PI / 6, 4);

    // MUST-FIX #2 regression: rigid pelvis 45 deg pitch with 60 deg spine rest MUST report 0 twist (NOT 7.8 deg)!
    const pitch45 = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 4);
    const rigidPitchClip = new AnimationClip("rigid_pitch", 0.4, [
      new QuaternionKeyframeTrack("pelvis.quaternion", [0, 0.4], [0, 0, 0, 1, pitch45.x, pitch45.y, pitch45.z, pitch45.w]),
    ]);
    expect(measureClipJoints(root, rigidPitchClip, { frames: 6 }).maxSpinePelvisTwistRad).toBeLessThan(1e-4);

    // +Z-up spine rest (rotated 90 deg around X) + 30 deg world-Y twist reports exact 30 deg (NOT 176 deg)!
    const zRoot = new Group();
    const zPel = new Bone(); zPel.name = "pelvis";
    const zSp = new Bone(); zSp.name = "spine";
    zSp.quaternion.setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2);
    zPel.add(zSp); zRoot.add(zPel); zRoot.updateMatrixWorld(true);
    const zRest = zSp.quaternion.clone();
    const zTurn = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 6).multiply(zRest);
    const zClip = new AnimationClip("z_turn", 0.4, [
      new QuaternionKeyframeTrack("spine.quaternion", [0, 0.4], [zRest.x, zRest.y, zRest.z, zRest.w, zTurn.x, zTurn.y, zTurn.z, zTurn.w]),
    ]);
    expect(measureClipJoints(zRoot, zClip, { frames: 6 }).maxSpinePelvisTwistRad).toBeCloseTo(Math.PI / 6, 4);
  });

  test("3. retargetClip rest-pose delta (sourceRig/targetRig transfers world rotation identically across differing bind poses) & defineClip quaternion slerp", () => {
    // Source rig: arm rest rotated +90 deg around Z; Target rig: arm rest at identity!
    const srcRoot = new Group();
    const srcArm = new Bone(); srcArm.name = "arm";
    srcArm.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2);
    srcRoot.add(srcArm);

    const dstRoot = new Group();
    const dstArm = new Bone(); dstArm.name = "arm";
    dstRoot.add(dstArm);

    // Source clip rotates arm +90 deg around WORLD Y from its rest pose!
    const worldRotY90 = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2);
    const srcKey0 = srcArm.quaternion.clone();
    const srcKey1 = worldRotY90.clone().multiply(srcKey0);
    const srcClip = new AnimationClip("swing", 0.5, [
      new QuaternionKeyframeTrack("arm.quaternion", [0, 0.5], [srcKey0.x, srcKey0.y, srcKey0.z, srcKey0.w, srcKey1.x, srcKey1.y, srcKey1.z, srcKey1.w]),
    ]);

    const ret = retargetClip(srcClip, { sourceRig: srcRoot, targetRig: dstRoot, targetBones: ["arm"] });
    const vals = ret.tracks[0]?.values;
    const dstQ0 = new Quaternion(vals?.[0] ?? 0, vals?.[1] ?? 0, vals?.[2] ?? 0, vals?.[3] ?? 1);
    const dstQ1 = new Quaternion(vals?.[4] ?? 0, vals?.[5] ?? 0, vals?.[6] ?? 0, vals?.[7] ?? 1);
    // At t=0 target stays at its OWN identity rest pose; at t=0.5 target has exact +90 deg world Y rotation!
    expect(dstQ0.angleTo(new Quaternion())).toBeLessThan(1e-3);
    expect(dstQ1.angleTo(worldRotY90)).toBeLessThan(1e-3);
    // Placing targetRig under a rotated scene parent MUST NOT shift retarget result + half-pair throws RangeError!
    const sceneParent = new Group();
    sceneParent.rotation.y = Math.PI / 2;
    sceneParent.add(dstRoot);
    const retParented = retargetClip(srcClip, { sourceRig: srcRoot, targetRig: dstRoot, targetBones: ["arm"] });
    const pVals = retParented.tracks[0]?.values;
    expect(new Quaternion(pVals?.[4] ?? 0, pVals?.[5] ?? 0, pVals?.[6] ?? 0, pVals?.[7] ?? 1).angleTo(worldRotY90)).toBeLessThan(1e-3);
    expect(() => retargetClip(srcClip, { sourceRig: srcRoot })).toThrow(RangeError);

    // MUST-FIX #1 regression: >180 deg spins (270 deg & 360 deg) sweep forward through +135/+180 (NEVER reverse or vanish!)
    const rig = defineRig({
      surfaces: { s: { color: 0x8899aa } },
      root: { name: "hips", parts: [{ shape: "box", surface: "s", size: [0.3, 0.3, 0.3] }] },
    });
    const spin270 = defineClip(rig, "spin270", {
      duration: 0.4,
      joints: { hips: [{ at: 0, rot: [0, 0, 0] }, { at: 0.4, rot: [0, 270, 0], ease: "linear" }] },
    });
    const tr270 = spin270.tracks[0];
    const m270 = Math.floor((tr270?.times.length ?? 2) / 2);
    const q270Mid = new Quaternion(tr270?.values[m270 * 4] ?? 0, tr270?.values[m270 * 4 + 1] ?? 0, tr270?.values[m270 * 4 + 2] ?? 0, tr270?.values[m270 * 4 + 3] ?? 1);
    const expected135 = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (135 * Math.PI) / 180);
    expect(q270Mid.angleTo(expected135)).toBeLessThan(0.05);

    const spin360 = defineClip(rig, "spin360", {
      duration: 0.4,
      joints: { hips: [{ at: 0, rot: [0, 0, 0] }, { at: 0.4, rot: [0, 360, 0], ease: "linear" }] },
    });
    const tr360 = spin360.tracks[0];
    const m360 = Math.floor((tr360?.times.length ?? 2) / 2);
    const q360Mid = new Quaternion(tr360?.values[m360 * 4] ?? 0, tr360?.values[m360 * 4 + 1] ?? 0, tr360?.values[m360 * 4 + 2] ?? 0, tr360?.values[m360 * 4 + 3] ?? 1);
    expect(q360Mid.angleTo(new Quaternion())).toBeGreaterThan(2.9); // passes through 180 deg!

    // defineClip uses smooth quaternion slerp across multi-axis gimbal-prone rotations (<= 180 deg)!
    const gimbalClip = defineClip(rig, "gimbal", {
      duration: 0.4,
      joints: {
        hips: [
          { at: 0, rot: [88, 0, 0] },
          { at: 0.4, rot: [88, 90, 45], ease: "out" },
        ],
      },
    });
    const tr = gimbalClip.tracks[0];
    expect(tr instanceof QuaternionKeyframeTrack).toBe(true);
    const qStart = new Quaternion().setFromEuler(new Euler((88 * Math.PI) / 180, 0, 0, "YXZ"));
    const qEnd = new Quaternion().setFromEuler(new Euler((88 * Math.PI) / 180, (90 * Math.PI) / 180, (45 * Math.PI) / 180, "YXZ"));
    if (qStart.dot(qEnd) < 0) qEnd.set(-qEnd.x, -qEnd.y, -qEnd.z, -qEnd.w);
    const midIdx = Math.floor((tr?.times.length ?? 2) / 2);
    const qMid = new Quaternion(tr?.values[midIdx * 4] ?? 0, tr?.values[midIdx * 4 + 1] ?? 0, tr?.values[midIdx * 4 + 2] ?? 0, tr?.values[midIdx * 4 + 3] ?? 1);
    const expectedMid = new Quaternion().slerpQuaternions(qStart, qEnd, 1 - (1 - midIdx / 16) ** 3);
    expect(qMid.angleTo(expectedMid)).toBeLessThan(1e-5);
  });

  test("5 & 6. Spectrogram PNG draws legible band/dB labels, validateSoundDef validates recipes & encodeWav/inspectAudioPcm never mask >= -0.1 dBFS clipping", async () => {
    // validateSoundDef accepts valid nested recipes & rejects invalid ones clearly
    const validDef: SoundDef = {
      kind: "random",
      variants: [{ kind: "layer", parts: [{ layers: [{ osc: { wave: "sine", freqFrom: 220 }, duration: 0.1 }] }, { url: "/sounds/hit.wav" }] }],
    };
    expect(() => { validateSoundDef(validDef); }).not.toThrow();
    expect(() => { validateSoundDef({ kind: "random", variants: [] }); }).toThrow(/at least one variant/u);
    expect(() => { validateSoundDef({ kind: "switch", defaultVariant: "missing", cases: { a: { url: "/a.wav" } } }); }).toThrow(/defaultVariant/u);
    expect(() => { validateSoundDef({ url: "   " }); }).toThrow(/non-empty url/u);
    expect(() => { validateSoundDef({ layers: [{ duration: 0.1 }] }); }).toThrow(/requires osc, noise, modal, or karplus/u);
    // MUST-FIX #6: airtight RangeError (never raw TypeError!) on null, {}, bad wave/bus/kind, NaN priority, missing freqFrom & undefined variant!
    expect(() => { validateSoundDef(null); }).toThrow(RangeError);
    expect(() => { validateSoundDef({}); }).toThrow(RangeError);
    expect(() => { validateSoundDef({ kind: "bogus" }); }).toThrow(RangeError);
    expect(() => { validateSoundDef({ bus: "wrong", url: "/a.wav" }); }).toThrow(RangeError);
    expect(() => { validateSoundDef({ priority: Number.NaN, url: "/a.wav" }); }).toThrow(RangeError);
    expect(() => { validateSoundDef({ kind: "random", variants: [undefined] }); }).toThrow(RangeError);
    expect(() => { validateSoundDef({ layers: [{ osc: { wave: "sine" }, duration: 0.1 }] }); }).toThrow(RangeError);
    expect(() => { validateSoundDef({ layers: [{ osc: { wave: "bogus", freqFrom: 220 }, duration: 0.1 }] }); }).toThrow(RangeError);

    // Spectrogram PNG renders crisp bright pixels inside the label area (`0DB`, `SUB`/`LOW`/`MID`/`HIGH`)!
    const pcm = renderSoundPcm({ layers: [{ osc: { wave: "sine", freqFrom: 300 }, duration: 0.1, gain: 0.5 }] }, 22_050, 1);
    const png = renderSoundSpectrogramPng(pcm, 22_050);
    const dec = await decodeImageToRgba(png);
    // Check top-left waveform `0DB` label region (x=28..52, y=28..38) has bright text pixels!
    const bright = { n: 0 };
    for (let y = 28; y < 38; y += 1) {
      for (let x = 28; x < 52; x += 1) {
        const o = (y * dec.width + x) * 4;
        if ((dec.data[o] ?? 0) > 180) bright.n += 1;
      }
    }
    expect(bright.n).toBeGreaterThan(15);

    // #6: Single sample >= -0.1 dBFS (~0.989) triggers `clipping` in inspectAudioPcm & WAV audit, and encodeWav({ throwOnClip: true }) refuses >1.0!
    const nearClip = new Float32Array(2048);
    for (let i = 0; i < nearClip.length; i += 1) nearClip[i] = Math.sin((2 * Math.PI * 300 * i) / 22_050) * 0.4;
    nearClip[100] = 0.992; // -0.07 dBFS (>= -0.1 dBFS!)
    expect(inspectAudioPcm(nearClip, 22_050).issues).toContain("clipping");

    const over = new Float32Array([0.1, 1.25, -0.1]);
    expect(() => encodeWav(over, 22_050, { throwOnClip: true })).toThrow(/clipped/u);
    // Default encodeWav remains backward-compatible and encodes cleanly while preserving 0 dBFS peak for doctor --audio to catch!
    const wavBytes = encodeWav(nearClip, 22_050);
    const scratch = join(homedir(), ".cache", "ci-tmp", "kairos-engine", `v18_1_wav_${String(process.pid)}`);
    mkdirSync(scratch, { recursive: true });
    try {
      const wavPath = join(scratch, "peak.wav");
      writeFileSync(wavPath, wavBytes);
      const doc = await runDoctor(wavPath, { audio: true });
      expect(doc.ok).toBe(false);
      expect(doc.issues.some((x) => x.code === "clipping")).toBe(true);

      // MUST-FIX #3, #4 & #5: 48 kHz mono clipped WAV used as `{ url, gain: 0.5 }` AND invalid recipes (`layers: []`, `variants: []`) caught by doctor!
      const clip48 = new Float32Array(4800);
      for (let i = 0; i < clip48.length; i += 1) clip48[i] = Math.sin((2 * Math.PI * 300 * i) / 48_000) > 0 ? 1.0 : -1.0;
      writeFileSync(join(scratch, "clip48.wav"), encodeWav(clip48, 48_000));
      const badMod = join(scratch, "bad_recipes.ts");
      writeFileSync(
        badMod,
        [
          "export const SOUNDS = {",
          '  attenuatedClip: { url: "./clip48.wav", gain: 0.5 },',
          '  emptyRand: { kind: "random", variants: [] },',
          "  emptyLayers: { layers: [] },",
          "};",
        ].join("\n"),
      );
      const badDoc = await runDoctor(badMod, { audio: true });
      expect(badDoc.ok).toBe(false);
      expect(badDoc.issues.some((x) => x.object === "attenuatedClip" && x.code === "clipping")).toBe(true);
      expect(badDoc.issues.some((x) => x.object === "emptyRand" && x.code === "invalid_def")).toBe(true);
      expect(badDoc.issues.some((x) => x.object === "emptyLayers" && x.code === "invalid_def")).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
