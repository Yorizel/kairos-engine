// Internal CLI sound spectrogram + waveform PNG renderer (`kairos preview --sound`) and audio doctor (`kairos doctor --audio`) — 0 Chrome, 0 Dawn, 0 Three/Pixi!

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate } from "effect";
import { renderSoundPcm, validateSoundDef } from "../client/_sound_dsp.ts";
import { fftRadix2, inspectAudioPcm } from "../client/_sound_inspect.ts";
import type { LayeredSoundDef, SoundDef, StereoPcm, UrlSoundDef } from "../client/_sound_types.ts";
import { decodeLocalStereoAudioViaFfmpeg, readWavSampleRate } from "./_audio.ts";
import { drawBitmapLabel } from "./_bitmap_font.ts";
import { encodePng } from "./_dawn.ts";
import type { DoctorAudioSoundMetrics, DoctorIssue, DoctorReport } from "./doctor.ts";

const IMG_W = 960;
const IMG_H = 540;
const WAVE_TOP = 24;
const WAVE_BOT = 224;
const SPEC_TOP = 252;
const SPEC_BOT = 516;
const PAD_X = 24;
const PLOT_W = IMG_W - PAD_X * 2;
const AUDIO_EXTS = new Set([".wav", ".ogg", ".opus", ".mp3", ".mp4", ".flac", ".m4a", ".aac", ".webm"]);
const AUDIO_URL_RE = /\.(?:wav|ogg|opus|mp3|flac|m4a|aac|webm)(?:\?.*)?$/iu;

export const isAudioFilePath = (filePath: string): boolean => AUDIO_EXTS.has(extname(filePath).toLowerCase());

function isLayeredDef(v: unknown): v is LayeredSoundDef {
  return (
    Predicate.isObject(v) &&
    Array.isArray(v.layers) &&
    v.layers.length > 0 &&
    Predicate.isObject(v.layers[0]) &&
    typeof v.layers[0].duration === "number"
  );
}

function isUrlDef(v: unknown): v is UrlSoundDef {
  return Predicate.isObject(v) && typeof v.url === "string" && AUDIO_URL_RE.test(v.url);
}

function isSoundDef(v: unknown): v is SoundDef {
  if (!Predicate.isObject(v)) return false;
  if (Array.isArray(v.layers)) return true;
  if (typeof v.url === "string" && (v.url.trim() === "" || AUDIO_URL_RE.test(v.url))) return true;
  return v.kind === "random" || v.kind === "switch" || v.kind === "layer";
}

function insertCatalogSound(out: Map<string, SoundDef>, key: string, qualified: string, val: SoundDef): void {
  const existing = out.get(key);
  if (existing === undefined) { out.set(key, val); return; }
  if (existing === val) return;
  out.set(qualified, val);
}

function scanNestedRecord(parentKey: string, rec: Record<string, unknown>, out: Map<string, SoundDef>): void {
  for (const [sk, sv] of Object.entries(rec)) {
    if (isSoundDef(sv)) insertCatalogSound(out, sk, `${parentKey}.${sk}`, sv);
  }
}

/** Scans top-level exports AND every exported record 1 level deep, qualifying colliding keys so no SoundDef is silently dropped! */
function collectModuleSounds(mod: Record<string, unknown>): Map<string, SoundDef> {
  const out = new Map<string, SoundDef>();
  for (const [k, v] of Object.entries(mod)) {
    if (isSoundDef(v)) insertCatalogSound(out, k, `export.${k}`, v);
    else if (Predicate.isObject(v) && !Array.isArray(v)) scanNestedRecord(k, v, out);
  }
  return out;
}

function scaleMono(pcm: Float32Array, scale: number): Float32Array {
  if (scale === 1) return pcm;
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) out[i] = (pcm[i] ?? 0) * scale;
  return out;
}

function scaleStereo(st: StereoPcm, scale: number): StereoPcm {
  return scale === 1 ? st : { left: scaleMono(st.left, scale), right: scaleMono(st.right, scale) };
}

interface RenderedVariantPcm {
  readonly stereo: StereoPcm;
  readonly preScaledClipped: boolean;
}

interface AudioResolveCtx {
  readonly baseDir: string;
  readonly publicDir?: string;
  readonly sampleRate: number;
}

const MAX_PREVIEW_NEST_DEPTH = 4;

