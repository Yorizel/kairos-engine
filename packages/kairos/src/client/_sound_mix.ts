// Internal Sound Engine v2 shared stereo mixer, spatial panner, WAV encoder (mono + stereo), and offline SoundRecorder.
// Shared spatial math guarantees 1:1 parity between live WebAudio and offline `kairos shot` video audio!

import type { Vec3 } from "../protocol/volume.ts";
import { makeClientRng } from "./_rng.ts";
import { biquadCoeffs, cueSeedFor, renderSoundPcm, resolveSoundLeaves, runFdnReverb } from "./_sound_dsp.ts";
import type {
  BusConfig,
  LayeredSoundDef,
  SoundBusId,
  SoundDef,
  SoundLoopHandle,
  SoundLoopOptions,
  SoundPlayOptions,
  SoundSink,
  SoundTrackData,
  SoundTrackEvent,
  SoundTrackListenerSample,
  SoundTrackLoop,
  SoundTrackLoopSample,
  StereoPcm,
  UrlSoundDef,
} from "./_sound_types.ts";

export interface MixSoundTrackOptions {
  readonly sampleRate?: number;
  readonly seed?: number;
  readonly buses?: Readonly<Partial<Record<SoundBusId, BusConfig>>>;
  readonly masterGain?: number;
  readonly reverbTimeSec?: number;
  readonly listener?: { readonly pos: Vec3; readonly forward: Vec3 };
  readonly listeners?: ReadonlyArray<SoundTrackListenerSample>;
  readonly loops?: ReadonlyArray<SoundTrackLoop>;
  readonly decodeUrl?: (url: string, sampleRate: number) => Float32Array;
}

export const DEFAULT_MASTER_GAIN = 0.85;
export const safePosRate = (rate: number | undefined): number => (rate !== undefined && Number.isFinite(rate) && rate > 0 ? rate : 1);
export const safeGain = (gain: number | undefined): number => (gain !== undefined && Number.isFinite(gain) && gain >= 0 ? gain : 1);

const floatToI16 = (v: number): number => {
  const c = Math.max(-1, Math.min(1, v));
  return c < 0 ? Math.round(c * 0x8000) : Math.round(c * 0x7fff);
};

/** Shared stereo constant-power pan & inverse-distance rolloff (exact parity between live WebAudio & offline mixer!). */
export function computeSpatialGains(
  src: { readonly x?: number; readonly y?: number; readonly z?: number } | undefined,
  listenerPos: Vec3,
  listenerFwd: Vec3,
): { readonly left: number; readonly right: number; readonly pan: number; readonly atten: number } {
  if (src?.x === undefined || src.y === undefined || src.z === undefined) {
    return { left: 1, right: 1, pan: 0, atten: 1 };
  }
  const dx = src.x - listenerPos.x;
  const dy = src.y - listenerPos.y;
  const dz = src.z - listenerPos.z;
  const dist = Math.hypot(dx, dy, dz);
  const atten = 1 / (1 + Math.max(0, dist - 1.5) * 0.14);
  const rx = -listenerFwd.z;
  const rz = listenerFwd.x;
  const rLen = Math.hypot(rx, rz) || 1;
  const pan = dist > 1e-4 ? Math.max(-1, Math.min(1, ((dx * rx + dz * rz) / rLen) / Math.max(1, dist))) : 0;
  const angle = (pan + 1) * Math.PI * 0.25;
  return { left: Math.cos(angle) * atten, right: Math.sin(angle) * atten, pan, atten };
}

