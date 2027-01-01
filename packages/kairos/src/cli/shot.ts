// kairos/cli/shot — Headless WebGPU PNG or .mp4 film capture via Dawn (`bun-webgpu` + `ffmpeg` + optional padded WAV) — ZERO Chrome, clean exit!

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Predicate } from "effect";
import { encodeWav, mixSoundTrack, type BusConfig, type SoundBusId, type SoundDef, type SoundTrackEvent, type SoundTrackListenerSample, type SoundTrackLoop } from "../client/sound.ts";
import { decodeLocalAudioViaFfmpeg } from "./_audio.ts";
import {
  awaitNextFrame,
  compositeRgbaOver,
  decodeImageToRgba,
  encodePng,
  openDawnHost,
  rasterizeSvgToRgba,
  stripRowPaddingRgb,
  type RgbaOverlay,
} from "./_dawn.ts";
import { installPeerDedupe } from "./_dedupe.ts";
import { loadEntryModule } from "./_load_entry.ts";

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
  readonly publicDir?: string;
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

const SVG_CACHE_LIMIT = 64;

function makeSvgOverlayCache(width: number, height: number): (svg: string) => Promise<RgbaOverlay> {
  const lru = new Map<string, RgbaOverlay>();
  return async (svg: string): Promise<RgbaOverlay> => {
    const cached = lru.get(svg);
    if (cached !== undefined) {
      lru.delete(svg);
      lru.set(svg, cached);
      return cached;
    }
    const dec = await rasterizeSvgToRgba(svg, width, height);
    const entry: RgbaOverlay = { rgba: dec.data, width: dec.width, height: dec.height };
    if (lru.size >= SVG_CACHE_LIMIT) {
      const oldest = lru.keys().next().value;
      if (oldest !== undefined) lru.delete(oldest);
    }
    lru.set(svg, entry);
    return entry;
  };
}

async function resolveOverlayRgba(overlay: ShotOverlay, getSvg: (svg: string) => Promise<RgbaOverlay>): Promise<RgbaOverlay> {
  if ("rgba" in overlay) return overlay;
  if ("svg" in overlay) return getSvg(overlay.svg);
  const dec = await decodeImageToRgba(overlay.png);
  return { rgba: dec.data, width: dec.width, height: dec.height };
}

export interface ShotAudioSpec {
  readonly defs: Readonly<Record<string, SoundDef>>;
  readonly events: ReadonlyArray<SoundTrackEvent>;
  readonly loops?: ReadonlyArray<SoundTrackLoop>;
  readonly listeners?: ReadonlyArray<SoundTrackListenerSample>;
  readonly durationSec?: number;
  readonly sampleRate?: number;
  readonly buses?: Readonly<Partial<Record<SoundBusId, BusConfig>>>;
  readonly masterGain?: number;
  readonly reverbTimeSec?: number;
  readonly seed?: number;
}

const isSubBus = (v: unknown): v is Exclude<SoundBusId, "master"> =>
  v === "sfx" || v === "ui" || v === "music" || v === "ambience";

const ALL_BUS_IDS: ReadonlyArray<SoundBusId> = ["sfx", "ui", "music", "ambience", "master"];

function extractBusConfigs(raw: unknown): Partial<Record<SoundBusId, BusConfig>> | undefined {
  if (!Predicate.isObject(raw)) return undefined;
  const out: Partial<Record<SoundBusId, BusConfig>> = {};
  const found = { n: 0 };
  for (const id of ALL_BUS_IDS) {
    const entry = raw[id];
    if (!Predicate.isObject(entry)) continue;
    const cfg: BusConfig = {
      ...(typeof entry.gain === "number" ? { gain: entry.gain } : {}),
      ...(typeof entry.hpfHz === "number" ? { hpfHz: entry.hpfHz } : {}),
    };
    out[id] = cfg;
    found.n += 1;
  }
  return found.n > 0 ? out : undefined;
}

function isSoundDefLike(v: unknown): v is SoundDef {
  return Predicate.isObject(v) && (Array.isArray(v.layers) || typeof v.url === "string" || v.kind === "random" || v.kind === "switch" || v.kind === "layer");
}

function isLoopLike(v: unknown): v is SoundTrackLoop {
  return Predicate.isObject(v) && typeof v.id === "string" && typeof v.startSec === "number" && typeof v.endSec === "number" && Array.isArray(v.samples);
}

function isListenerSampleLike(v: unknown): v is SoundTrackListenerSample {
  return Predicate.isObject(v) && typeof v.atSec === "number" && Predicate.isObject(v.pos) && Predicate.isObject(v.forward);
}

function parseShotEvent(item: unknown): SoundTrackEvent | undefined {
  if (!Predicate.isObject(item) || typeof item.id !== "string" || typeof item.atSec !== "number") return undefined;
  return {
    id: item.id,
    atSec: item.atSec,
    ...(typeof item.gain === "number" ? { gain: item.gain } : {}),
    ...(typeof item.rate === "number" ? { rate: item.rate } : {}),
    ...(typeof item.variant === "string" ? { variant: item.variant } : {}),
    ...(isSubBus(item.bus) ? { bus: item.bus } : {}),
    ...(typeof item.x === "number" ? { x: item.x } : {}),
    ...(typeof item.y === "number" ? { y: item.y } : {}),
    ...(typeof item.z === "number" ? { z: item.z } : {}),
  };
}