function renderLeafStereo(leaf: LayeredSoundDef | UrlSoundDef, outerGain: number, ctx: AudioResolveCtx): RenderedVariantPcm {
  if (isLayeredDef(leaf)) {
    const raw = renderSoundPcm(leaf, ctx.sampleRate, 1);
    const preScaledClipped = outerGain < 1 && inspectAudioPcm(raw, ctx.sampleRate).issues.includes("clipping");
    const scaled = scaleMono(raw, outerGain);
    return { stereo: { left: scaled, right: scaled }, preScaledClipped };
  }
  const rawSt = decodeLocalStereoAudioViaFfmpeg(leaf.url, ctx.sampleRate, ctx.baseDir, ctx.publicDir);
  const totalGain = outerGain * (leaf.gain ?? 1);
  const preScaledClipped = totalGain < 1 && inspectAudioPcm(rawSt, ctx.sampleRate).issues.includes("clipping");
  return { stereo: scaleStereo(rawSt, totalGain), preScaledClipped };
}

function sumRenderedStereo(items: ReadonlyArray<RenderedVariantPcm>): RenderedVariantPcm {
  if (items.length === 0) return { stereo: { left: new Float32Array(0), right: new Float32Array(0) }, preScaledClipped: false };
  const maxLen = items.reduce((m, r) => Math.max(m, r.stereo.left.length, r.stereo.right.length), 0);
  const left = new Float32Array(maxLen);
  const right = new Float32Array(maxLen);
  const state = { preClipped: false };
  for (const r of items) {
    if (r.preScaledClipped) state.preClipped = true;
    for (let i = 0; i < r.stereo.left.length; i += 1) left[i] = (left[i] ?? 0) + (r.stereo.left[i] ?? 0);
    for (let i = 0; i < r.stereo.right.length; i += 1) right[i] = (right[i] ?? 0) + (r.stereo.right[i] ?? 0);
  }
  return { stereo: { left, right }, preScaledClipped: state.preClipped };
}

interface RenderableSoundVariant {
  readonly label: string;
  readonly render: () => RenderedVariantPcm;
}

function combineLayerPartVariants(id: string, partLists: ReadonlyArray<ReadonlyArray<RenderableSoundVariant>>): ReadonlyArray<RenderableSoundVariant> {
  if (partLists.length === 0) return [{ label: id, render: () => sumRenderedStereo([]) }];
  // Zip up to the longest nested random/switch part (reusing index 0 for shorter parts) -> covers EVERY nested leaf without cartesian explosion!
  const maxCount = Math.max(1, ...partLists.map((list) => list.length));
  const out: RenderableSoundVariant[] = [];
  for (let i = 0; i < maxCount; i += 1) {
    const chosen: RenderableSoundVariant[] = [];
    for (const list of partLists) {
      const pick = list[i] ?? list[0];
      if (pick !== undefined) chosen.push(pick);
    }
    const label = maxCount === 1 ? id : `${id}#${String(i)}`;
    out.push({ label, render: () => sumRenderedStereo(chosen.map((c) => c.render())) });
  }
  return out;
}

/** Recursively expands nested SoundDef containers (`random`/`switch`/`layer`, depth <= 4) covering EVERY nested variant! */
function expandDefVariants(id: string, def: SoundDef, ctx: AudioResolveCtx, outerGain = 1, depth = 0): ReadonlyArray<RenderableSoundVariant> {
  if (depth > MAX_PREVIEW_NEST_DEPTH) {
    throw new RangeError(`SoundDef container nesting exceeds max depth (${String(MAX_PREVIEW_NEST_DEPTH)}) at "${id}"`);
  }
  if (isLayeredDef(def) || isUrlDef(def)) {
    return [{ label: id, render: () => renderLeafStereo(def, outerGain, ctx) }];
  }
  const g = outerGain * (def.gain ?? 1);
  if (def.kind === "layer") {
    const partLists = def.parts.map((part, idx) => expandDefVariants(`${id}:p${String(idx)}`, part, ctx, g, depth + 1));
    return combineLayerPartVariants(id, partLists);
  }
  const out: RenderableSoundVariant[] = [];
  if (def.kind === "random") {
    for (let idx = 0; idx < def.variants.length; idx += 1) {
      const child = def.variants[idx];
      if (child !== undefined) out.push(...expandDefVariants(`${id}#${String(idx)}`, child, ctx, g, depth + 1));
    }
    return out;
  }
  for (const [caseKey, child] of Object.entries(def.cases)) {
    out.push(...expandDefVariants(`${id}#${caseKey}`, child, ctx, g, depth + 1));
  }
  return out;
}