function mixMonoResampledStereo(
  dstL: Float32Array,
  dstR: Float32Array,
  pcm: Float32Array,
  params: { readonly start: number; readonly rate: number; readonly gainL: number; readonly gainR: number },
): void {
  const outLen = Math.floor(pcm.length / params.rate);
  for (let i = 0; i < outLen; i += 1) {
    const d = params.start + i;
    if (d < 0) continue;
    if (d >= dstL.length) break;
    const srcF = i * params.rate;
    const s0 = Math.floor(srcF);
    const frac = srcF - s0;
    const sample = (pcm[s0] ?? 0) * (1 - frac) + (pcm[Math.min(pcm.length - 1, s0 + 1)] ?? 0) * frac;
    dstL[d] = (dstL[d] ?? 0) + sample * params.gainL;
    dstR[d] = (dstR[d] ?? 0) + sample * params.gainR;
  }
}

function applyHpfInPlace(buf: Float32Array, cutoffHz: number, sr: number): void {
  if (cutoffHz <= 10) return;
  const c = biquadCoeffs("highpass", cutoffHz, Math.SQRT1_2, sr);
  const st = { x1: 0, x2: 0, y1: 0, y2: 0 };
  for (let i = 0; i < buf.length; i += 1) {
    const x = buf[i] ?? 0;
    const y = c.b0 * x + c.b1 * st.x1 + c.b2 * st.x2 - c.a1 * st.y1 - c.a2 * st.y2;
    st.x2 = st.x1; st.x1 = x; st.y2 = st.y1; st.y1 = y;
    buf[i] = y;
  }
}

function stampDuckEnvelope(env: Float32Array, atSec: number, duck: { readonly db: number; readonly riseSec?: number; readonly holdSec?: number; readonly releaseSec?: number }, sr: number): void {
  const minGain = Math.pow(10, -Math.abs(duck.db) / 20);
  const rise = Math.max(1, Math.floor((duck.riseSec ?? 0.015) * sr));
  const hold = Math.max(0, Math.floor((duck.holdSec ?? 0.08) * sr));
  const rel = Math.max(1, Math.floor((duck.releaseSec ?? 0.25) * sr));
  const start = Math.max(0, Math.floor(atSec * sr));
  const total = rise + hold + rel;
  for (let i = 0; i < total; i += 1) {
    const idx = start + i;
    if (idx >= env.length) break;
    const g = i < rise ? 1 - (1 - minGain) * (i / rise) : i < rise + hold ? minGain : minGain + (1 - minGain) * ((i - rise - hold) / rel);
    if (g < (env[idx] ?? 1)) env[idx] = g;
  }
}

interface BusBuffers { readonly left: Float32Array; readonly right: Float32Array; readonly duck: Float32Array }

const DEFAULT_LISTENER: { readonly pos: Vec3; readonly forward: Vec3 } = {
  pos: { x: 0, y: 0, z: 0 },
  forward: { x: 0, y: 0, z: -1 },
};

function listenerAtSec(
  tSec: number,
  fallback: { readonly pos: Vec3; readonly forward: Vec3 },
  samples: ReadonlyArray<SoundTrackListenerSample> | undefined,
): { readonly pos: Vec3; readonly forward: Vec3 } {
  if (samples === undefined || samples.length === 0) return fallback;
  const chosen: { cur: { readonly pos: Vec3; readonly forward: Vec3 } } = { cur: samples[0] ?? fallback };
  for (let i = 1; i < samples.length; i += 1) {
    const s = samples[i];
    if (s === undefined || s.atSec > tSec) break;
    chosen.cur = s;
  }
  return chosen.cur;
}

function advanceTimeCursor(list: ReadonlyArray<{ readonly atSec: number }> | undefined, cursor: number, t: number): number {
  if (list === undefined || list.length === 0) return 0;
  const st = { c: cursor };
  while (st.c + 1 < list.length && (list[st.c + 1]?.atSec ?? Infinity) <= t) st.c += 1;
  return st.c;
}

