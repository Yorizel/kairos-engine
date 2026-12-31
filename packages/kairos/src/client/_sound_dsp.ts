// Internal Sound Engine v2 DSP: PolyBLEP anti-aliased oscillators, Modal resonator bank, Karplus-Strong plucked strings,
// resonant biquad sweep, ADSR, soft drive, and 8-line Hadamard FDN Reverb (shared live ConvolverNode IR & offline stereo send).

import { hashClientSeed, makeClientRng } from "./_rng.ts";
import type {
  KarplusSourceSpec,
  LayeredSoundDef,
  ModalSourceSpec,
  OscWave,
  SoundDef,
  SoundFilterKind,
  SoundLayer,
  UrlSoundDef,
} from "./_sound_types.ts";

const TWO_PI = Math.PI * 2;
const FDN_PRIMES_MS = [19, 23, 29, 37, 43, 53, 61, 71];

function polyBlep(t: number, dt: number): number {
  if (dt <= 0) return 0;
  if (t < dt) {
    const x = t / dt;
    return x + x - x * x - 1;
  }
  if (t > 1 - dt) {
    const x = (t - 1) / dt;
    return x * x + x + x + 1;
  }
  return 0;
}

/** Anti-aliased PolyBLEP oscillator sample (eliminates harsh Atari aliasing on sawtooth/square/triangle!). */
export function polyBlepOsc(wave: OscWave, phaseRad: number, phaseIncNorm: number): number {
  const p = ((phaseRad % TWO_PI) + TWO_PI) % TWO_PI;
  const u = p / TWO_PI;
  switch (wave) {
    case "sine": return Math.sin(p);
    case "sawtooth": return 2 * u - 1 - polyBlep(u, phaseIncNorm);
    case "square": {
      const sq = u < 0.5 ? 1 : -1;
      return sq + polyBlep(u, phaseIncNorm) - polyBlep((u + 0.5) % 1, phaseIncNorm);
    }
    case "triangle": {
      const tri = u < 0.25 ? u * 4 : u < 0.75 ? 2 - u * 4 : u * 4 - 4;
      // Soft-round corners near peaks to damp upper harmonics cleanly
      return tri * (1 - 0.12 * Math.min(1, phaseIncNorm * 16));
    }
  }
}

interface EnvParams { readonly a: number; readonly d: number; readonly s: number; readonly r: number }

function adsrEnv(t: number, dur: number, e: EnvParams): number {
  if (t < 0 || t >= dur) return 0;
  const relStart = Math.max(0, dur - e.r);
  const env =
    t < e.a ? (e.a > 0 ? t / e.a : 1)
    : t < e.a + e.d ? (e.d > 0 ? 1 - ((t - e.a) / e.d) * (1 - e.s) : e.s)
    : e.s;
  if (e.r > 0 && t > relStart) return env * Math.max(0, 1 - (t - relStart) / e.r);
  return env;
}

const assertOptNonNeg = (v: number | undefined, label: string): void => {
  if (v !== undefined && (!Number.isFinite(v) || v < 0)) throw new RangeError(`Invalid SoundLayer ${label}: ${String(v)}`);
};

const assertOptPos = (v: number | undefined, label: string): void => {
  if (v !== undefined && (!Number.isFinite(v) || v <= 0)) throw new RangeError(`Invalid SoundLayer ${label}: ${String(v)}`);
};

function validateSources(layer: SoundLayer): void {
  if (layer.osc === undefined && layer.noise === undefined && layer.modal === undefined && layer.karplus === undefined) {
    throw new RangeError("SoundLayer requires osc, noise, modal, or karplus");
  }
  if (layer.osc !== undefined) {
    assertOptPos(layer.osc.freqFrom, "osc.freqFrom");
    assertOptPos(layer.osc.freqTo, "osc.freqTo");
    assertOptNonNeg(layer.osc.fmRatio, "osc.fmRatio");
    assertOptNonNeg(layer.osc.fmDepth, "osc.fmDepth");
  }
  if (layer.modal !== undefined) {
    if (layer.modal.modes.length === 0) throw new RangeError("ModalSourceSpec requires at least one mode");
    for (const m of layer.modal.modes) {
      assertOptPos(m.freq, "modal.freq"); assertOptNonNeg(m.amp, "modal.amp"); assertOptPos(m.decaySec, "modal.decaySec");
    }
  }
  if (layer.karplus !== undefined) {
    assertOptPos(layer.karplus.freq, "karplus.freq");
    assertOptNonNeg(layer.karplus.damping, "karplus.damping");
  }
}

