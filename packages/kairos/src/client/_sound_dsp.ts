// Internal Sound Engine v2 DSP: PolyBLEP anti-aliased oscillators, Modal resonator bank, Karplus-Strong plucked strings,
// resonant biquad sweep, ADSR, soft drive, and 8-line Hadamard FDN Reverb (shared live ConvolverNode IR & offline stereo send).

import { Predicate } from "effect";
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
const FDN_PRIMES_MS = [31, 37, 47, 59, 71, 83, 97, 113];
const ER_TAPS_L: ReadonlyArray<readonly [ms: number, gain: number]> = [[7, 0.28], [13, -0.20], [21, 0.14]];
const ER_TAPS_R: ReadonlyArray<readonly [ms: number, gain: number]> = [[9, -0.26], [17, 0.19], [27, -0.13]];
const EXP_K = 5.0;
const EXP_END = Math.exp(-EXP_K);
const EXP_NORM = 1 / (1 - EXP_END);

/** Normalized exponential decay curve on [0, 1] hitting exact 1 at u=0 and exact 0 at u=1 (logarithmic ear response, zero end click). */
function expDecay01(u: number): number {
  if (u <= 0) return 1;
  if (u >= 1) return 0;
  return (Math.exp(-EXP_K * u) - EXP_END) * EXP_NORM;
}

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
    : t < e.a + e.d ? (e.d > 0 ? e.s + (1 - e.s) * expDecay01((t - e.a) / e.d) : e.s)
    : e.s;
  if (e.r > 0 && t > relStart) return env * expDecay01((t - relStart) / e.r);
  return env;
}

const assertOptNonNeg = (v: unknown, label: string): void => {
  if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) throw new RangeError(`Invalid SoundLayer ${label}`);
};

const assertOptPos = (v: unknown, label: string): void => {
  if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v <= 0)) throw new RangeError(`Invalid SoundLayer ${label}`);
};

const VALID_OSC_WAVES = new Set(["sine", "triangle", "sawtooth", "square"]);
const VALID_NOISE_KINDS = new Set(["white", "pink"]);
const VALID_FILTER_KINDS = new Set(["lowpass", "bandpass", "highpass"]);
const VALID_SUB_BUSES = new Set(["sfx", "ui", "music", "ambience"]);

function assertReqPos(v: unknown, label: string): void {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) throw new RangeError(`Invalid SoundLayer ${label}`);
}

function validateModalSource(modal: ModalSourceSpec): void {
  if (!Predicate.isObject(modal) || !Array.isArray(modal.modes) || modal.modes.length === 0) {
    throw new RangeError("ModalSourceSpec requires at least one mode");
  }
  assertOptNonNeg(modal.exciteNoise, "modal.exciteNoise");
  assertOptPos(modal.exciteCutoffHz, "modal.exciteCutoffHz");
  assertOptNonNeg(modal.pitchDrop, "modal.pitchDrop");
  assertOptPos(modal.pitchDropSec, "modal.pitchDropSec");
  for (const m of modal.modes) {
    if (!Predicate.isObject(m)) throw new RangeError("ModalModeSpec must be an object");
    assertReqPos(m.freq, "modal.freq"); assertOptNonNeg(m.amp, "modal.amp"); assertReqPos(m.decaySec, "modal.decaySec");
  }
}