function mixLoopTrackInto(
  bus: BusBuffers,
  pcm: Float32Array,
  loop: SoundTrackLoop,
  ctx: { readonly fallbackListener: { readonly pos: Vec3; readonly forward: Vec3 }; readonly listeners: ReadonlyArray<SoundTrackListenerSample> | undefined; readonly sr: number; readonly extraGain: number },
): void {
  if (pcm.length === 0) return;
  const sIdx = Math.max(0, Math.floor(loop.startSec * ctx.sr));
  const eIdx = Math.min(bus.left.length, Math.floor(loop.endSec * ctx.sr));
  const st = { phase: 0, cursor: 0, lCursor: 0 };
  for (let i = sIdx; i < eIdx; i += 1) {
    const t = i / ctx.sr;
    st.cursor = advanceTimeCursor(loop.samples, st.cursor, t);
    st.lCursor = advanceTimeCursor(ctx.listeners, st.lCursor, t);
    const cur = loop.samples[st.cursor];
    const g = (cur?.gain ?? 1) * ctx.extraGain;
    const r = safePosRate(cur?.rate);
    const l = ctx.listeners?.[st.lCursor] ?? ctx.fallbackListener;
    const sp = computeSpatialGains(cur, l.pos, l.forward);
    const s0 = Math.floor(st.phase) % pcm.length;
    const frac = st.phase - Math.floor(st.phase);
    const sample = (pcm[s0] ?? 0) * (1 - frac) + (pcm[(s0 + 1) % pcm.length] ?? 0) * frac;
    bus.left[i] = (bus.left[i] ?? 0) + sample * g * sp.left;
    bus.right[i] = (bus.right[i] ?? 0) + sample * g * sp.right;
    st.phase = (st.phase + r) % pcm.length;
  }
}

const ALL_SUB_BUSES: ReadonlyArray<Exclude<SoundBusId, "master">> = ["sfx", "ui", "music", "ambience"];

interface MixContext {
  readonly defs: Readonly<Record<string, SoundDef>>;
  readonly busMap: Map<Exclude<SoundBusId, "master">, BusBuffers>;
  readonly busConfigs: Readonly<Partial<Record<SoundBusId, BusConfig>>> | undefined;
  readonly revInL: Float32Array;
  readonly revInR: Float32Array;
  readonly fallbackListener: { readonly pos: Vec3; readonly forward: Vec3 };
  readonly listeners: ReadonlyArray<SoundTrackListenerSample> | undefined;
  readonly sr: number;
  readonly nextUnit: () => number;
  readonly loadLeaf: (key: string, leaf: LayeredSoundDef | UrlSoundDef) => Float32Array;
}

function applyEventDucking(ctx: MixContext, def: SoundDef, atSec: number): void {
  if (def.duck === undefined) return;
  for (const targetBus of def.duck.targets) {
    const tb = ctx.busMap.get(targetBus);
    if (tb !== undefined) stampDuckEnvelope(tb.duck, atSec, def.duck, ctx.sr);
  }
}

function mixEventLeaves(
  ctx: MixContext,
  bus: BusBuffers,
  def: SoundDef,
  ev: SoundTrackEvent,
  params: { readonly start: number; readonly rate: number; readonly evGain: number; readonly revSend: number; readonly sp: { readonly left: number; readonly right: number } },
): void {
  for (const { key, leaf, gainMul, pitchJitter, gainJitter } of resolveSoundLeaves(ev.id, def, ev.variant, ctx.nextUnit)) {
    const pcm = ctx.loadLeaf(key, leaf);
    // Deterministic seeded pitchJitter & gainJitter matching live SoundBank defaults & draw order (honoring nested container overrides!).
    const pj = pitchJitter ?? 0.04;
    const gj = gainJitter ?? 0.05;
    const leafRate = Math.max(0.1, params.rate * (1 + (ctx.nextUnit() * 2 - 1) * pj));
    const leafGain = ("url" in leaf ? (leaf.gain ?? 1) : 1) * gainMul * Math.max(0, 1 + (ctx.nextUnit() * 2 - 1) * gj);
    const gL = params.evGain * leafGain * params.sp.left;
    const gR = params.evGain * leafGain * params.sp.right;
    mixMonoResampledStereo(bus.left, bus.right, pcm, { start: params.start, rate: leafRate, gainL: gL, gainR: gR });
    if (params.revSend > 0) {
      mixMonoResampledStereo(ctx.revInL, ctx.revInR, pcm, { start: params.start, rate: leafRate, gainL: gL * params.revSend, gainR: gR * params.revSend });
    }
  }
}