export function validateLayer(layer: SoundLayer): void {
  validateSources(layer);
  if (!Number.isFinite(layer.duration) || layer.duration <= 0) throw new RangeError(`Invalid SoundLayer duration: ${String(layer.duration)}`);
  assertOptNonNeg(layer.delaySec, "delaySec");
  assertOptNonNeg(layer.rise, "rise");
  assertOptNonNeg(layer.decay, "decay");
  assertOptNonNeg(layer.sustain, "sustain");
  assertOptNonNeg(layer.release, "release");
  assertOptNonNeg(layer.gain, "gain");
  assertOptNonNeg(layer.drive, "drive");
  if (layer.filter !== undefined) {
    assertOptPos(layer.filter.cutFrom, "filter.cutFrom");
    assertOptPos(layer.filter.cutTo, "filter.cutTo");
    assertOptPos(layer.filter.q, "filter.q");
  }
}

export function biquadCoeffs(type: SoundFilterKind, cutoff: number, q: number, sr: number) {
  const fc = Math.max(20, Math.min(sr * 0.45, cutoff));
  const w0 = (TWO_PI * fc) / sr;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.max(0.1, q));
  const a0 = 1 + alpha;
  const b0 = type === "lowpass" ? (1 - cos) / 2 : type === "highpass" ? (1 + cos) / 2 : alpha;
  const b1 = type === "lowpass" ? 1 - cos : type === "highpass" ? -(1 + cos) : 0;
  const b2 = type === "lowpass" ? (1 - cos) / 2 : type === "highpass" ? (1 + cos) / 2 : -alpha;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0 };
}

function synthModalBlock(spec: ModalSourceSpec, len: number, sr: number, nextRng: () => number): Float32Array {
  const buf = new Float32Array(len);
  const exciteLen = Math.min(len, Math.max(8, Math.floor(sr * 0.006)));
  const exciteAmt = Math.max(0, spec.exciteNoise ?? 0.35);
  // Keep mode.amp as relative weights (scale-invariant) while bounding |excite| + sum(|mode|) <= 1.0!
  const modeSum = spec.modes.reduce((s, m) => s + m.amp, 0) || 1;
  const normDenom = 1 + exciteAmt;
  const normExcite = exciteAmt / normDenom;
  for (let i = 0; i < exciteLen; i += 1) {
    buf[i] = (nextRng() * 2 - 1) * (1 - i / exciteLen) * normExcite;
  }
  for (const mode of spec.modes) {
    const w = (TWO_PI * mode.freq) / sr;
    const dec = Math.exp(-1 / Math.max(1, mode.decaySec * sr));
    const gain = mode.amp / (modeSum * normDenom);
    const st = { amp: gain, ph: nextRng() * 0.5 };
    for (let i = 0; i < len; i += 1) {
      buf[i] = (buf[i] ?? 0) + Math.sin(st.ph) * st.amp;
      st.ph += w;
      st.amp *= dec;
    }
  }
  return buf;
}

// Jaffe-Smith Karplus-Strong with 1st-order all-pass fractional delay tuned at fundamental w0 (< 1 cent up to ~2 kHz @ 24 kHz / ~4 kHz @ 44.1 kHz).
function synthKarplusBlock(spec: KarplusSourceSpec, len: number, sr: number, nextRng: () => number): Float32Array {
  const freq = Math.max(30, Math.min(sr * 0.25, spec.freq));
  // 2-point averaging lowpass adds exactly 0.5 sample phase delay; keep all-pass frac in [0.5, 1.5) for unconditional stability & unity gain.
  const remDelay = sr / freq - 0.5;
  const period = Math.max(2, Math.floor(remDelay - 0.5));
  const frac = remDelay - period;
  const w0 = (TWO_PI * freq) / sr;
  const apDenom = Math.sin((1 + frac) * w0 * 0.5);
  const apCoeff = apDenom > 1e-8 ? Math.sin((1 - frac) * w0 * 0.5) / apDenom : (1 - frac) / (1 + frac);

  const ring = new Float32Array(period);
  const bright = Math.max(0.1, Math.min(1, spec.brightness ?? 0.75));
  const damp = Math.max(0.9, Math.min(0.9995, 0.9985 - (spec.damping ?? 0.25) * 0.02));
  const init = { prev: 0 };
  for (let i = 0; i < period; i += 1) {
    const raw = nextRng() * 2 - 1;
    init.prev = init.prev * (1 - bright) + raw * bright;
    ring[i] = init.prev;
  }
  const out = new Float32Array(len);
  const st = { lpPrev: 0, apX: 0, apY: 0 };
  for (let i = 0; i < len; i += 1) {
    const idx = i % period;
    const delayed = ring[idx] ?? 0;
    out[i] = delayed;
    const lp = 0.5 * (delayed + st.lpPrev) * damp;
    st.lpPrev = delayed;
    const ap = apCoeff * lp + st.apX - apCoeff * st.apY;
    st.apX = lp;
    st.apY = ap;
    ring[idx] = ap;
  }
  return out;
}