type Rgb = readonly [number, number, number];

function putPx(rgba: Uint8Array, x: number, y: number, rgb: Rgb): void {
  if (x < 0 || x >= IMG_W || y < 0 || y >= IMG_H) return;
  const o = (y * IMG_W + x) * 4;
  rgba[o] = rgb[0]; rgba[o + 1] = rgb[1]; rgba[o + 2] = rgb[2]; rgba[o + 3] = 255;
}

function fillRect(rgba: Uint8Array, rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }, rgb: Rgb): void {
  for (let py = rect.y; py < rect.y + rect.h; py += 1) {
    for (let px = rect.x; px < rect.x + rect.w; px += 1) putPx(rgba, px, py, rgb);
  }
}

function magmaColor(norm: number): Rgb {
  const t = Math.max(0, Math.min(1, norm));
  if (t < 0.25) {
    const u = t / 0.25;
    return [Math.round(14 + u * 54), Math.round(16 + u * 10), Math.round(28 + u * 78)];
  }
  if (t < 0.55) {
    const u = (t - 0.25) / 0.30;
    return [Math.round(68 + u * 124), Math.round(26 + u * 30), Math.round(106 + u * 18)];
  }
  if (t < 0.82) {
    const u = (t - 0.55) / 0.27;
    return [Math.round(192 + u * 56), Math.round(56 + u * 108), Math.round(124 - u * 84)];
  }
  const u = (t - 0.82) / 0.18;
  return [Math.round(248 + u * 7), Math.round(164 + u * 84), Math.round(40 + u * 170)];
}

function toChannels(pcm: Float32Array | StereoPcm): { readonly channels: ReadonlyArray<Float32Array>; readonly length: number } {
  if (pcm instanceof Float32Array) return { channels: [pcm], length: pcm.length };
  return { channels: [pcm.left, pcm.right], length: Math.min(pcm.left.length, pcm.right.length) };
}

function scanWaveSpan(channels: ReadonlyArray<Float32Array>, i0: number, i1: number, n: number): { readonly min: number; readonly max: number } {
  const mm = { min: 1, max: -1 };
  const lim = Math.min(i1, n);
  for (const ch of channels) {
    for (let i = i0; i < lim; i += 1) {
      const s = ch[i] ?? 0;
      if (!Number.isFinite(s)) continue;
      if (s < mm.min) mm.min = s;
      if (s > mm.max) mm.max = s;
    }
  }
  return mm;
}

function drawWaveformPanel(rgba: Uint8Array, pcm: Float32Array | StereoPcm): void {
  fillRect(rgba, { x: PAD_X, y: WAVE_TOP, w: PLOT_W, h: WAVE_BOT - WAVE_TOP }, [15, 19, 28]);
  const midY = Math.floor((WAVE_TOP + WAVE_BOT) * 0.5);
  const halfH = Math.floor((WAVE_BOT - WAVE_TOP) * 0.46);
  const gridMid: Rgb = [44, 52, 68];
  const gridHalf: Rgb = [26, 32, 44];
  for (let x = PAD_X; x < PAD_X + PLOT_W; x += 1) {
    putPx(rgba, x, midY, gridMid);
    putPx(rgba, x, midY - Math.round(halfH * 0.5), gridHalf);
    putPx(rgba, x, midY + Math.round(halfH * 0.5), gridHalf);
  }
  const { channels, length: n } = toChannels(pcm);
  if (n > 0) {
    for (let col = 0; col < PLOT_W; col += 1) {
      const i0 = Math.floor((col * n) / PLOT_W);
      const i1 = Math.max(i0 + 1, Math.floor(((col + 1) * n) / PLOT_W));
      const mm = scanWaveSpan(channels, i0, i1, n);
      const yHi = Math.max(WAVE_TOP, Math.min(WAVE_BOT - 1, midY - Math.round(mm.max * halfH)));
      const yLo = Math.max(WAVE_TOP, Math.min(WAVE_BOT - 1, midY - Math.round(mm.min * halfH)));
      const clipped = Math.abs(mm.max) >= 0.99 || Math.abs(mm.min) >= 0.99;
      const rgb: Rgb = clipped ? [255, 76, 76] : [82, 224, 240];
      for (let y = yHi; y <= yLo; y += 1) putPx(rgba, PAD_X + col, y, rgb);
    }
  }
  // Draw labels LAST so loud t=0 attacks never paint over them!
  const dims = { w: IMG_W, h: IMG_H };
  drawBitmapLabel(rgba, dims, { x: PAD_X + 6, y: WAVE_TOP + 6 }, "0DB", [210, 224, 244]);
  drawBitmapLabel(rgba, dims, { x: PAD_X + 6, y: midY - Math.round(halfH * 0.5) - 3 }, "-6DB", [170, 188, 214]);
}

