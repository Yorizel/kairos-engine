// Internal CLI-only local audio file decoder via `ffmpeg` (supports .ogg/.opus/.wav/.mp3/.mp4/.aac/.webm for UrlSoundDef & audio inspection).
// Kept strictly under `cli/` so `node:child_process` NEVER enters browser Vite bundles, and rejects remote http(s) URLs (SSRF guard!).

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { StereoPcm } from "../client/_sound_types.ts";

const MAX_AUDIO_BYTES = 64 * 1024 * 1024; // 64 MB cap (~180s @ 44.1kHz f32)

/** Resolves a local audio URL (mapping web-root `/sounds/...` & `/assets/...` against `publicDir` when provided, with traversal guard). */
export function resolveLocalAudioPath(filePath: string, baseDir?: string, publicDir?: string): string {
  if (/^https?:\/\//iu.test(filePath)) {
    throw new RangeError(`Offline audio decoder refuses remote URL "${filePath}" (local files only)`);
  }
  if (publicDir !== undefined) {
    const absPub = resolve(publicDir);
    if (filePath.startsWith("/")) {
      const candidate = resolve(absPub, filePath.replace(/^\/+/u, ""));
      const rel = relative(absPub, candidate);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new RangeError(`Audio path "${filePath}" escapes publicDir "${absPub}"`);
      }
      if (existsSync(candidate) || !existsSync(filePath)) return candidate;
    } else {
      const baseCandidate = baseDir === undefined ? resolve(filePath) : resolve(baseDir, filePath);
      if (existsSync(baseCandidate)) return baseCandidate;
      const pubCandidate = resolve(absPub, filePath);
      if (existsSync(pubCandidate)) return pubCandidate;
      return baseCandidate;
    }
  }
  return baseDir === undefined ? resolve(filePath) : resolve(baseDir, filePath);
}

function runFfmpegDecode(filePath: string, sampleRate: number, channels: 1 | 2, dirs?: { readonly baseDir?: string; readonly publicDir?: string }): Uint8Array {
  const abs = resolveLocalAudioPath(filePath, dirs?.baseDir, dirs?.publicDir);
  const res = spawnSync(
    "ffmpeg",
    ["-v", "error", "-i", abs, "-ac", String(channels), "-ar", String(sampleRate), "-f", "f32le", "pipe:1"],
    { maxBuffer: MAX_AUDIO_BYTES },
  );
  if (res.status !== 0 || !(res.stdout instanceof Uint8Array)) {
    const err = res.stderr instanceof Uint8Array ? Buffer.from(res.stderr).toString("utf8").slice(-300).trim() : "ffmpeg failed";
    throw new RangeError(`Failed to decode local audio "${abs}": ${err}`);
  }
  return res.stdout;
}

export function decodeLocalAudioViaFfmpeg(filePath: string, sampleRate: number, baseDir?: string, publicDir?: string): Float32Array {
  const bytes = runFfmpegDecode(filePath, sampleRate, 1, {
    ...(baseDir === undefined ? {} : { baseDir }),
    ...(publicDir === undefined ? {} : { publicDir }),
  });
  const count = Math.floor(bytes.byteLength / 4);
  const out = new Float32Array(count);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, count * 4);
  for (let i = 0; i < count; i += 1) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

/** Decodes local audio preserving true stereo L/R channels (prevents antiphase cancellation & hidden L/R clipping in audio inspection!). */
export function decodeLocalStereoAudioViaFfmpeg(filePath: string, sampleRate: number, baseDir?: string, publicDir?: string): StereoPcm {
  const bytes = runFfmpegDecode(filePath, sampleRate, 2, {
    ...(baseDir === undefined ? {} : { baseDir }),
    ...(publicDir === undefined ? {} : { publicDir }),
  });
  const frames = Math.floor(bytes.byteLength / 8);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, frames * 8);
  for (let i = 0; i < frames; i += 1) {
    left[i] = dv.getFloat32(i * 8, true);
    right[i] = dv.getFloat32(i * 8 + 4, true);
  }
  return { left, right };
}