interface LayerState {
  carPhase: number; modPhase: number;
  pink0: number; pink1: number; pink2: number;
  x1: number; x2: number; y1: number; y2: number;
}

function sampleOscAndNoise(layer: SoundLayer, u: number, sr: number, nextRng: () => number, st: LayerState): number {
  const osc = layer.osc;
  const rawOsc = osc === undefined ? 0 : (() => {
    const f = osc.freqTo === undefined ? osc.freqFrom : osc.freqFrom * Math.pow(Math.max(1, osc.freqTo) / osc.freqFrom, u);
    const fmRatio = osc.fmRatio ?? 0;
    const fmDepth = osc.fmDepth ?? 0;
    st.modPhase += (TWO_PI * f * fmRatio) / sr;
    const mod = fmRatio > 0 && fmDepth > 0 ? Math.sin(st.modPhase) * fmDepth : 0;
    st.carPhase += (TWO_PI * f) / sr;
    return polyBlepOsc(osc.wave, st.carPhase + mod, f / sr);
  })();
  const rawNoise = layer.noise === undefined ? 0 : (() => {
    const w = nextRng() * 2 - 1;
    if (layer.noise === "white") return w;
    st.pink0 = 0.997 * st.pink0 + w * 0.029;
    st.pink1 = 0.985 * st.pink1 + w * 0.032;
    st.pink2 = 0.950 * st.pink2 + w * 0.048;
    return (st.pink0 + st.pink1 + st.pink2 + w * 0.18) * 1.6;
  })();
  return rawOsc + rawNoise;
}

type BiquadCoeffs = ReturnType<typeof biquadCoeffs>;

function applyBiquadSample(raw: number, c: BiquadCoeffs, st: LayerState): number {
  const y = c.b0 * raw + c.b1 * st.x1 + c.b2 * st.x2 - c.a1 * st.y1 - c.a2 * st.y2;
  st.x2 = st.x1; st.x1 = raw; st.y2 = st.y1; st.y1 = y;
  return y;
}

function makeLayerFilter(flt: SoundLayer["filter"], sr: number): (raw: number, u: number, st: LayerState) => number {
  if (flt === undefined) return (raw) => raw;
  const q = flt.q ?? 1.0;
  if (flt.cutTo === undefined || flt.cutTo === flt.cutFrom) {
    const fixed = biquadCoeffs(flt.type, flt.cutFrom, q, sr);
    return (raw, _u, st) => applyBiquadSample(raw, fixed, st);
  }
  const ratio = Math.max(20, flt.cutTo) / flt.cutFrom;
  return (raw, u, st) => applyBiquadSample(raw, biquadCoeffs(flt.type, flt.cutFrom * Math.pow(ratio, u), q, sr), st);
}

const makeLayerEnv = (l: SoundLayer): EnvParams => ({
  a: l.rise ?? 0.004, d: l.decay ?? 0.08, s: l.sustain ?? 0.35, r: l.release ?? Math.min(0.08, l.duration * 0.4),
});