function mixSingleEvent(ctx: MixContext, ev: SoundTrackEvent): void {
  const def = ctx.defs[ev.id];
  if (def === undefined) throw new RangeError(`Unknown sound id "${ev.id}" in mixSoundTrackPcm`);
  if (!Number.isFinite(ev.atSec) || ev.atSec < 0) return;
  const busId = ev.bus ?? def.bus ?? "sfx";
  const bus = ctx.busMap.get(busId);
  if (bus === undefined) return;
  applyEventDucking(ctx, def, ev.atSec);
  const l = listenerAtSec(ev.atSec, ctx.fallbackListener, ctx.listeners);
  const busGain = ctx.busConfigs?.[busId]?.gain ?? 1;
  mixEventLeaves(ctx, bus, def, ev, {
    start: Math.floor(ev.atSec * ctx.sr),
    rate: safePosRate(ev.rate),
    evGain: safeGain(ev.gain),
    revSend: Math.max(0, Math.min(1, def.reverbSend ?? 0)) * busGain,
    sp: computeSpatialGains(ev, l.pos, l.forward),
  });
}

function accumulateOneBus(outL: Float32Array, outR: Float32Array, b: BusBuffers, cfg: BusConfig | undefined, sr: number): void {
  if (cfg?.hpfHz !== undefined && cfg.hpfHz > 10) {
    applyHpfInPlace(b.left, cfg.hpfHz, sr);
    applyHpfInPlace(b.right, cfg.hpfHz, sr);
  }
  const bg = cfg?.gain ?? 1;
  for (let i = 0; i < outL.length; i += 1) {
    const dg = bg * (b.duck[i] ?? 1);
    outL[i] = (outL[i] ?? 0) + (b.left[i] ?? 0) * dg;
    outR[i] = (outR[i] ?? 0) + (b.right[i] ?? 0) * dg;
  }
}

const LIMITER_CEILING = Math.pow(10, -1 / 20); // -1.0 dBFS (~0.89125): leaves headroom for AAC encoding!

// Sample-rate-invariant 5 Hz DC blocker (< 0.05 dB loss at 48 Hz across 8..96 kHz, zero sub-punch loss!).
function applyDcBlockerInPlace(buf: Float32Array, sr: number): void {
  const r = Math.exp((-2 * Math.PI * 5) / sr);
  const st = { x1: 0, y1: 0 };
  for (let i = 0; i < buf.length; i += 1) {
    const x = buf[i] ?? 0;
    const y = x - st.x1 + r * st.y1;
    st.x1 = x;
    st.y1 = y;
    buf[i] = y;
  }
}

function smoothLimiterGain(gain: Float32Array, sr: number): void {
  const n = gain.length;
  const laSamples = Math.max(1, Math.round(0.003 * sr));
  const attStep = 1 / laSamples;
  for (let i = n - 2; i >= 0; i -= 1) {
    const prev = (gain[i + 1] ?? 1) + attStep;
    if (prev < (gain[i] ?? 1)) gain[i] = prev;
  }
  const relCoeff = Math.exp(-1 / Math.max(1, 0.060 * sr));
  for (let i = 1; i < n; i += 1) {
    const rel = 1 - (1 - (gain[i - 1] ?? 1)) * relCoeff;
    if (rel < (gain[i] ?? 1)) gain[i] = rel;
  }
}