function accumulateFrameMagSq(
  channels: ReadonlyArray<Float32Array>,
  n: number,
  start: number,
  scratch: { readonly re: Float64Array; readonly im: Float64Array; readonly magSq: Float64Array },
): void {
  const fftN = scratch.re.length;
  scratch.magSq.fill(0);
  for (const ch of channels) {
    for (let i = 0; i < fftN; i += 1) {
      const idx = start + i;
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (fftN - 1));
      const raw = idx >= 0 && idx < n ? (ch[idx] ?? 0) : 0;
      scratch.re[i] = Number.isFinite(raw) ? raw * w : 0;
      scratch.im[i] = 0;
    }
    fftRadix2(scratch.re, scratch.im);
    for (let bin = 1; bin < fftN / 2; bin += 1) {
      scratch.magSq[bin] = (scratch.magSq[bin] ?? 0) + (scratch.re[bin] ?? 0) ** 2 + (scratch.im[bin] ?? 0) ** 2;
    }
  }
}

function drawSpecBandDividers(rgba: Uint8Array, panelH: number, minHz: number, maxHz: number, logSpan: number): void {
  const divRgb: Rgb = [180, 195, 220];
  const dims = { w: IMG_W, h: IMG_H };
  const rowOf = (hz: number): number => Math.round((1 - Math.log(hz / minHz) / logSpan) * (panelH - 1));
  for (const bandHz of [80, 300, 2500]) {
    if (bandHz <= minHz || bandHz >= maxHz) continue;
    const row = rowOf(bandHz);
    for (let x = PAD_X; x < PAD_X + PLOT_W; x += 4) putPx(rgba, x, SPEC_TOP + row, divRgb);
  }
  const bandLabels: ReadonlyArray<readonly [string, number]> = [
    ["HIGH", Math.min(maxHz * 0.72, 6500)],
    ["MID", 950],
    ["LOW", 155],
    ["SUB", 48],
  ];
  for (const [label, hz] of bandLabels) {
    if (hz <= minHz || hz >= maxHz) continue;
    drawBitmapLabel(rgba, dims, { x: PAD_X + 6, y: SPEC_TOP + Math.max(4, Math.min(panelH - 12, rowOf(hz) - 3)) }, label);
  }
  // Right-edge dB color scale reference ticks
  drawBitmapLabel(rgba, dims, { x: PAD_X + PLOT_W - 26, y: SPEC_TOP + 6 }, "0DB", [255, 232, 160]);
  drawBitmapLabel(rgba, dims, { x: PAD_X + PLOT_W - 38, y: SPEC_TOP + Math.floor(panelH * 0.5) - 3 }, "-36DB", [230, 130, 120]);
  drawBitmapLabel(rgba, dims, { x: PAD_X + PLOT_W - 38, y: SPEC_BOT - 14 }, "-72DB", [145, 160, 200]);
}

