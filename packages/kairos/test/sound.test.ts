import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { makePresenter } from "kairos/client";
import { makeWorld } from "kairos/sim";
import {
  encodeWav,
  inspectSound,
  makeSoundBank,
  makeSoundRecorder,
  makeSoundStage,
  mixSoundTrack,
  renderSound,
  type SoundDef,
} from "kairos/sound";
import { runDoctor } from "../src/cli/doctor.ts";
import { runPreviewDetailed } from "../src/cli/preview.ts";
import { validateSoundDef } from "../src/client/_sound_dsp.ts";

describe("kairos/sound: synthesis, inspection, WAV throwOnClip, SoundStage, SoundRecorder, Presenter .cues & CLI audio audit", () => {
  const defs: Readonly<Record<string, SoundDef>> = {
    bell: {
      bus: "sfx",
      layers: [
        { modal: { modes: [{ freq: 440, amp: 0.6, decaySec: 0.25 }, { freq: 880, amp: 0.3, decaySec: 0.15 }], exciteNoise: 0.1 }, duration: 0.3, gain: 0.4 },
      ],
    },
    hum: {
      bus: "ambience",
      layers: [{ osc: { wave: "sine", freqFrom: 110 }, duration: 0.2, gain: 0.25 }],
    },
  };

  test("renderSound, inspectSound, encodeWav({ throwOnClip }), SoundRecorder.cues & SoundStage", () => {
    const bell = defs.bell;
    if (bell === undefined || !("layers" in bell)) throw new Error("Missing bell");
    const pcm = renderSound(bell, 22050, 1);
    const rep = inspectSound(pcm, 22050);
    expect(rep.issues).toEqual([]);
    expect(rep.durationSec).toBeCloseTo(0.3, 2);

    // Single-sample spike >= -0.1 dBFS flagged as clipping, and encodeWav({ throwOnClip: true }) rejects >1!
    const spiked = new Float32Array(2048);
    spiked[100] = 0.992;
    expect(inspectSound(spiked, 22050).issues).toContain("clipping");
    const over = new Float32Array(64);
    over[5] = 1.25;
    expect(() => encodeWav(over, 22050, { throwOnClip: true })).toThrow(RangeError);

    // SoundRecorder.cues plugs directly into makePresenter!
    const rec = makeSoundRecorder(defs);
    const presenter = makePresenter({ handlers: { ...rec.cues }, cues: { "fx.bell": [{ kind: "sound", id: "bell", positional: true }] } });
    const w = makeWorld({ seed: 1 });
    const e = w.spawn();
    w.cue("fx.bell", { source: e });
    presenter.present(w.cues);
    const stage = makeSoundStage(rec, { loops: [{ id: "bg", soundId: "hum", gain: () => 0.3 }] });
    stage.step(w);
    rec.advance(0.25);
    stage.dispose();
    const track = rec.toTrack(22050);
    const stereo = mixSoundTrack(track.defs, track.events, 0.35, { sampleRate: 22050, ...(track.loops === undefined ? {} : { loops: track.loops }) });
    const wav = encodeWav(stereo, 22050, { throwOnClip: true });
    expect(wav.byteLength).toBeGreaterThan(44);

    // SoundBank warm & dispose work without AudioContext in Bun headless
    const bank = makeSoundBank(defs);
    bank.warm();
    bank.dispose();
  });

  test("internal validateSoundDef rejects malformed inputs with RangeError and doctor --audio / preview --sound emit structured metrics", async () => {
    expect(() => { validateSoundDef(null); }).toThrow(RangeError);
    expect(() => { validateSoundDef({}); }).toThrow(RangeError);
    expect(() => { validateSoundDef({ kind: "random", variants: [] }); }).toThrow(RangeError);
    expect(() => { validateSoundDef({ layers: [{ osc: { wave: "bogus", freqFrom: 200 }, duration: 0.1 }] }); }).toThrow(RangeError);

    const scratch = join(homedir(), ".cache/ci-tmp/kairos-engine/test_sound_cli");
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch, { recursive: true });
    try {
      // 48 kHz mono clipped WAV used via `{ url, gain: 0.5 }` MUST still fail doctor --audio!
      const clip48 = new Float32Array(4800);
      for (let i = 0; i < clip48.length; i += 1) clip48[i] = Math.sin((2 * Math.PI * 300 * i) / 48_000) > 0 ? 1.0 : -1.0;
      const wavPath = join(scratch, "clip48.wav");
      writeFileSync(wavPath, encodeWav(clip48, 48_000));

      const modPath = join(scratch, "sounds.ts");
      writeFileSync(
        modPath,
        [
          "export const SOUNDS = {",
          '  clean: { layers: [{ osc: { wave: "sine", freqFrom: 330 }, duration: 0.15, rise: 0.01, decay: 0.12, gain: 0.3 }] },',
          '  clipped: { url: "./clip48.wav", gain: 0.5 },',
          '  broken: { kind: "random", variants: [] },',
          "};",
        ].join("\n"),
      );

      const doc = await runDoctor(modPath, { audio: true });
      expect(doc.ok).toBe(false);
      expect(doc.sounds?.find((s) => s.id === "clean")?.metrics?.rmsDb).toBeLessThan(0);
      expect(doc.issues.some((i) => i.object === "clipped" && i.code === "clipping")).toBe(true);
      expect(doc.issues.some((i) => i.object === "broken" && i.code === "invalid_def")).toBe(true);

      const pngOut = join(scratch, "spec.png");
      const prev = await runPreviewDetailed({ file: modPath, sound: "clean", out: pngOut });
      expect(prev.mode).toBe("sound");
      expect(typeof prev.metrics.rmsDb).toBe("number");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