// Studio O(N) zero-latency-shift stereo-linked Lookahead Sample-Peak Limiter (-1.0 dBFS ceiling, 3 ms lookahead attack, 60 ms release, zero hard clipping!).
function limitStereoMaster(outL: Float32Array, outR: Float32Array, masterGain: number, sr: number): StereoPcm {
  applyDcBlockerInPlace(outL, sr);
  applyDcBlockerInPlace(outR, sr);
  const n = outL.length;
  const gain = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const l = (outL[i] ?? 0) * masterGain;
    const r = (outR[i] ?? 0) * masterGain;
    outL[i] = l;
    outR[i] = r;
    const pk = Math.max(Math.abs(l), Math.abs(r));
    gain[i] = pk > LIMITER_CEILING ? LIMITER_CEILING / pk : 1;
  }
  smoothLimiterGain(gain, sr);
  for (let i = 0; i < n; i += 1) {
    const g = gain[i] ?? 1;
    outL[i] = (outL[i] ?? 0) * g;
    outR[i] = (outR[i] ?? 0) * g;
  }
  return { left: outL, right: outR };
}

function mixWetReverbInto(
  out: { readonly left: Float32Array; readonly right: Float32Array },
  revIn: { readonly left: Float32Array; readonly right: Float32Array },
  rt60: number,
  sr: number,
): void {
  if (!revIn.left.some((v) => v !== 0) && !revIn.right.some((v) => v !== 0)) return;
  const wet = runFdnReverb(revIn.left, revIn.right, rt60, sr);
  for (let i = 0; i < out.left.length; i += 1) {
    out.left[i] = (out.left[i] ?? 0) + (wet.left[i] ?? 0);
    out.right[i] = (out.right[i] ?? 0) + (wet.right[i] ?? 0);
  }
}

function finalizeMixBuses(
  busMap: Map<Exclude<SoundBusId, "master">, BusBuffers>,
  revInL: Float32Array,
  revInR: Float32Array,
  options: MixSoundTrackOptions,
  sr: number,
): StereoPcm {
  const totalSamples = revInL.length;
  const outL = new Float32Array(totalSamples);
  const outR = new Float32Array(totalSamples);
  for (const bId of ALL_SUB_BUSES) {
    const b = busMap.get(bId);
    if (b !== undefined) accumulateOneBus(outL, outR, b, options.buses?.[bId], sr);
  }
  mixWetReverbInto({ left: outL, right: outR }, { left: revInL, right: revInR }, options.reverbTimeSec ?? 0.65, sr);
  return limitStereoMaster(outL, outR, options.buses?.master?.gain ?? options.masterGain ?? DEFAULT_MASTER_GAIN, sr);
}

function createBusBuffers(totalSamples: number): Map<Exclude<SoundBusId, "master">, BusBuffers> {
  const busMap = new Map<Exclude<SoundBusId, "master">, BusBuffers>();
  for (const b of ALL_SUB_BUSES) {
    const duck = new Float32Array(totalSamples);
    duck.fill(1);
    busMap.set(b, { left: new Float32Array(totalSamples), right: new Float32Array(totalSamples), duck });
  }
  return busMap;
}

function mixAllLoops(ctx: MixContext, loops: ReadonlyArray<SoundTrackLoop> | undefined): void {
  for (const loop of loops ?? []) {
    const def = ctx.defs[loop.id];
    if (def === undefined) throw new RangeError(`Unknown loop sound id "${loop.id}" in mixSoundTrackPcm`);
    const bus = ctx.busMap.get(loop.bus ?? def.bus ?? "sfx");
    if (bus === undefined) continue;
    for (const { key, leaf, gainMul } of resolveSoundLeaves(loop.id, def, loop.variant, ctx.nextUnit)) {
      const leafGain = ("url" in leaf ? (leaf.gain ?? 1) : 1) * gainMul;
      mixLoopTrackInto(bus, ctx.loadLeaf(key, leaf), loop, {
        fallbackListener: ctx.fallbackListener,
        listeners: ctx.listeners,
        sr: ctx.sr,
        extraGain: leafGain,
      });
    }
  }
}

