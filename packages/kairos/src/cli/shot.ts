// kairos/cli/shot — Headless WebGPU PNG or .mp4 film capture via Dawn (`bun-webgpu` + `ffmpeg` + optional padded WAV) — ZERO Chrome, clean exit!

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate } from "effect";
import { awaitNextFrame, encodePng, openDawnHost, stripRowPaddingRgb } from "./_dawn.ts";

export { encodePng };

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

export async function runDawnShot(opts: DawnShotOptions): Promise<ReadonlyArray<string>> {
  const host = await openDawnHost(opts.entry, opts.width, opts.height);
  const isFilm = opts.out.toLowerCase().endsWith(".mp4");
  const muxer = isFilm ? startFfmpegMuxer(opts.out, opts.width, opts.height, opts.fps ?? 30, opts.wav) : undefined;
  const saved: string[] = [];
  if (!isFilm) mkdirSync(resolve(opts.out), { recursive: true });

  async function saveFrame(name: string): Promise<string> {
    const { bytes, bgra, bytesPerRow } = await host.readPixels();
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
      throw new RangeError(`Shot entry "${opts.entry}" must default-export async ({ canvas, device, width, height, saveFrame }) => void`);
    }
    await loaded.default({ canvas: host.canvas, device: host.device, width: opts.width, height: opts.height, saveFrame });
    if (muxer !== undefined) {
      await muxer.finish();
      saved.push(resolve(opts.out));
    }
    return saved;
  } finally {
    host.close();
  }
}
