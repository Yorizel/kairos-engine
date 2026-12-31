// kairos/cli/shot — Headless WebGPU PNG or .mp4 film capture via Dawn (`bun-webgpu` + `ffmpeg` + optional padded WAV) — ZERO Chrome, clean exit!

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate } from "effect";
import { encodeWav, mixSoundTrackPcm, type SoundDef, type SoundTrackEvent } from "../client/sound.ts";
import {
  awaitNextFrame,
  compositeRgbaOver,
  decodeImageToRgba,
  encodePng,
  installPeerDedupe,
  openDawnHost,
  rasterizeSvgToRgba,
  stripRowPaddingRgb,
  type RgbaOverlay,
} from "./_dawn.ts";

export { encodePng };

export type ShotOverlay =
  | RgbaOverlay
  | { readonly png: Uint8Array }
  | { readonly svg: string };

export interface DawnShotOptions {
  readonly entry: string;
  readonly out: string;
  readonly width: number;
  readonly height: number;
  readonly fps?: number;
  readonly wav?: string;
}

export interface FfmpegMuxer {
  writeRgb(rgb: Uint8Array): Promise<void>;
  finish(): Promise<void>;
}

export function startFfmpegMuxer(outMp4: string, width: number, height: number, fps: number, wavPath: string | undefined): FfmpegMuxer {
  if (width % 2 !== 0 || height % 2 !== 0) throw new RangeError("MP4 film mode requires even width and height");
  mkdirSync(dirname(resolve(outMp4)), { recursive: true });
  // Pad audio with silence (`-af apad`) before `-shortest` so short WAVs never abort ffmpeg early with EPIPE!
  const args = [
    "-y", "-f", "rawvideo", "-pixel_format", "rgb24",
    "-video_size", `${String(width)}x${String(height)}`, "-framerate", String(fps), "-i", "pipe:0",
    ...(wavPath === undefined ? [] : ["-i", resolve(wavPath), "-af", "apad", "-c:a", "aac", "-shortest"]),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", resolve(outMp4),
  ];
  const proc = spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"] });
  const errChunks: Uint8Array[] = [];
  const stderrText = (): string => Buffer.concat(errChunks).toString("utf8").slice(-500).trim();
  proc.stderr.on("data", (chunk: Uint8Array) => { errChunks.push(chunk); });

  const state: { closed: boolean; exitCode: number | null; stdinErr?: Error } = { closed: false, exitCode: null };
  // Keep a permanent stdin error listener so broken pipes never become unhandled errors!
  proc.stdin.on("error", (err: Error) => { state.stdinErr = err; });

  const closed = new Promise<number | null>((ok, fail) => {
    proc.once("error", fail);
    proc.once("close", (code) => {
      state.closed = true;
      state.exitCode = code;
      ok(code);
    });
  });

  const makeFailure = (fallback: string): Error => {
    const detail = stderrText();
    return new Error(detail.length > 0 ? `ffmpeg failed: ${detail}` : fallback);
  };

  return {
    async writeRgb(rgb: Uint8Array): Promise<void> {
      if (state.closed || proc.stdin.destroyed) {
        await closed;
        throw makeFailure(`ffmpeg exited early with code ${String(state.exitCode)}`);
      }
      const drained = new Promise<string>((ok, fail) => {
        const onErr = (err: Error): void => { fail(makeFailure(err.message)); };
        proc.stdin.once("error", onErr);
        if (proc.stdin.write(rgb)) { proc.stdin.off("error", onErr); ok("drained"); return; }
        proc.stdin.once("drain", () => { proc.stdin.off("error", onErr); ok("drained"); });
      });
      const outcome = await Promise.race([drained, closed.then(() => "closed")]);
      if (outcome === "closed") {
        throw makeFailure(`ffmpeg exited early with code ${String(state.exitCode)}`);
      }
      if (state.stdinErr !== undefined) throw makeFailure(state.stdinErr.message);
    },
    async finish(): Promise<void> {
      if (!proc.stdin.destroyed && !proc.stdin.writableEnded) proc.stdin.end();
      const code = await closed;
      if (code !== 0) throw makeFailure(`ffmpeg exited with code ${String(code)}`);
    },
  };
}

async function resolveOverlayRgba(overlay: ShotOverlay, width: number, height: number): Promise<RgbaOverlay> {
  if ("rgba" in overlay) return overlay;
  const dec = "svg" in overlay ? await rasterizeSvgToRgba(overlay.svg, width, height) : await decodeImageToRgba(overlay.png);
  return { rgba: dec.data, width: dec.width, height: dec.height };
}

export interface ShotAudioSpec {
  readonly defs: Readonly<Record<string, SoundDef>>;
  readonly events: ReadonlyArray<SoundTrackEvent>;
  readonly durationSec?: number;
  readonly sampleRate?: number;
}

function isSoundDefLike(v: unknown): v is SoundDef {
  return Predicate.isObject(v) && ((Array.isArray(v.layers)) || typeof v.url === "string");
}