function mixLayerInto(out: Float32Array, layer: SoundLayer, sr: number, nextRng: () => number): void {
  validateLayer(layer);
  const startIdx = Math.max(0, Math.floor((layer.delaySec ?? 0) * sr));
  const len = Math.max(1, Math.floor(layer.duration * sr));
  const env = makeLayerEnv(layer);
  const gain = layer.gain ?? 0.6;
  const drive = layer.drive ?? 0;
  const driveScale = 1 + drive * 4;
  const driveNorm = drive > 0 ? Math.tanh(driveScale) : 1;
  const modalBuf = layer.modal === undefined ? undefined : synthModalBlock(layer.modal, len, sr, nextRng);
  const kpBuf = layer.karplus === undefined ? undefined : synthKarplusBlock(layer.karplus, len, sr, nextRng);
  const runFilter = makeLayerFilter(layer.filter, sr);
  const st: LayerState = { carPhase: 0, modPhase: 0, pink0: 0, pink1: 0, pink2: 0, x1: 0, x2: 0, y1: 0, y2: 0 };
  const end = Math.min(len, out.length - startIdx);
  for (let i = 0; i < end; i += 1) {
    const raw = sampleOscAndNoise(layer, i / len, sr, nextRng, st) + (modalBuf?.[i] ?? 0) + (kpBuf?.[i] ?? 0);
    const filtered = runFilter(raw, i / len, st);
    const shaped = drive > 0 ? Math.tanh(filtered * driveScale) / driveNorm : filtered;
    out[startIdx + i] = (out[startIdx + i] ?? 0) + shaped * adsrEnv(i / sr, layer.duration, env) * gain;
  }
}

interface FdnLine { readonly buf: Float32Array; readonly len: number; ptr: number; readonly fb: number; lp: number }

function sumTapParity(tap: Float64Array, parity: 0 | 1): number {
  const s = { v: 0 };
  for (let k = parity; k < tap.length; k += 2) s.v += tap[k] ?? 0;
  return s.v * 0.5;
}

function stepFdnSample(lines: ReadonlyArray<FdnLine>, tap: Float64Array, xL: number, xR: number): { readonly l: number; readonly r: number } {
  const sum = { v: 0 };
  for (let k = 0; k < lines.length; k += 1) {
    const line = lines[k];
    if (line === undefined) continue;
    line.lp = line.lp * 0.35 + (line.buf[line.ptr] ?? 0) * 0.65;
    const t = line.lp * line.fb;
    tap[k] = t;
    sum.v += t;
  }
  const hh = sum.v * 0.25;
  for (let k = 0; k < lines.length; k += 1) {
    const line = lines[k];
    if (line === undefined) continue;
    line.buf[line.ptr] = ((k & 1) === 0 ? xL : xR) * 0.35 + (tap[k] ?? 0) - hh;
    line.ptr = (line.ptr + 1) % line.len;
  }
  return { l: sumTapParity(tap, 0), r: sumTapParity(tap, 1) };
}

/** 8-line Hadamard FDN Reverb with all-pass diffusion (pure TS: powers BOTH live ConvolverNode IR and offline stereo reverb send!). */
export function runFdnReverb(inL: Float32Array, inR: Float32Array, rt60Sec: number, sr: number): { readonly left: Float32Array; readonly right: Float32Array } {
  const rt60 = Math.min(2.5, Math.max(0.08, rt60Sec));
  const len = inL.length;
  const outL = new Float32Array(len);
  const outR = new Float32Array(len);
  const lines: FdnLine[] = FDN_PRIMES_MS.map((ms) => {
    const d = Math.max(4, Math.floor((ms / 1000) * sr));
    return { buf: new Float32Array(d), len: d, ptr: 0, fb: Math.min(0.92, Math.pow(0.001, (ms / 1000) / rt60)), lp: 0 };
  });
  const tap = new Float64Array(8);
  const apLen = Math.max(4, Math.floor(0.007 * sr));
  const apBuf = new Float32Array(apLen);
  const ap = { ptr: 0 };
  for (let i = 0; i < len; i += 1) {
    const s = stepFdnSample(lines, tap, inL[i] ?? 0, inR[i] ?? 0);
    const apDelayed = apBuf[ap.ptr] ?? 0;
    const apOut = apDelayed - 0.5 * s.l;
    apBuf[ap.ptr] = s.l + 0.5 * apOut;
    ap.ptr = (ap.ptr + 1) % apLen;
    outL[i] = apOut;
    outR[i] = s.r;
  }
  return { left: outL, right: outR };
}

/** Renders a stereo FDN impulse response for WebAudio `ConvolverNode` so live audio matches offline reverb identically. */
export function renderFdnImpulseResponse(rt60Sec: number, sr: number): { readonly left: Float32Array; readonly right: Float32Array } {
  const len = Math.max(64, Math.ceil(Math.min(2.5, Math.max(0.1, rt60Sec)) * sr));
  const impL = new Float32Array(len);
  const impR = new Float32Array(len);
  impL[0] = 1;
  impR[0] = 1;
  return runFdnReverb(impL, impR, rt60Sec, sr);
}