/** Mixes timed SoundBank cues & continuous loops into stereo PCM with per-bus HPF, sidechain ducking, FDN reverb send, 5 Hz DC blocker & lookahead sample-peak limiter. */
export function mixSoundTrackPcm(
  defs: Readonly<Record<string, SoundDef>>,
  events: ReadonlyArray<SoundTrackEvent>,
  durationSec: number,
  optionsOrRate: number | MixSoundTrackOptions = {},
): StereoPcm {
  const options: MixSoundTrackOptions = typeof optionsOrRate === "number" ? { sampleRate: optionsOrRate } : optionsOrRate;
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new RangeError(`Invalid soundtrack durationSec: ${String(durationSec)}`);
  const sr = options.sampleRate ?? 44100;
  if (!Number.isFinite(sr) || sr < 8000) throw new RangeError(`Invalid soundtrack sampleRate: ${String(sr)}`);
  const totalSamples = Math.max(1, Math.ceil(durationSec * sr));
  const busMap = createBusBuffers(totalSamples);
  const revInL = new Float32Array(totalSamples);
  const revInR = new Float32Array(totalSamples);
  const baseSeed = options.seed ?? 1;
  const rng = makeClientRng(baseSeed);
  const pcmCache = new Map<string, Float32Array>();
  const ctx: MixContext = {
    defs, busMap, busConfigs: options.buses, revInL, revInR,
    fallbackListener: options.listener ?? DEFAULT_LISTENER,
    listeners: options.listeners,
    sr,
    nextUnit: () => rng.next(),
    loadLeaf: (key, leaf) => {
      const cached = pcmCache.get(key);
      if (cached !== undefined) return cached;
      if (!("layers" in leaf)) {
        if (options.decodeUrl === undefined) {
          throw new RangeError(`mixSoundTrackPcm requires options.decodeUrl to render UrlSoundDef "${leaf.url}" (key "${key}")`);
        }
        const decoded = options.decodeUrl(leaf.url, sr);
        pcmCache.set(key, decoded);
        return decoded;
      }
      const pcm = renderSoundPcm(leaf, sr, cueSeedFor(baseSeed, key));
      pcmCache.set(key, pcm);
      return pcm;
    },
  };
  for (const ev of events) mixSingleEvent(ctx, ev);
  mixAllLoops(ctx, options.loops);
  return finalizeMixBuses(busMap, revInL, revInR, options, sr);
}

export interface EncodeWavOptions {
  /** When true, throws RangeError if any input PCM sample exceeds `[-1, 1]` instead of clamping silently. */
  readonly throwOnClip?: boolean;
}

function assertChannelNoClip(buf: Float32Array, ch: string): void {
  for (let i = 0; i < buf.length; i += 1) {
    const v = buf[i] ?? 0;
    if (!Number.isFinite(v) || Math.abs(v) > 1) {
      throw new RangeError(`encodeWav input clipped on ${ch} sample ${String(i)} (${String(v)})`);
    }
  }
}

function assertNoClip(pcm: Float32Array | StereoPcm): void {
  if (pcm instanceof Float32Array) { assertChannelNoClip(pcm, "mono"); return; }
  assertChannelNoClip(pcm.left, "left");
  assertChannelNoClip(pcm.right, "right");
}

