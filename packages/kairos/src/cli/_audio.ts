// Internal CLI-only local audio file decoder via `ffmpeg` (supports .ogg/.opus/.wav/.mp3/.mp4 for UrlSoundDef & audio inspection).
// Kept strictly under `cli/` so `node:child_process` NEVER enters browser Vite bundles, and rejects remote http(s) URLs (SSRF guard!).

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import type { StereoPcm } from "../client/_sound_types.ts";

const MAX_AUDIO_BYTES = 64 * 1024 * 1024; // 64 MB cap (~180s @ 44.1kHz f32)

function runFfmpegDecode(filePath: string, sampleRate: number, channels: 1 | 2, baseDir?: string): Uint8Array {
  if (/^https?:\/\//iu.test(filePath)) {
    throw new RangeError(`Offline audio decoder refuses remote URL "${filePath}" (local files only)`);
  }
  const abs = baseDir === undefined ? resolve(filePath) : resolve(baseDir, filePath);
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

export function decodeLocalAudioViaFfmpeg(filePath: string, sampleRate: number, baseDir?: string): Float32Array {
  const bytes = runFfmpegDecode(filePath, sampleRate, 1, baseDir);
  const count = Math.floor(bytes.byteLength / 4);
  const out = new Float32Array(count);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, count * 4);
  for (let i = 0; i < count; i += 1) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

/** Decodes local audio preserving true stereo L/R channels (prevents antiphase cancellation & hidden L/R clipping in audio inspection!). */
export function decodeLocalStereoAudioViaFfmpeg(filePath: string, sampleRate: number, baseDir?: string): StereoPcm {
  const bytes = runFfmpegDecode(filePath, sampleRate, 2, baseDir);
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