function extractSoundDefs(raw: Record<string, unknown>): Record<string, SoundDef> {
  const defs: Record<string, SoundDef> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isSoundDefLike(v)) defs[k] = v;
  }
  return defs;
}

function extractShotAudioMeta(a: Record<string, unknown>): Omit<ShotAudioSpec, "defs" | "events"> {
  const loops = Array.isArray(a.loops) ? a.loops.filter(isLoopLike) : undefined;
  const listeners = Array.isArray(a.listeners) ? a.listeners.filter(isListenerSampleLike) : undefined;
  const buses = extractBusConfigs(a.buses);
  return {
    ...(loops !== undefined && loops.length > 0 ? { loops } : {}),
    ...(listeners !== undefined && listeners.length > 0 ? { listeners } : {}),
    ...(typeof a.durationSec === "number" ? { durationSec: a.durationSec } : {}),
    ...(typeof a.sampleRate === "number" ? { sampleRate: a.sampleRate } : {}),
    ...(buses === undefined ? {} : { buses }),
    ...(typeof a.masterGain === "number" ? { masterGain: a.masterGain } : {}),
    ...(typeof a.reverbTimeSec === "number" ? { reverbTimeSec: a.reverbTimeSec } : {}),
    ...(typeof a.seed === "number" ? { seed: a.seed } : {}),
  };
}

export function extractShotAudio(result: unknown): ShotAudioSpec | undefined {
  if (!Predicate.isObject(result) || !Predicate.isObject(result.audio)) return undefined;
  const a = result.audio;
  if (!Predicate.isObject(a.defs) || !Array.isArray(a.events)) return undefined;
  const defs = extractSoundDefs(a.defs);
  const events: SoundTrackEvent[] = [];
  for (const item of a.events) {
    const parsed = parseShotEvent(item);
    if (parsed !== undefined) events.push(parsed);
  }
  return { defs, events, ...extractShotAudioMeta(a) };
}

function muxAudioOntoMp4(
  mp4Path: string,
  entryPath: string,
  audio: ShotAudioSpec,
  frameCount: number,
  meta: { readonly fps: number; readonly publicDir?: string },
): void {
  const sr = audio.sampleRate ?? 44100;
  const dur = audio.durationSec ?? Math.max(0.1, frameCount / Math.max(1, meta.fps));
  const entryDir = dirname(resolve(entryPath));
  const stereo = mixSoundTrack(audio.defs, audio.events, dur, {
    sampleRate: sr,
    ...(audio.loops === undefined ? {} : { loops: audio.loops }),
    ...(audio.listeners === undefined ? {} : { listeners: audio.listeners }),
    ...(audio.buses === undefined ? {} : { buses: audio.buses }),
    ...(audio.masterGain === undefined ? {} : { masterGain: audio.masterGain }),
    ...(audio.reverbTimeSec === undefined ? {} : { reverbTimeSec: audio.reverbTimeSec }),
    ...(audio.seed === undefined ? {} : { seed: audio.seed }),
    decodeUrl: (url, rate) => decodeLocalAudioViaFfmpeg(url, rate, entryDir, meta.publicDir),
  });
  const wavBytes = encodeWav(stereo, sr);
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
  const getSvg = makeSvgOverlayCache(opts.width, opts.height);
  if (!isFilm) mkdirSync(resolve(opts.out), { recursive: true });

  async function saveFrame(name: string, overlay?: ShotOverlay): Promise<string> {
    const { bytes, bgra, bytesPerRow } = await host.readPixels();
    if (overlay !== undefined) {
      const ov = await resolveOverlayRgba(overlay, getSvg);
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
    const loaded = await loadEntryModule(opts.entry, `Shot entry "${opts.entry}" must default-export an object/function`);
    if (!Predicate.isObject(loaded) || typeof loaded.default !== "function") {
      throw new RangeError(`Shot entry "${opts.entry}" must default-export async ({ canvas, adapter, device, width, height, saveFrame }) => void`);
    }
    const result: unknown = await loaded.default({ canvas: host.canvas, adapter: host.adapter, device: host.device, width: opts.width, height: opts.height, saveFrame });
    if (muxer !== undefined) {
      await muxer.finish();
      const outMp4 = resolve(opts.out);
      const inlineAudio = opts.wav === undefined ? extractShotAudio(result) : undefined;
      if (inlineAudio !== undefined && (inlineAudio.events.length > 0 || (inlineAudio.loops?.length ?? 0) > 0)) {
        muxAudioOntoMp4(outMp4, opts.entry, inlineAudio, frames.count, { fps, ...(opts.publicDir === undefined ? {} : { publicDir: opts.publicDir }) });
      }
      saved.push(outMp4);
    }
    return saved;
  } finally {
    host.close();
  }
}