/** Encodes mono `Float32Array` OR `StereoPcm` (`{ left, right }`) into a standard 16-bit PCM `.wav` buffer (pass `{ throwOnClip: true }` to refuse out-of-range samples instead of clamping). */
export function encodeWav(pcm: Float32Array | StereoPcm, sampleRate = 44100, options?: EncodeWavOptions): Uint8Array {
  if (options?.throwOnClip === true) assertNoClip(pcm);
  const isStereo = !(pcm instanceof Float32Array);
  const channels = isStereo ? 2 : 1;
  const frames = isStereo ? Math.min(pcm.left.length, pcm.right.length) : pcm.length;
  const dataBytes = frames * channels * 2;
  const bytes = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(bytes);
  const writeStr = (off: number, s: string): void => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF"); view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE"); writeStr(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true);
  writeStr(36, "data"); view.setUint32(40, dataBytes, true);
  if (isStereo) {
    for (let i = 0; i < frames; i += 1) {
      view.setInt16(44 + i * 4, floatToI16(pcm.left[i] ?? 0), true);
      view.setInt16(44 + i * 4 + 2, floatToI16(pcm.right[i] ?? 0), true);
    }
  } else {
    for (let i = 0; i < frames; i += 1) view.setInt16(44 + i * 2, floatToI16(pcm[i] ?? 0), true);
  }
  return new Uint8Array(bytes);
}

function buildTrackEvent(id: string, atSec: number, opts?: SoundPlayOptions): SoundTrackEvent {
  return {
    id,
    atSec,
    ...(opts?.gain === undefined ? {} : { gain: opts.gain }),
    ...(opts?.rate === undefined ? {} : { rate: opts.rate }),
    ...(opts?.variant === undefined ? {} : { variant: opts.variant }),
    ...(opts?.bus === undefined ? {} : { bus: opts.bus }),
    ...(opts?.x === undefined ? {} : { x: opts.x }),
    ...(opts?.y === undefined ? {} : { y: opts.y }),
    ...(opts?.z === undefined ? {} : { z: opts.z }),
  };
}

function copyOptPos(next: SoundLoopOptions, prev?: SoundTrackLoopSample): { readonly x?: number; readonly y?: number; readonly z?: number } {
  const x = next.x ?? prev?.x;
  const y = next.y ?? prev?.y;
  const z = next.z ?? prev?.z;
  return { ...(x === undefined ? {} : { x }), ...(y === undefined ? {} : { y }), ...(z === undefined ? {} : { z }) };
}

function buildLoopSample(atSec: number, next: SoundLoopOptions, prev?: SoundTrackLoopSample): SoundTrackLoopSample {
  return { atSec, gain: next.gain ?? prev?.gain ?? 1, rate: next.rate ?? prev?.rate ?? 1, ...copyOptPos(next, prev) };
}

export interface SoundTrackMetaOptions {
  readonly sampleRate?: number;
  readonly buses?: Readonly<Partial<Record<SoundBusId, BusConfig>>>;
  readonly masterGain?: number;
  readonly reverbTimeSec?: number;
  readonly seed?: number;
}

export interface SoundRecorder extends SoundSink {
  advance(dtSec: number): void;
  toTrack(sampleRateOrOpts?: number | SoundTrackMetaOptions): SoundTrackData;
}

function resolveTrackMeta(
  sampleRateOrOpts: number | SoundTrackMetaOptions,
  defaults: Omit<SoundTrackMetaOptions, "sampleRate"> | undefined,
): Omit<SoundTrackData, "defs" | "events" | "loops" | "listeners" | "durationSec"> {
  const opts: SoundTrackMetaOptions = typeof sampleRateOrOpts === "number" ? { sampleRate: sampleRateOrOpts } : sampleRateOrOpts;
  const buses = opts.buses ?? defaults?.buses;
  const masterGain = opts.masterGain ?? defaults?.masterGain;
  const reverbTimeSec = opts.reverbTimeSec ?? defaults?.reverbTimeSec;
  const seed = opts.seed ?? defaults?.seed;
  return {
    sampleRate: opts.sampleRate ?? 44100,
    ...(buses === undefined ? {} : { buses }),
    ...(masterGain === undefined ? {} : { masterGain }),
    ...(reverbTimeSec === undefined ? {} : { reverbTimeSec }),
    ...(seed === undefined ? {} : { seed }),
  };
}