function applyBakedReverb(out: Float32Array, rev: NonNullable<LayeredSoundDef["reverb"]>, sr: number): void {
  const mix = Math.max(0, Math.min(0.85, rev.mix ?? 0.25));
  if (mix <= 0) return;
  const wet = runFdnReverb(out, out, rev.time ?? 0.22, sr);
  const dry = 1 - mix * 0.5;
  for (let i = 0; i < out.length; i += 1) {
    out[i] = (out[i] ?? 0) * dry + ((wet.left[i] ?? 0) + (wet.right[i] ?? 0)) * 0.5 * mix;
  }
}

function validateLayeredDef(def: LayeredSoundDef, sampleRate: number): void {
  if (!Number.isFinite(sampleRate) || sampleRate < 8000) throw new RangeError(`Invalid sampleRate: ${String(sampleRate)}`);
  if (def.layers.length === 0) throw new RangeError("SoundDef requires at least one layer");
  if (def.gain !== undefined && (!Number.isFinite(def.gain) || def.gain < 0)) throw new RangeError(`Invalid SoundDef gain: ${String(def.gain)}`);
  for (const l of def.layers) validateLayer(l);
}

export function renderSoundPcm(def: LayeredSoundDef, sampleRate = 44100, seed = 1): Float32Array {
  validateLayeredDef(def, sampleRate);
  const tailSec = def.reverb === undefined ? 0 : Math.min(1.5, Math.max(0.05, def.reverb.time ?? 0.22));
  const maxEnd = def.layers.reduce((best, l) => Math.max(best, (l.delaySec ?? 0) + l.duration), 0) + tailSec;
  const out = new Float32Array(Math.max(1, Math.ceil(maxEnd * sampleRate)));
  const rng = makeClientRng(seed);
  for (const layer of def.layers) mixLayerInto(out, layer, sampleRate, () => rng.next());
  if (def.reverb !== undefined) applyBakedReverb(out, def.reverb, sampleRate);
  const master = def.gain ?? 1;
  for (let i = 0; i < out.length; i += 1) out[i] = Math.max(-1, Math.min(1, (out[i] ?? 0) * master));
  return out;
}

export interface ResolvedSoundLeaf {
  readonly key: string;
  readonly leaf: LayeredSoundDef | UrlSoundDef;
}

/** Resolves a container (`random` / `switch` / `layer`) or leaf def into concrete keyed leaves (unique cache key per variant/case!). */
export function resolveSoundLeaves(
  id: string,
  def: SoundDef,
  variant: string | undefined,
  pickUnit: () => number,
): ReadonlyArray<ResolvedSoundLeaf> {
  if ("layers" in def || "url" in def) return [{ key: `${id}#leaf`, leaf: def }];
  if (def.kind === "random") {
    if (def.variants.length === 0) return [];
    const idx = Math.min(def.variants.length - 1, Math.floor(pickUnit() * def.variants.length));
    const picked = def.variants[idx];
    return picked === undefined ? [] : [{ key: `${id}#rnd:${String(idx)}`, leaf: picked }];
  }
  if (def.kind === "switch") {
    const chosenKey = variant !== undefined && Object.hasOwn(def.cases, variant) ? variant : def.defaultVariant;
    const chosen = def.cases[chosenKey];
    return chosen === undefined ? [] : [{ key: `${id}#sw:${chosenKey}`, leaf: chosen }];
  }
  return def.parts.map((leaf, idx) => ({ key: `${id}#lay:${String(idx)}`, leaf }));
}

/** Lists every possible keyed leaf inside a SoundDef (used by `bank.warm()` so cache keys match runtime 1:1!). */
export function listAllSoundLeaves(id: string, def: SoundDef): ReadonlyArray<ResolvedSoundLeaf> {
  if ("layers" in def || "url" in def) return [{ key: `${id}#leaf`, leaf: def }];
  if (def.kind === "random") return def.variants.map((leaf, idx) => ({ key: `${id}#rnd:${String(idx)}`, leaf }));
  if (def.kind === "switch") return Object.entries(def.cases).map(([k, leaf]) => ({ key: `${id}#sw:${k}`, leaf }));
  return def.parts.map((leaf, idx) => ({ key: `${id}#lay:${String(idx)}`, leaf }));
}

export function cueSeedFor(baseSeed: number, id: string, variantIdx = 0): number {
  return hashClientSeed(baseSeed, `${id}#${String(variantIdx)}`);
}