function drawSpectrogramPanel(rgba: Uint8Array, pcm: Float32Array | StereoPcm, sr: number): void {
  const panelH = SPEC_BOT - SPEC_TOP;
  fillRect(rgba, { x: PAD_X, y: SPEC_TOP, w: PLOT_W, h: panelH }, [14, 16, 28]);
  const { channels, length: n } = toChannels(pcm);
  const fftN = 1024;
  const scratch = { re: new Float64Array(fftN), im: new Float64Array(fftN), magSq: new Float64Array(fftN / 2) };
  const minHz = 30;
  const maxHz = Math.min(16_000, sr * 0.49);
  const logSpan = Math.log(maxHz / minHz);
  const cols = Math.min(PLOT_W, 320);
  const colW = PLOT_W / cols;
  for (let c = 0; c < cols; c += 1) {
    const start = Math.floor(((c + 0.5) / cols) * n) - (fftN >> 1);
    accumulateFrameMagSq(channels, n, start, scratch);
    const x0 = PAD_X + Math.floor(c * colW);
    const x1 = Math.min(PAD_X + PLOT_W, PAD_X + Math.max(Math.floor((c + 1) * colW), Math.floor(c * colW) + 1));
    for (let row = 0; row < panelH; row += 1) {
      const hz = minHz * Math.exp((1 - row / Math.max(1, panelH - 1)) * logSpan);
      const bin = Math.max(1, Math.min(fftN / 2 - 1, Math.round((hz * fftN) / sr)));
      const mag = Math.sqrt((scratch.magSq[bin] ?? 0) / channels.length) / (fftN * 0.25);
      const db = mag <= 1e-6 ? -96 : 20 * Math.log10(mag);
      const rgb = magmaColor((db + 72) / 72);
      for (let x = x0; x < x1; x += 1) putPx(rgba, x, SPEC_TOP + row, rgb);
    }
  }
  drawSpecBandDividers(rgba, panelH, minHz, maxHz, logSpan);
}

export function renderSoundSpectrogramPng(pcm: Float32Array | StereoPcm, sampleRate = 44100): Uint8Array {
  const rgba = new Uint8Array(IMG_W * IMG_H * 4);
  fillRect(rgba, { x: 0, y: 0, w: IMG_W, h: IMG_H }, [10, 12, 18]);
  drawWaveformPanel(rgba, pcm);
  drawSpectrogramPanel(rgba, pcm, sampleRate);
  return encodePng(rgba, IMG_W, IMG_H, false, IMG_W * 4);
}

function selectPreviewVariant(
  catalog: ReadonlyMap<string, SoundDef>,
  soundId: string,
  ctx: AudioResolveCtx,
  filePath: string,
): RenderableSoundVariant {
  const hashPos = soundId.indexOf("#");
  const baseKey = hashPos >= 0 ? soundId.slice(0, hashPos) : soundId;
  const variantTag = hashPos >= 0 ? soundId.slice(hashPos + 1) : undefined;
  const entry: readonly [string, SoundDef] | undefined = baseKey === "*"
    ? Array.from(catalog.entries())[0]
    : (() => { const d = catalog.get(baseKey); return d === undefined ? undefined : [baseKey, d]; })();
  if (entry === undefined) {
    const avail = Array.from(catalog.keys()).join(", ") || "(none)";
    throw new RangeError(`Sound "${soundId}" not found in "${filePath}". Available: ${avail}`);
  }
  const variants = expandDefVariants(entry[0], entry[1], ctx);
  const chosen = variantTag === undefined
    ? variants[0]
    : variants.find((v) => v.label === `${entry[0]}#${variantTag}`);
  if (chosen === undefined) {
    throw new RangeError(`Sound variant "${soundId}" not found. Available: ${variants.map((v) => v.label).join(", ")}`);
  }
  return chosen;
}

function toStructuredMetrics(rep: ReturnType<typeof inspectAudioPcm>) {
  return {
    rmsDb: rep.rmsDb,
    peakDb: rep.peakDb,
    crest: rep.crestDb,
    dc: rep.dcOffset,
    zcrHz: rep.zcrHz,
    bands: rep.bands,
    durationSec: rep.durationSec,
  };
}

export async function runPreviewSoundDetailed(
  filePath: string,
  soundId: string,
  outPath: string,
  opts?: { readonly sampleRate?: number; readonly publicDir?: string },
): Promise<{ readonly summary: string; readonly metrics: Readonly<Record<string, unknown>> }> {
  const abs = resolve(filePath);
  const sampleRate = opts?.sampleRate ?? (isAudioFilePath(abs) ? readWavSampleRate(abs) : undefined) ?? 44100;
  const resolved: { readonly label: string; readonly pcm: Float32Array | StereoPcm } = isAudioFilePath(abs)
    ? { label: soundId === "*" ? filePath : soundId, pcm: decodeLocalStereoAudioViaFfmpeg(abs, sampleRate, undefined, opts?.publicDir) }
    : await (async () => {
        const mod: unknown = await import(pathToFileURL(abs).href);
        if (!Predicate.isObject(mod)) throw new RangeError(`Audio preview file "${filePath}" did not export an object`);
        const ctx: AudioResolveCtx = { baseDir: dirname(abs), sampleRate, ...(opts?.publicDir === undefined ? {} : { publicDir: opts.publicDir }) };
        const chosen = selectPreviewVariant(collectModuleSounds(mod), soundId, ctx, filePath);
        return { label: chosen.label, pcm: chosen.render().stereo };
      })();
  const report = inspectAudioPcm(resolved.pcm, sampleRate);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, renderSoundSpectrogramPng(resolved.pcm, sampleRate));
  return {
    summary: `[kairos preview sound] id=${resolved.label} ${report.summary} out=${outPath}`,
    metrics: { id: resolved.label, sampleRate, ...toStructuredMetrics(report), issues: report.issues },
  };
}