/** Offline SoundSink recorder for `kairos shot` (exact same `makeSoundStage` / `CuePresenter` code runs live AND offline!). */
export function makeSoundRecorder(
  defs: Readonly<Record<string, SoundDef>>,
  defaults?: Omit<SoundTrackMetaOptions, "sampleRate">,
): SoundRecorder {
  const clock = { sec: 0 };
  const events: SoundTrackEvent[] = [];
  const listeners: SoundTrackListenerSample[] = [];
  const lastPlayed = new Map<string, number>();
  const loops: Array<{
    readonly id: string;
    readonly startSec: number;
    endSec: number;
    readonly variant?: string;
    readonly bus?: Exclude<SoundBusId, "master">;
    readonly samples: SoundTrackLoopSample[];
    active: boolean;
  }> = [];

  function playRecorded(id: string, opts?: SoundPlayOptions): void {
    if (!Object.hasOwn(defs, id)) throw new RangeError(`Unknown sound id "${id}"`);
    const minGap = defs[id]?.minGapSec;
    if (minGap !== undefined && minGap > 0) {
      const prev = lastPlayed.get(id);
      if (prev !== undefined && clock.sec - prev < minGap) return;
      lastPlayed.set(id, clock.sec);
    }
    events.push(buildTrackEvent(id, clock.sec, opts));
  }

  return {
    cues: {
      sound(spec, ctx): void {
        playRecorded(spec.id, {
          ...(spec.gain === undefined ? {} : { gain: spec.gain }),
          ...(spec.rate === undefined ? {} : { rate: spec.rate }),
          ...(spec.variant === undefined ? {} : { variant: spec.variant }),
          ...(spec.positional === true ? { x: ctx.point.x, y: ctx.point.y, z: ctx.point.z } : {}),
        });
      },
    },
    play: playRecorded,
    loop(id, opts): SoundLoopHandle {
      if (!Object.hasOwn(defs, id)) throw new RangeError(`Unknown sound id "${id}"`);
      const rec = {
        id, startSec: clock.sec, endSec: clock.sec,
        ...(opts?.variant === undefined ? {} : { variant: opts.variant }),
        ...(opts?.bus === undefined ? {} : { bus: opts.bus }),
        samples: [buildLoopSample(clock.sec, opts ?? {})],
        active: true,
      };
      loops.push(rec);
      return {
        get active(): boolean { return rec.active; },
        set(next): void {
          if (!rec.active) return;
          rec.samples.push(buildLoopSample(clock.sec, next, rec.samples[rec.samples.length - 1]));
        },
        stop(): void {
          if (!rec.active) return;
          rec.active = false;
          rec.endSec = clock.sec;
        },
      };
    },
    setListener(pos, forward): void {
      listeners.push({ atSec: clock.sec, pos: { x: pos.x, y: pos.y, z: pos.z }, forward: { x: forward.x, y: forward.y, z: forward.z } });
    },
    advance(dtSec): void {
      if (Number.isFinite(dtSec) && dtSec > 0) clock.sec += dtSec;
    },
    toTrack(sampleRateOrOpts: number | SoundTrackMetaOptions = 44100): SoundTrackData {
      const finalizedLoops: SoundTrackLoop[] = [];
      for (const l of loops) {
        finalizedLoops.push({
          id: l.id,
          startSec: l.startSec,
          endSec: l.active ? clock.sec : l.endSec,
          ...(l.variant === undefined ? {} : { variant: l.variant }),
          ...(l.bus === undefined ? {} : { bus: l.bus }),
          samples: l.samples,
        });
      }
      return {
        defs,
        events,
        loops: finalizedLoops,
        ...(listeners.length === 0 ? {} : { listeners: [...listeners] }),
        durationSec: Math.max(0.1, clock.sec),
        ...resolveTrackMeta(sampleRateOrOpts, defaults),
      };
    },
  };
}
