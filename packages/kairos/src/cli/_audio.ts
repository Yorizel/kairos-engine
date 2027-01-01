// Internal CLI-only local audio file decoder (exact native WAV PCM16/F32 + ffmpeg for .ogg/.opus/.mp3/.mp4/.aac/.webm — zero -3 dB mono upmix loss!).
// Kept strictly under `cli/` so `node:child_process` NEVER enters browser Vite bundles, and rejects remote http(s) URLs (SSRF guard!).

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { StereoPcm } from "../client/_sound_types.ts";

const MAX_AUDIO_BYTES = 64 * 1024 * 1024; // 64 MB cap (~180s @ 44.1kHz f32)

interface WavHeaderInfo {
  readonly audioFormat: number;
  readonly channels: number;
  readonly sampleRate: number;
  readonly bitsPerSample: number;
  readonly dataOffset: number;
  readonly dataBytes: number;
}

const fourCc = (buf: Uint8Array, off: number): string =>
  String.fromCharCode(buf[off] ?? 0, buf[off + 1] ?? 0, buf[off + 2] ?? 0, buf[off + 3] ?? 0);

function parseWavHeader(buf: Uint8Array): WavHeaderInfo | undefined {
  if (buf.byteLength < 44 || fourCc(buf, 0) !== "RIFF" || fourCc(buf, 8) !== "WAVE") return undefined;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const fmt = { audioFormat: 0, channels: 0, sampleRate: 0, bitsPerSample: 0, ok: false };
  const data = { offset: 0, bytes: 0, ok: false };
  const cur = { off: 12 };
  while (cur.off + 8 <= buf.byteLength) {
    const id = fourCc(buf, cur.off);
    const sz = dv.getUint32(cur.off + 4, true);
    const body = cur.off + 8;
    if (id === "fmt " && sz >= 16 && body + 16 <= buf.byteLength) {
      fmt.audioFormat = dv.getUint16(body, true);
      fmt.channels = dv.getUint16(body + 2, true);
      fmt.sampleRate = dv.getUint32(body + 4, true);
      fmt.bitsPerSample = dv.getUint16(body + 14, true);
      fmt.ok = true;
    } else if (id === "data" && body <= buf.byteLength) {
      data.offset = body;
      data.bytes = Math.min(sz, buf.byteLength - body);
      data.ok = true;
      break;
    }
    cur.off = body + sz + (sz & 1);
  }
  return fmt.ok && data.ok ? { ...fmt, dataOffset: data.offset, dataBytes: data.bytes } : undefined;
}

/** Reads native sample rate from a RIFF/WAVE header (returns undefined for non-WAV files). */
export function readWavSampleRate(filePath: string): number | undefined {
  try {
    const hdr = parseWavHeader(readFileSync(filePath));
    return hdr !== undefined && hdr.sampleRate >= 8000 && hdr.sampleRate <= 192_000 ? hdr.sampleRate : undefined;
  } catch {
    return undefined;
  }
}

function decodeWavBytesStereo(buf: Uint8Array): StereoPcm | undefined {
  const hdr = parseWavHeader(buf);
  if (hdr === undefined) return undefined;
  const isPcm16 = hdr.audioFormat === 1 && hdr.bitsPerSample === 16;
  const isF32 = hdr.audioFormat === 3 && hdr.bitsPerSample === 32;
  if ((!isPcm16 && !isF32) || (hdr.channels !== 1 && hdr.channels !== 2)) return undefined;
  const bytesPerSample = hdr.bitsPerSample >>> 3;
  const frameStride = bytesPerSample * hdr.channels;
  const frames = Math.floor(hdr.dataBytes / frameStride);
  const dv = new DataView(buf.buffer, buf.byteOffset + hdr.dataOffset, frames * frameStride);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const readSample = (off: number): number => (isF32 ? dv.getFloat32(off, true) : dv.getInt16(off, true) / 0x8000);
  for (let i = 0; i < frames; i += 1) {
    const base = i * frameStride;
    const l = readSample(base);
    left[i] = l;
    // Duplicate mono at exact unity gain (0 dB — avoids ffmpeg `-ac 2`'s -3.01 dB pan-law attenuation!)
    right[i] = hdr.channels === 2 ? readSample(base + bytesPerSample) : l;
  }
  return { left, right };
}

function tryDecodeNativeWavStereo(absPath: string, expectedSr: number): StereoPcm | undefined {
  if (!existsSync(absPath)) return undefined;
  const buf = readFileSync(absPath);
  const hdr = parseWavHeader(buf);
  if (hdr === undefined || hdr.sampleRate !== expectedSr) return undefined;
  return decodeWavBytesStereo(buf);
}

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

function runFfmpegDecode(abs: string, sampleRate: number, channels: 1 | 2): Uint8Array {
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
  const abs = resolveLocalAudioPath(filePath, baseDir, publicDir);
  const bytes = runFfmpegDecode(abs, sampleRate, 1);
  const count = Math.floor(bytes.byteLength / 4);
  const out = new Float32Array(count);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, count * 4);
  for (let i = 0; i < count; i += 1) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

function runFfmpegWavPreserveChannels(abs: string, sampleRate: number): Uint8Array {
  const res = spawnSync(
    "ffmpeg",
    ["-v", "error", "-i", abs, "-ar", String(sampleRate), "-f", "wav", "-c:a", "pcm_f32le", "pipe:1"],
    { maxBuffer: MAX_AUDIO_BYTES },
  );
  if (res.status !== 0 || !(res.stdout instanceof Uint8Array)) {
    const err = res.stderr instanceof Uint8Array ? Buffer.from(res.stderr).toString("utf8").slice(-300).trim() : "ffmpeg failed";
    throw new RangeError(`Failed to decode local audio "${abs}": ${err}`);
  }
  return res.stdout;
}

/** Decodes local audio preserving true L/R peaks (native WAV + channel-preserving ffmpeg WAV avoids -3 dB mono upmix attenuation on PCM24/PCM32/FLAC/48kHz!). */
export function decodeLocalStereoAudioViaFfmpeg(filePath: string, sampleRate: number, baseDir?: string, publicDir?: string): StereoPcm {
  const abs = resolveLocalAudioPath(filePath, baseDir, publicDir);
  const nativeWav = tryDecodeNativeWavStereo(abs, sampleRate);
  if (nativeWav !== undefined) return nativeWav;
  const wavOut = runFfmpegWavPreserveChannels(abs, sampleRate);
  const parsed = decodeWavBytesStereo(wavOut);
  if (parsed !== undefined) return parsed;
  // Fallback for >2 channel surround files: fold cleanly to stereo
  const bytes = runFfmpegDecode(abs, sampleRate, 2);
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