function extractShotAudio(result: unknown): ShotAudioSpec | undefined {
  if (!Predicate.isObject(result) || !Predicate.isObject(result.audio)) return undefined;
  const a = result.audio;
  if (!Predicate.isObject(a.defs) || !Array.isArray(a.events)) return undefined;
  const defs: Record<string, SoundDef> = {};
  for (const [k, v] of Object.entries(a.defs)) {
    if (isSoundDefLike(v)) defs[k] = v;
  }
  const events: SoundTrackEvent[] = [];
  for (const item of a.events) {
    if (Predicate.isObject(item) && typeof item.id === "string" && typeof item.atSec === "number") {
      events.push({
        id: item.id,
        atSec: item.atSec,
        ...(typeof item.gain === "number" ? { gain: item.gain } : {}),
        ...(typeof item.rate === "number" ? { rate: item.rate } : {}),
      });
    }
  }
  return {
    defs,
    events,
    ...(typeof a.durationSec === "number" ? { durationSec: a.durationSec } : {}),
    ...(typeof a.sampleRate === "number" ? { sampleRate: a.sampleRate } : {}),
  };
}

function muxAudioOntoMp4(mp4Path: string, audio: ShotAudioSpec, frameCount: number, fps: number): void {
  const sr = audio.sampleRate ?? 44100;
  const dur = audio.durationSec ?? Math.max(0.1, frameCount / Math.max(1, fps));
  const wavBytes = encodeWav(mixSoundTrackPcm(audio.defs, audio.events, dur, sr), sr);
  const tmpWav = `${mp4Path}.tmp.wav`;
  const tmpMp4 = `${mp4Path}.tmp.mp4`;
  writeFileSync(tmpWav, wavBytes);
  try {
    const res = spawnSync("ffmpeg", ["-y", "-i", mp4Path, "-i", tmpWav, "-c:v", "copy", "-af", "apad", "-c:a", "aac", "-shortest", "-movflags", "+faststart", tmpMp4]);
    if (res.status !== 0) {
      const err = res.stderr instanceof Uint8Array ? Buffer.from(res.stderr).toString("utf8").slice(-400).trim() : "ffmpeg audio mux failed";
      throw new Error(`ffmpeg audio mux failed: ${err}`);
    }
    renameSync(tmpMp4, mp4Path);
  } finally {
    rmSync(tmpWav, { force: true });
    rmSync(tmpMp4, { force: true });
  }
}

export async function runDawnShot(opts: DawnShotOptions): Promise<ReadonlyArray<string>> {
  installPeerDedupe(opts.entry);
  const host = await openDawnHost(opts.entry, opts.width, opts.height);
  const isFilm = opts.out.toLowerCase().endsWith(".mp4");
  const fps = opts.fps ?? 30;
  const muxer = isFilm ? startFfmpegMuxer(opts.out, opts.width, opts.height, fps, opts.wav) : undefined;
  const saved: string[] = [];
  const frames = { count: 0 };
  if (!isFilm) mkdirSync(resolve(opts.out), { recursive: true });

  async function saveFrame(name: string, overlay?: ShotOverlay): Promise<string> {
    const { bytes, bgra, bytesPerRow } = await host.readPixels();
    if (overlay !== undefined) {
      const ov = await resolveOverlayRgba(overlay, opts.width, opts.height);
      compositeRgbaOver({ bytes, width: opts.width, height: opts.height, bgra, bytesPerRow }, ov);
    }
    frames.count += 1;
    // Advance one rAF tick so Three.js nodeFrame.frameId bumps and SkinnedMesh skeletons re-upload on the next frame!
    await awaitNextFrame();
    if (muxer !== undefined) {
      await muxer.writeRgb(stripRowPaddingRgb(bytes, opts.width, opts.height, bgra, bytesPerRow));
      return resolve(opts.out);
    }
    const outPath = join(resolve(opts.out), `${name}.png`);
    writeFileSync(outPath, encodePng(bytes, opts.width, opts.height, bgra, bytesPerRow));
    saved.push(outPath);
    return outPath;
  }

  try {
    const loaded: unknown = await import(pathToFileURL(resolve(opts.entry)).href);
    if (!Predicate.isObject(loaded) || typeof loaded.default !== "function") {
      throw new RangeError(`Shot entry "${opts.entry}" must default-export async ({ canvas, adapter, device, width, height, saveFrame }) => void`);
    }
    const result: unknown = await loaded.default({ canvas: host.canvas, adapter: host.adapter, device: host.device, width: opts.width, height: opts.height, saveFrame });
    if (muxer !== undefined) {
      await muxer.finish();
      const outMp4 = resolve(opts.out);
      const inlineAudio = opts.wav === undefined ? extractShotAudio(result) : undefined;
      if (inlineAudio !== undefined && inlineAudio.events.length > 0) muxAudioOntoMp4(outMp4, inlineAudio, frames.count, fps);
      saved.push(outMp4);
    }
    return saved;
  } finally {
    host.close();
  }
}
