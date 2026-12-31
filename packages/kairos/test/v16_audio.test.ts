import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { encodeWav, inspectAudioPcm, mixSoundTrackPcm, renderSoundPcm, runFdnReverb, type LayeredSoundDef, type SoundDef } from "kairos/client/sound";
import { runDoctor } from "../src/cli/doctor.ts";
import { runPreview } from "../src/cli/preview.ts";

function rmsWindow(pcm: Float32Array, start: number, len: number): number {
  const acc = { s: 0 };
  const end = Math.min(pcm.length, start + len);
  for (let i = start; i < end; i += 1) {
    const v = pcm[i] ?? 0;
    acc.s += v * v;
  }
  return Math.sqrt(acc.s / Math.max(1, end - start));
}

function estimateZeroCrossFreq(pcm: Float32Array, start: number, len: number, sr: number): number {
  const end = Math.min(pcm.length, start + len);
  const cross = { n: 0 };
  for (let i = start + 1; i < end; i += 1) {
    const a = pcm[i - 1] ?? 0;
    const b = pcm[i] ?? 0;
    if ((a < 0 && b >= 0) || (a >= 0 && b < 0)) cross.n += 1;
  }
  return (cross.n * 0.5) / ((end - start) / sr);
}

describe("v0.16.1: Sound Engine v2.5 Studio DSP + Audio Eyes (inspectAudioPcm, kairos preview --sound & kairos doctor --audio)", () => {
  test("1. Exponential ADSR decay & release curves (smooth logarithmic tail instead of harsh linear drop)", () => {
    const sr = 24_000;
    const pcm = renderSoundPcm(
      { layers: [{ osc: { wave: "sine", freqFrom: 440 }, duration: 0.4, rise: 0, decay: 0, sustain: 1, release: 0.2, gain: 1 }] },
      sr,
      1,
    );
    const bodyRms = rmsWindow(pcm, Math.floor(sr * 0.05), Math.floor(sr * 0.1));
    const midRelRms = rmsWindow(pcm, Math.floor(sr * 0.29), Math.floor(sr * 0.02)); // halfway through release (t=0.30s)
    // Linear release would be ~0.50x bodyRms; exponential exp(-5*0.5) is ~0.08x bodyRms!
    expect(midRelRms / bodyRms).toBeLessThan(0.2);
    expect(midRelRms / bodyRms).toBeGreaterThan(0.02);
  });

  test("2. OscSourceSpec pitchDecaySec drops freqFrom -> freqTo quickly then sustains at freqTo (cinema sub-punch!)", () => {
    const sr = 24_000;
    const pcm = renderSoundPcm(
      { layers: [{ osc: { wave: "sine", freqFrom: 220, freqTo: 50, pitchDecaySec: 0.035 }, duration: 0.3, rise: 0, decay: 0, sustain: 1, release: 0, gain: 0.9 }] },
      sr,
      2,
    );
    const earlyHz = estimateZeroCrossFreq(pcm, 0, Math.floor(sr * 0.03), sr);
    const lateHz = estimateZeroCrossFreq(pcm, Math.floor(sr * 0.08), Math.floor(sr * 0.2), sr);
    expect(earlyHz).toBeGreaterThan(100);
    expect(lateHz).toBeGreaterThan(45);
    expect(lateHz).toBeLessThan(56); // sustained cleanly right at 50 Hz!
  });

  test("3. Physical modal: filtered exciter (exciteCutoffHz tames harsh highs) + mechanical tension pitchDrop/pitchDropSec", () => {
    const sr = 24_000;
    const dull = renderSoundPcm(
      { layers: [{ modal: { modes: [{ freq: 300, amp: 1, decaySec: 0.05 }], exciteNoise: 1.2, exciteCutoffHz: 600 }, duration: 0.06, rise: 0, sustain: 1, release: 0, gain: 1 }] },
      sr,
      5,
    );
    const bright = renderSoundPcm(
      { layers: [{ modal: { modes: [{ freq: 300, amp: 1, decaySec: 0.05 }], exciteNoise: 1.2, exciteCutoffHz: 8000 }, duration: 0.06, rise: 0, sustain: 1, release: 0, gain: 1 }] },
      sr,
      5,
    );
    expect(inspectAudioPcm(dull, sr).bands.high).toBeLessThan(inspectAudioPcm(bright, sr).bands.high);

    // pitchDrop starts higher at impact and relaxes to nominal mode freq!
    const dropped = renderSoundPcm(
      { layers: [{ modal: { modes: [{ freq: 200, amp: 1, decaySec: 0.3 }], exciteNoise: 0, pitchDrop: 0.5, pitchDropSec: 0.05 }, duration: 0.25, rise: 0, sustain: 1, release: 0, gain: 0.9 }] },
      sr,
      5,
    );
    const attackHz = estimateZeroCrossFreq(dropped, 0, Math.floor(sr * 0.025), sr);
    const tailHz = estimateZeroCrossFreq(dropped, Math.floor(sr * 0.12), Math.floor(sr * 0.12), sr);
    expect(attackHz).toBeGreaterThan(235);
    expect(tailHz).toBeGreaterThan(190);
    expect(tailHz).toBeLessThan(210);
  });

  test("4. Studio FDN Reverb: stereo early reflections (7-27 ms) + symmetric L/R all-pass diffusion + decorrelated stereo image", () => {
    const sr = 44_100;
    const len = Math.floor(sr * 0.4);
    const impL = new Float32Array(len);
    const impR = new Float32Array(len);
    impL[0] = 1;
    impR[0] = 1;
    const wet = runFdnReverb(impL, impR, 0.5, sr);
    // Early reflections present before 30 ms!
    const earlyL = rmsWindow(wet.left, Math.floor(sr * 0.006), Math.floor(sr * 0.025));
    const earlyR = rmsWindow(wet.right, Math.floor(sr * 0.006), Math.floor(sr * 0.025));
    expect(earlyL).toBeGreaterThan(0.005);
    expect(earlyR).toBeGreaterThan(0.005);
    // Balanced L/R energy (symmetric all-pass diffusion on BOTH channels!)
    const tailL = rmsWindow(wet.left, Math.floor(sr * 0.04), Math.floor(sr * 0.3));
    const tailR = rmsWindow(wet.right, Math.floor(sr * 0.04), Math.floor(sr * 0.3));
    expect(tailL / Math.max(1e-6, tailR)).toBeGreaterThan(0.7);
    expect(tailL / Math.max(1e-6, tailR)).toBeLessThan(1.4);
    // True stereo decorrelation (L !== R)
    const diff = wet.left.reduce((acc, v, i) => acc + Math.abs(v - (wet.right[i] ?? 0)), 0);
    expect(diff).toBeGreaterThan(1);
  });

  test("5. Studio Master: 5 Hz DC Blocker (|dc| < 0.005, <0.5 dB loss @ 48 Hz) + Lookahead Sample-Peak Limiter (peak <= -0.9 dBFS even on 6x sum!)", () => {
    const sr = 24_000;
    // Construct a strongly asymmetric + loud summed mix (6 simultaneous loud hits + half-wave drive bias!)
    const defs: Readonly<Record<string, SoundDef>> = {
      boom: {
        pitchJitter: 0,
        gainJitter: 0,
        layers: [
          { osc: { wave: "sawtooth", freqFrom: 140, freqTo: 48, pitchDecaySec: 0.03 }, duration: 0.25, rise: 0.002, decay: 0.15, sustain: 0.3, release: 0.06, drive: 0.8, gain: 1.2 },
        ],
      },
    };
    const events = Array.from({ length: 6 }, (_, i) => ({ id: "boom", atSec: i * 0.005, gain: 1.2 }));
    const mixed = mixSoundTrackPcm(defs, events, 0.4, { sampleRate: sr, masterGain: 1.0 });
    const audit = inspectAudioPcm(mixed, sr);
    expect(Math.abs(audit.dcOffset)).toBeLessThan(0.005);
    expect(audit.peakDb).toBeLessThanOrEqual(-0.9); // -1.0 dBFS sample-peak ceiling!
    expect(audit.issues).not.toContain("clipping");
    expect(audit.issues).not.toContain("dc_offset");

    // 48 Hz sub-punch at 44.1 kHz loses < 0.5 dB through 5 Hz sample-rate-invariant DC blocker (was -3.7 dB!)
    const subDef: Readonly<Record<string, SoundDef>> = {
      sub: { pitchJitter: 0, gainJitter: 0, layers: [{ osc: { wave: "sine", freqFrom: 48 }, duration: 0.4, rise: 0, decay: 0, sustain: 1, release: 0, gain: 0.5 }] },
    };
    const subMix = mixSoundTrackPcm(subDef, [{ id: "sub", atSec: 0 }], 0.4, { sampleRate: 44_100, masterGain: 1.0 });
    const subSteadyRms = rmsWindow(subMix.left, Math.floor(44_100 * 0.15), Math.floor(44_100 * 0.2));
    const lossDb = 20 * Math.log10(subSteadyRms / (0.5 * Math.SQRT1_2));
    expect(lossDb).toBeGreaterThan(-0.5);
  });

  test("6. Audio Eyes: inspectAudioPcm detects silent, clipping, dc_offset, harsh_highs & crushed_dynamics; kairos preview --sound writes valid PNG & kairos doctor --audio audits SoundDefs", async () => {
    const sr = 24_000;
    // Silent check
    expect(inspectAudioPcm(new Float32Array(2048), sr).issues).toEqual(["silent"]);
    // DC offset + crushed dynamics (constant 0.5 signal has Crest = 0 dB & DC = 0.5!)
    const dcBuf = new Float32Array(4096).fill(0.5);
    const dcRep = inspectAudioPcm(dcBuf, sr);
    expect(dcRep.issues).toContain("dc_offset");
    expect(dcRep.issues).toContain("crushed_dynamics");
    // Clipping check
    const clipBuf = new Float32Array(2048);
    for (let i = 0; i < clipBuf.length; i += 1) clipBuf[i] = Math.sin((2 * Math.PI * 440 * i) / sr) > 0 ? 1.0 : -1.0;
    expect(inspectAudioPcm(clipBuf, sr).issues).toContain("clipping");
    // Harsh highs (6 kHz pure sine -> >90% high band!)
    const hiBuf = new Float32Array(4096);
    for (let i = 0; i < hiBuf.length; i += 1) hiBuf[i] = Math.sin((2 * Math.PI * 6000 * i) / sr) * 0.5;
    const hiRep = inspectAudioPcm(hiBuf, sr);
    expect(hiRep.bands.high).toBeGreaterThan(0.8);
    expect(hiRep.issues).toContain("harsh_highs");

    // Real end-to-end `kairos preview --sound` & `kairos doctor --audio` in ~/.cache/ci-tmp (NEVER /tmp!)
    const scratch = join(homedir(), ".cache", "ci-tmp", "kairos-engine", `v16_audio_${String(process.pid)}`);
    mkdirSync(scratch, { recursive: true });
    try {
      const modPath = join(scratch, "sfx.ts");
      const pngPath = join(scratch, "impact.png");
      const def: LayeredSoundDef = {
        layers: [
          { osc: { wave: "sine", freqFrom: 180, freqTo: 48, pitchDecaySec: 0.035 }, duration: 0.2, rise: 0.002, decay: 0.12, sustain: 0.1, release: 0.06, gain: 0.7 },
          { modal: { modes: [{ freq: 320, amp: 1, decaySec: 0.15 }, { freq: 740, amp: 0.5, decaySec: 0.1 }], exciteNoise: 0.35, exciteCutoffHz: 2000, pitchDrop: 0.15 }, duration: 0.22, gain: 0.45 },
        ],
        reverb: { time: 0.22, mix: 0.2 },
        gain: 0.85,
      };
      writeFileSync(modPath, `export const sounds = { impact: ${JSON.stringify(def)} };\n`);

      const msg = await runPreview({ file: modPath, sound: "impact", out: pngPath });
      expect(msg).toContain("[kairos preview sound] id=impact");
      expect(msg).toContain("rms=");
      expect(msg).toContain("peak=");
      expect(msg).toContain("crest=");
      expect(msg).toContain("issues=none");
      expect(existsSync(pngPath)).toBe(true);
      const png = readFileSync(pngPath);
      expect(png.byteLength).toBeGreaterThan(2000);
      // Verify PNG magic header bytes (\x89PNG\r\n\x1a\n)
      expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      const doc = await runDoctor(modPath, { audio: true });
      expect(doc.ok).toBe(true);
      expect(doc.summary).toContain("[kairos doctor audio] checked=1 issues=0");

      // Adversarial regressions #1-#7 + SHOULD-FIXes:
      // #7: NaN sample -> non_finite issue; NaN exciteNoise/brightness/reverb -> RangeError!
      const nanBuf = new Float32Array([0.1, Number.NaN, -0.1, 0.05]);
      expect(inspectAudioPcm(nanBuf, sr).issues).toEqual(["non_finite"]);
      expect(() => renderSoundPcm({ layers: [{ modal: { modes: [{ freq: 200, amp: 1, decaySec: 0.1 }], exciteNoise: Number.NaN }, duration: 0.1 }] })).toThrow(RangeError);
      expect(() => renderSoundPcm({ layers: [{ karplus: { freq: 220, brightness: Number.NaN }, duration: 0.1 }] })).toThrow(RangeError);
      expect(() => renderSoundPcm({ layers: [{ osc: { wave: "sine", freqFrom: 220 }, duration: 0.1 }], reverb: { time: Number.NaN } })).toThrow(RangeError);

      // #6: Stereo antiphase & L-only clipping & opposite L/R DC offsets preserved in BOTH inspectAudioPcm AND WAV doctor!
      const nSt = 4096;
      const antiL = new Float32Array(nSt);
      const antiR = new Float32Array(nSt);
      for (let i = 0; i < nSt; i += 1) {
        const s = Math.sin((2 * Math.PI * 440 * i) / 44_100) * 0.5;
        antiL[i] = s + 0.05;
        antiR[i] = -s - 0.05;
      }
      const antiAudit = inspectAudioPcm({ left: antiL, right: antiR }, 44_100);
      expect(antiAudit.issues).not.toContain("silent");
      expect(antiAudit.issues).toContain("dc_offset");
      expect(antiAudit.bands.mid).toBeGreaterThan(0.8);

      const leftClipR = new Float32Array(nSt);
      const leftClipL = new Float32Array(nSt);
      for (let i = 0; i < nSt; i += 1) leftClipL[i] = Math.sin((2 * Math.PI * 300 * i) / 44_100) > 0 ? 1.0 : -1.0;
      const wavPath = join(scratch, "lclip.wav");
      writeFileSync(wavPath, encodeWav({ left: leftClipL, right: leftClipR }, 44_100));
      const wavDoc = await runDoctor(wavPath, { audio: true });
      expect(wavDoc.ok).toBe(false);
      expect(wavDoc.issues.some((x) => x.code === "clipping")).toBe(true);
      // Direct `kairos preview clip.wav` without --sound also works!
      const wavPng = join(scratch, "wav.png");
      const wavPrev = await runPreview({ file: wavPath, out: wavPng });
      expect(wavPrev).toContain("[kairos preview sound]");
      expect(existsSync(wavPng)).toBe(true);

      // 4096-pt FFT Sub accuracy at 44.1 kHz (60 Hz -> sub > 85%, DC-biased 1 kHz -> sub < 5%)!
      const s60 = new Float32Array(8192);
      const dc1k = new Float32Array(8192);
      for (let i = 0; i < s60.length; i += 1) {
        s60[i] = Math.sin((2 * Math.PI * 60 * i) / 44_100) * 0.5;
        dc1k[i] = 0.25 + Math.sin((2 * Math.PI * 1000 * i) / 44_100) * 0.5;
      }
      expect(inspectAudioPcm(s60, 44_100).bands.sub).toBeGreaterThan(0.85);
      expect(inspectAudioPcm(dc1k, 44_100).bands.sub).toBeLessThan(0.05);

      // #2 & #3: Custom export name (`KITCHEN_SOUNDS`), decoy `{ url: "https://..." }` ignored, AND container variants/parts + gain audited!
      const gameMod = join(scratch, "kitchen.ts");
      const cleanLeaf: LayeredSoundDef = { layers: [{ osc: { wave: "sine", freqFrom: 440 }, duration: 0.08, gain: 0.4 }] };
      const clipLeaf: LayeredSoundDef = { layers: [{ osc: { wave: "square", freqFrom: 440 }, duration: 0.08, rise: 0, release: 0, gain: 2.0 }] };
      writeFileSync(
        gameMod,
        [
          'export const decoy = { url: "https://example.com/index.html" };',
          `export const KITCHEN_SOUNDS = {`,
          `  rnd: { kind: "random", variants: [${JSON.stringify(cleanLeaf)}, ${JSON.stringify(clipLeaf)}] },`,
          `  lay: { kind: "layer", gain: 4, parts: [${JSON.stringify(cleanLeaf)}, ${JSON.stringify(cleanLeaf)}] },`,
          `};`,
        ].join("\n"),
      );
      const kDoc = await runDoctor(gameMod, { audio: true });
      expect(kDoc.ok).toBe(false);
      expect(kDoc.issues.some((x) => x.object === "rnd#1" && x.code === "clipping")).toBe(true);
      expect(kDoc.issues.some((x) => x.object === "lay" && x.code === "clipping")).toBe(true);
      const starMsg = await runPreview({ file: gameMod, sound: "*", out: join(scratch, "star.png") });
      expect(starMsg).toContain("id=rnd#0"); // prints actual resolved id, not '*'!

      // Re-check MUST-FIX #1 & #2: UrlSoundDef preserves stereo L/R clipping AND colliding keys across exported records are BOTH audited!
      const collideMod = join(scratch, "collide.ts");
      writeFileSync(
        collideMod,
        [
          `export const A = { hit: ${JSON.stringify(cleanLeaf)}, urlClip: { url: "./lclip.wav" } };`,
          `export const B = { hit: ${JSON.stringify(clipLeaf)} };`,
        ].join("\n"),
      );
      const colDoc = await runDoctor(collideMod, { audio: true });
      expect(colDoc.ok).toBe(false);
      expect(colDoc.summary).toContain("checked=3");
      expect(colDoc.issues.some((x) => x.object === "urlClip" && x.code === "clipping")).toBe(true);
      expect(colDoc.issues.some((x) => x.object === "B.hit" && x.code === "clipping")).toBe(true);

      // #1: Plain `kairos doctor <file.ts>` via real CLI binary WITHOUT --audio flag MUST succeed (no Missing required flag)!
      const sceneMod = join(scratch, "ok_view2d.ts");
      writeFileSync(
        sceneMod,
        'import { Container, Graphics } from "pixi.js";\nexport function view2d() { const c = new Container(); c.addChild(new Graphics().rect(0, 0, 10, 10).fill(0xffffff)); return c; }\n',
      );
      const cliMain = resolve(import.meta.dir, "../src/cli/main.ts");
      const cliRes = spawnSync("bun", [cliMain, "doctor", sceneMod], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8" });
      expect(cliRes.status).toBe(0);
      expect(cliRes.stdout).toContain("[kairos doctor 2d]");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