export async function runPreviewSound(
  filePath: string,
  soundId: string,
  outPath: string,
  opts?: { readonly sampleRate?: number; readonly publicDir?: string },
): Promise<string> {
  return (await runPreviewSoundDetailed(filePath, soundId, outPath, opts)).summary;
}

function auditOneVariant(
  variant: RenderableSoundVariant,
  sampleRate: number,
  issues: DoctorIssue[],
  sounds: DoctorAudioSoundMetrics[],
): void {
  try {
    const rendered = variant.render();
    const rep = inspectAudioPcm(rendered.stereo, sampleRate);
    const localIssues = [...rep.issues];
    for (const code of rep.issues) issues.push({ code, object: variant.label, message: rep.summary });
    if (rendered.preScaledClipped && !rep.issues.includes("clipping")) {
      localIssues.push("clipping");
      issues.push({ code: "clipping", object: variant.label, message: `pre-outer-gain leaf clipped (${rep.summary})` });
    }
    sounds.push({ id: variant.label, ok: localIssues.length === 0, issues: localIssues, metrics: toStructuredMetrics(rep) });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    issues.push({ code: "load_error", object: variant.label, message: msg });
    sounds.push({ id: variant.label, ok: false, issues: ["load_error"] });
  }
}

function auditCatalogEntry(
  id: string,
  def: SoundDef,
  ctx: AudioResolveCtx,
  out: { readonly issues: DoctorIssue[]; readonly sounds: DoctorAudioSoundMetrics[] },
): number {
  try {
    validateSoundDef(def, 0, id);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    out.issues.push({ code: "invalid_def", object: id, message: msg });
    out.sounds.push({ id, ok: false, issues: ["invalid_def"] });
    return 1;
  }
  const variants = expandDefVariants(id, def, ctx);
  for (const variant of variants) auditOneVariant(variant, ctx.sampleRate, out.issues, out.sounds);
  return variants.length;
}

export async function runDoctorAudio(
  filePath: string,
  opts?: { readonly sampleRate?: number; readonly publicDir?: string },
): Promise<DoctorReport> {
  const abs = resolve(filePath);
  const sampleRate = opts?.sampleRate ?? (isAudioFilePath(abs) ? readWavSampleRate(abs) : undefined) ?? 44100;
  const issues: DoctorIssue[] = [];
  const sounds: DoctorAudioSoundMetrics[] = [];
  if (isAudioFilePath(abs)) {
    const pcm = decodeLocalStereoAudioViaFfmpeg(abs, sampleRate, undefined, opts?.publicDir);
    const rep = inspectAudioPcm(pcm, sampleRate);
    for (const code of rep.issues) issues.push({ code, object: filePath, message: rep.summary });
    sounds.push({ id: filePath, ok: rep.issues.length === 0, issues: rep.issues, metrics: toStructuredMetrics(rep) });
    return { ok: issues.length === 0, summary: `[kairos doctor audio] ${filePath} ${rep.summary}`, issues, sounds };
  }
  const mod: unknown = await import(pathToFileURL(abs).href);
  if (!Predicate.isObject(mod)) throw new RangeError(`Audio doctor file "${filePath}" did not export an object`);
  const catalog = collectModuleSounds(mod);
  if (catalog.size === 0) throw new RangeError(`No SoundDef exports found in "${filePath}"`);
  const ctx: AudioResolveCtx = { baseDir: dirname(abs), sampleRate, ...(opts?.publicDir === undefined ? {} : { publicDir: opts.publicDir }) };
  const checked = { count: 0 };
  for (const [id, def] of catalog) checked.count += auditCatalogEntry(id, def, ctx, { issues, sounds });
  return {
    ok: issues.length === 0,
    summary: `[kairos doctor audio] checked=${String(checked.count)} issues=${String(issues.length)}`,
    issues,
    sounds,
  };
}