function validateSources(layer: SoundLayer): void {
  if (!Predicate.isObject(layer)) throw new RangeError("SoundLayer must be an object");
  if (layer.osc === undefined && layer.noise === undefined && layer.modal === undefined && layer.karplus === undefined) {
    throw new RangeError("SoundLayer requires osc, noise, modal, or karplus");
  }
  if (layer.osc !== undefined) {
    if (!Predicate.isObject(layer.osc) || !VALID_OSC_WAVES.has(layer.osc.wave)) throw new RangeError("Invalid SoundLayer osc.wave");
    assertReqPos(layer.osc.freqFrom, "osc.freqFrom");
    assertOptPos(layer.osc.freqTo, "osc.freqTo");
    assertOptPos(layer.osc.pitchDecaySec, "osc.pitchDecaySec");
    assertOptNonNeg(layer.osc.fmRatio, "osc.fmRatio");
    assertOptNonNeg(layer.osc.fmDepth, "osc.fmDepth");
  }
  if (layer.noise !== undefined && !VALID_NOISE_KINDS.has(layer.noise)) throw new RangeError("Invalid SoundLayer noise");
  if (layer.modal !== undefined) validateModalSource(layer.modal);
  if (layer.karplus !== undefined) {
    if (!Predicate.isObject(layer.karplus)) throw new RangeError("KarplusSourceSpec must be an object");
    assertReqPos(layer.karplus.freq, "karplus.freq");
    assertOptNonNeg(layer.karplus.damping, "karplus.damping");
    assertOptNonNeg(layer.karplus.brightness, "karplus.brightness");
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
    if (!Predicate.isObject(layer.filter) || !VALID_FILTER_KINDS.has(layer.filter.type)) {
      throw new RangeError("Invalid SoundLayer filter.type");
    }
    assertReqPos(layer.filter.cutFrom, "filter.cutFrom");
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

function fillFilteredExciter(
  buf: Float32Array,
  params: { readonly len: number; readonly cutoffHz: number; readonly sr: number; readonly normExcite: number },
  nextRng: () => number,
): void {
  if (params.normExcite <= 0 || params.len <= 0) return;
  const c = biquadCoeffs("lowpass", params.cutoffHz, Math.SQRT1_2, params.sr);
  const fadeLen = Math.min(params.len >> 2, Math.max(4, Math.floor(params.sr * 0.001)));
  const fadeStart = params.len - fadeLen;
  const st = { x1: 0, x2: 0, y1: 0, y2: 0, peak: 0 };
  for (let i = 0; i < params.len; i += 1) {
    const x = (nextRng() * 2 - 1) * expDecay01(i / params.len);
    const rawY = c.b0 * x + c.b1 * st.x1 + c.b2 * st.x2 - c.a1 * st.y1 - c.a2 * st.y2;
    st.x2 = st.x1; st.x1 = x; st.y2 = st.y1; st.y1 = rawY;
    // Fade tail over ~1 ms so low exciteCutoffHz never leaves a click step at 8 ms!
    const y = i >= fadeStart && fadeLen > 0 ? rawY * ((params.len - 1 - i) / fadeLen) : rawY;
    buf[i] = y;
    const a = Math.abs(y);
    if (a > st.peak) st.peak = a;
  }
  const scale = st.peak > 1e-6 ? params.normExcite / Math.max(1, st.peak) : 0;
  for (let i = 0; i < params.len; i += 1) buf[i] = (buf[i] ?? 0) * scale;
}

function synthModalBlock(spec: ModalSourceSpec, len: number, sr: number, nextRng: () => number): Float32Array {
  const buf = new Float32Array(len);
  const exciteLen = Math.min(len, Math.max(8, Math.floor(sr * 0.008)));
  const exciteAmt = Math.max(0, spec.exciteNoise ?? 0.35);
  // Keep mode.amp as relative weights (scale-invariant) while bounding |excite| + sum(|mode|) <= 1.0!
  const modeSum = spec.modes.reduce((s, m) => s + m.amp, 0) || 1;
  const normDenom = 1 + exciteAmt;
  fillFilteredExciter(buf, { len: exciteLen, cutoffHz: spec.exciteCutoffHz ?? 2400, sr, normExcite: exciteAmt / normDenom }, nextRng);
  const drop = spec.pitchDrop ?? 0;
  const dropDecay = drop > 0 ? Math.exp(-3 / Math.max(1, (spec.pitchDropSec ?? 0.025) * sr)) : 0;
  for (const mode of spec.modes) {
    const w = (TWO_PI * mode.freq) / sr;
    const dec = Math.exp(-1 / Math.max(1, mode.decaySec * sr));
    const gain = mode.amp / (modeSum * normDenom);
    const st = { amp: gain, ph: nextRng() * 0.5, dropEnv: drop };
    for (let i = 0; i < len; i += 1) {
      buf[i] = (buf[i] ?? 0) + Math.sin(st.ph) * st.amp;
      st.ph += drop > 0 ? w * (1 + st.dropEnv) : w;
      if (drop > 0) st.dropEnv *= dropDecay;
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
    const pitchU = osc.pitchDecaySec === undefined ? u : Math.min(1, (u * layer.duration) / osc.pitchDecaySec);
    const f = osc.freqTo === undefined ? osc.freqFrom : osc.freqFrom * Math.pow(Math.max(1, osc.freqTo) / osc.freqFrom, pitchU);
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

interface AllPassState { readonly buf: Float32Array; readonly len: number; ptr: number }

function makeAllPass(ms: number, sr: number): AllPassState {
  const len = Math.max(4, Math.floor((ms / 1000) * sr));
  return { buf: new Float32Array(len), len, ptr: 0 };
}

function stepAllPass(ap: AllPassState, x: number): number {
  const delayed = ap.buf[ap.ptr] ?? 0;
  const out = delayed - 0.5 * x;
  ap.buf[ap.ptr] = x + 0.5 * out;
  ap.ptr = (ap.ptr + 1) % ap.len;
  return out;
}

function sampleEarlyTaps(buf: Float32Array, ptr: number, taps: ReadonlyArray<readonly [samples: number, gain: number]>): number {
  const acc = { s: 0 };
  const n = buf.length;
  for (const [d, g] of taps) {
    acc.s += (buf[(ptr - d + n) % n] ?? 0) * g;
  }
  return acc.s;
}

function stepFdnSample(lines: ReadonlyArray<FdnLine>, tap: Float64Array, xL: number, xR: number): { readonly l: number; readonly r: number } {
  const sum = { v: 0 };
  for (let k = 0; k < lines.length; k += 1) {
    const line = lines[k];
    if (line === undefined) continue;
    // Natural high-frequency air damping kills metallic tin-can ring!
    line.lp = line.lp * 0.45 + (line.buf[line.ptr] ?? 0) * 0.55;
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

/** Studio 8-line Hadamard FDN Reverb with asymmetric stereo Early Reflections & symmetric L/R all-pass diffusion. */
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
  const erLen = Math.max(16, Math.ceil(0.032 * sr));
  const erBufL = new Float32Array(erLen);
  const erBufR = new Float32Array(erLen);
  const erTapsL = ER_TAPS_L.map(([ms, g]): readonly [number, number] => [Math.min(erLen - 1, Math.max(1, Math.floor((ms / 1000) * sr))), g]);
  const erTapsR = ER_TAPS_R.map(([ms, g]): readonly [number, number] => [Math.min(erLen - 1, Math.max(1, Math.floor((ms / 1000) * sr))), g]);
  const apL = makeAllPass(6.7, sr);
  const apR = makeAllPass(8.3, sr);
  const er = { ptr: 0 };
  for (let i = 0; i < len; i += 1) {
    const xL = inL[i] ?? 0;
    const xR = inR[i] ?? 0;
    erBufL[er.ptr] = xL;
    erBufR[er.ptr] = xR;
    const earlyL = sampleEarlyTaps(erBufL, er.ptr, erTapsL);
    const earlyR = sampleEarlyTaps(erBufR, er.ptr, erTapsR);
    er.ptr = (er.ptr + 1) % erLen;
    const s = stepFdnSample(lines, tap, xL + earlyL * 0.3, xR + earlyR * 0.3);
    outL[i] = earlyL + stepAllPass(apL, s.l);
    outR[i] = earlyR + stepAllPass(apR, s.r);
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
  if (def.reverb !== undefined) {
    assertOptPos(def.reverb.time, "reverb.time");
    assertOptNonNeg(def.reverb.mix, "reverb.mix");
  }
  for (const l of def.layers) validateLayer(l);
}

function validateDuckMeta(duck: unknown, label: string): void {
  if (duck === undefined) return;
  if (!Predicate.isObject(duck) || !Array.isArray(duck.targets) || duck.targets.length === 0) {
    throw new RangeError(`SoundDef "${label}" duck requires a non-empty targets array`);
  }
  if (typeof duck.db !== "number" || !Number.isFinite(duck.db)) throw new RangeError(`Invalid SoundDef "${label}" duck.db`);
  assertOptNonNeg(duck.riseSec, `${label}.duck.riseSec`);
  assertOptNonNeg(duck.holdSec, `${label}.duck.holdSec`);
  assertOptNonNeg(duck.releaseSec, `${label}.duck.releaseSec`);
}

function validateCommonMeta(def: Record<string, unknown>, label: string): void {
  if (def.bus !== undefined && (typeof def.bus !== "string" || !VALID_SUB_BUSES.has(def.bus))) {
    throw new RangeError(`Invalid SoundDef "${label}" bus`);
  }
  if (def.priority !== undefined && (typeof def.priority !== "number" || !Number.isFinite(def.priority))) {
    throw new RangeError(`Invalid SoundDef "${label}" priority`);
  }
  assertOptNonNeg(def.gain, `${label}.gain`);
  assertOptNonNeg(def.minGapSec, `${label}.minGapSec`);
  assertOptNonNeg(def.reverbSend, `${label}.reverbSend`);
  assertOptNonNeg(def.pitchJitter, `${label}.pitchJitter`);
  assertOptNonNeg(def.gainJitter, `${label}.gainJitter`);
  validateDuckMeta(def.duck, label);
}

function validateContainerList(items: unknown, sep: string, kindLabel: string, depth: number, label: string): void {
  if (!Array.isArray(items) || items.length === 0) {
    throw new RangeError(`${kindLabel} "${label}" requires at least one ${sep === "#" ? "variant" : "part"}`);
  }
  for (let i = 0; i < items.length; i += 1) {
    validateSoundDef(items[i], depth + 1, `${label}${sep}${String(i)}`);
  }
}

function validateSwitchDef(def: Record<string, unknown>, depth: number, label: string): void {
  if (!Predicate.isObject(def.cases)) throw new RangeError(`SwitchSoundDef "${label}" requires a cases object`);
  const entries = Object.entries(def.cases);
  if (entries.length === 0) throw new RangeError(`SwitchSoundDef "${label}" requires at least one case`);
  if (typeof def.defaultVariant !== "string" || !Object.hasOwn(def.cases, def.defaultVariant)) {
    throw new RangeError(`SwitchSoundDef "${label}" defaultVariant is not in cases`);
  }
  for (const [k, child] of entries) validateSoundDef(child, depth + 1, `${label}#${k}`);
}

/** Validates any SoundDef (layered, URL, or nested random/switch/layer container up to depth 4) — always throws RangeError on invalid recipes! */
export function validateSoundDef(def: unknown, depth = 0, label = "sound"): void {
  if (depth > MAX_SOUND_CONTAINER_DEPTH) {
    throw new RangeError(`SoundDef container nesting exceeds max depth (${String(MAX_SOUND_CONTAINER_DEPTH)}) at "${label}"`);
  }
  if (!Predicate.isObject(def)) throw new RangeError(`SoundDef "${label}" must be an object`);
  validateCommonMeta(def, label);
  if ("layers" in def) {
    if (!Array.isArray(def.layers)) throw new RangeError(`SoundDef "${label}" layers must be an array`);
    validateLayeredDef({ layers: def.layers, ...(typeof def.gain === "number" ? { gain: def.gain } : {}), ...(Predicate.isObject(def.reverb) ? { reverb: def.reverb } : {}) }, 44100);
    return;
  }
  if ("url" in def) {
    if (typeof def.url !== "string" || def.url.trim().length === 0) throw new RangeError(`SoundDef "${label}" requires a non-empty url`);
    return;
  }
  if (def.kind === "random") { validateContainerList(def.variants, "#", "RandomSoundDef", depth, label); return; }
  if (def.kind === "switch") { validateSwitchDef(def, depth, label); return; }
  if (def.kind === "layer") { validateContainerList(def.parts, ":p", "LayerContainerDef", depth, label); return; }
  throw new RangeError(`Invalid SoundDef "${label}": expected layers, url, or kind ("random" | "switch" | "layer")`);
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
  /** Product of enclosing container gains (1 for top-level leaves). */
  readonly gainMul: number;
  readonly pitchJitter?: number;
  readonly gainJitter?: number;
}

const MAX_SOUND_CONTAINER_DEPTH = 4;

function inheritContainerMeta(items: ReadonlyArray<ResolvedSoundLeaf>, def: SoundDef): ReadonlyArray<ResolvedSoundLeaf> {
  const g = def.gain ?? 1;
  const pj = def.pitchJitter;
  const gj = def.gainJitter;
  if (g === 1 && pj === undefined && gj === undefined) return items;
  return items.map((it) => {
    const nextPj = it.pitchJitter ?? pj;
    const nextGj = it.gainJitter ?? gj;
    return {
      key: it.key,
      leaf: it.leaf,
      gainMul: it.gainMul * g,
      ...(nextPj === undefined ? {} : { pitchJitter: nextPj }),
      ...(nextGj === undefined ? {} : { gainJitter: nextGj }),
    };
  });
}

function makeResolvedLeaf(id: string, leaf: LayeredSoundDef | UrlSoundDef): ResolvedSoundLeaf {
  return {
    key: `${id}#leaf`,
    leaf,
    gainMul: 1,
    ...(leaf.pitchJitter === undefined ? {} : { pitchJitter: leaf.pitchJitter }),
    ...(leaf.gainJitter === undefined ? {} : { gainJitter: leaf.gainJitter }),
  };
}

/** Recursively resolves nested containers (`random` / `switch` / `layer`, depth <= 4) into concrete keyed leaves. */
export function resolveSoundLeaves(
  id: string,
  def: SoundDef,
  variant: string | undefined,
  pickUnit: () => number,
  depth = 0,
): ReadonlyArray<ResolvedSoundLeaf> {
  if (depth > MAX_SOUND_CONTAINER_DEPTH) {
    throw new RangeError(`SoundDef container nesting exceeds max depth (${String(MAX_SOUND_CONTAINER_DEPTH)}) at "${id}"`);
  }
  if ("layers" in def || "url" in def) return [makeResolvedLeaf(id, def)];
  if (def.kind === "random") {
    if (def.variants.length === 0) return [];
    const idx = Math.min(def.variants.length - 1, Math.floor(pickUnit() * def.variants.length));
    const picked = def.variants[idx];
    return picked === undefined ? [] : inheritContainerMeta(resolveSoundLeaves(`${id}#rnd:${String(idx)}`, picked, variant, pickUnit, depth + 1), def);
  }
  if (def.kind === "switch") {
    const chosenKey = variant !== undefined && Object.hasOwn(def.cases, variant) ? variant : def.defaultVariant;
    const chosen = def.cases[chosenKey];
    return chosen === undefined ? [] : inheritContainerMeta(resolveSoundLeaves(`${id}#sw:${chosenKey}`, chosen, variant, pickUnit, depth + 1), def);
  }
  const out: ResolvedSoundLeaf[] = [];
  for (let idx = 0; idx < def.parts.length; idx += 1) {
    const part = def.parts[idx];
    if (part !== undefined) {
      out.push(...inheritContainerMeta(resolveSoundLeaves(`${id}#lay:${String(idx)}`, part, variant, pickUnit, depth + 1), def));
    }
  }
  return out;
}

/** Recursively lists every possible keyed leaf inside nested SoundDef containers (used by `bank.warm()` so cache keys match runtime!). */
export function listAllSoundLeaves(id: string, def: SoundDef, depth = 0): ReadonlyArray<ResolvedSoundLeaf> {
  if (depth > MAX_SOUND_CONTAINER_DEPTH) {
    throw new RangeError(`SoundDef container nesting exceeds max depth (${String(MAX_SOUND_CONTAINER_DEPTH)}) at "${id}"`);
  }
  if ("layers" in def || "url" in def) return [{ key: `${id}#leaf`, leaf: def, gainMul: 1 }];
  const g = def.gain ?? 1;
  const pushScaled = (target: ResolvedSoundLeaf[], items: ReadonlyArray<ResolvedSoundLeaf>): void => {
    for (const it of items) target.push({ key: it.key, leaf: it.leaf, gainMul: it.gainMul * g });
  };
  const out: ResolvedSoundLeaf[] = [];
  if (def.kind === "random") {
    for (let idx = 0; idx < def.variants.length; idx += 1) {
      const child = def.variants[idx];
      if (child !== undefined) pushScaled(out, listAllSoundLeaves(`${id}#rnd:${String(idx)}`, child, depth + 1));
    }
    return out;
  }
  if (def.kind === "switch") {
    for (const [k, child] of Object.entries(def.cases)) pushScaled(out, listAllSoundLeaves(`${id}#sw:${k}`, child, depth + 1));
    return out;
  }
  for (let idx = 0; idx < def.parts.length; idx += 1) {
    const child = def.parts[idx];
    if (child !== undefined) pushScaled(out, listAllSoundLeaves(`${id}#lay:${String(idx)}`, child, depth + 1));
  }
  return out;
}

export function cueSeedFor(baseSeed: number, id: string, variantIdx = 0): number {
  return hashClientSeed(baseSeed, `${id}#${String(variantIdx)}`);
}
