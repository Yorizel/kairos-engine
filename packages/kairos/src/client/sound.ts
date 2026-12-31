// kairos/client/sound — First-party layered procedural Sound Design + URL audio bank (FM/osc/noise, resonant biquad sweep, ADSR, soft drive, feedback micro-reverb, master limiter, 3D pan, headless PCM/WAV, video-record output node).

import type { Vec3 } from "../protocol/volume.ts";

export type OscWave = "sine" | "triangle" | "sawtooth" | "square";
export type NoiseKind = "white" | "pink";
export type SoundFilterKind = "lowpass" | "bandpass" | "highpass";

export interface OscSourceSpec {
  readonly wave: OscWave;
  readonly freqFrom: number;
  readonly freqTo?: number;
  readonly fmRatio?: number;
  readonly fmDepth?: number;
}

export interface SoundFilterSpec {
  readonly type: SoundFilterKind;
  readonly cutFrom: number;
  readonly cutTo?: number;
  readonly q?: number;
}

export interface SoundLayer {
  readonly osc?: OscSourceSpec;
  readonly noise?: NoiseKind;
  readonly filter?: SoundFilterSpec;
  readonly duration: number;
  readonly delaySec?: number;
  readonly rise?: number;
  readonly decay?: number;
  readonly sustain?: number;
  readonly release?: number;
  readonly gain?: number;
  readonly drive?: number;
}

export interface SoundReverbSpec {
  readonly time?: number;
  readonly mix?: number;
}

export interface LayeredSoundDef {
  readonly layers: ReadonlyArray<SoundLayer>;
  readonly reverb?: SoundReverbSpec;
  readonly gain?: number;
  readonly pitchJitter?: number;
  readonly gainJitter?: number;
}

export interface UrlSoundDef {
  readonly url: string;
  readonly gain?: number;
  readonly pitchJitter?: number;
  readonly gainJitter?: number;
}

export type SoundDef = LayeredSoundDef | UrlSoundDef;

export interface SoundPlayOptions {
  readonly gain?: number;
  /** Optional playback rate multiplier per call (e.g., pentatonic scales/melodies without duplicating sound defs). */
  readonly rate?: number;
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
}

export interface SoundBankOptions {
  readonly maxVoices?: number;
  readonly masterGain?: number;
  readonly sampleRate?: number;
  readonly seed?: number;
  readonly context?: AudioContext;
  readonly onLoadError?: (url: string, error: unknown) => void;
}

export interface SoundLoopOptions {
  readonly gain?: number;
  readonly rate?: number;
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
}

export interface SoundLoopHandle {
  readonly active: boolean;
  set(opts: SoundLoopOptions): void;
  stop(fadeSec?: number): void;
}

export interface SoundBank {
  readonly output: GainNode | undefined;
  readonly activeVoices: number;
  play(id: string, opts?: SoundPlayOptions): void;
  /** Starts a continuous looping voice (engines, thrusters, wind, ambiance) with smooth gain & rate modulation. */
  loop(id: string, opts?: SoundLoopOptions): SoundLoopHandle;
  setListener(pos: Vec3, forward: Vec3): void;
  dispose(): void;
}

const TWO_PI = Math.PI * 2;

function oscSample(wave: OscWave, phase: number): number {
  const p = ((phase % TWO_PI) + TWO_PI) % TWO_PI;
  const u = p / TWO_PI;
  switch (wave) {
    case "sine": return Math.sin(p);
    case "triangle": return u < 0.25 ? u * 4 : u < 0.75 ? 2 - u * 4 : u * 4 - 4;
    case "sawtooth": return 2 * u - 1;
    case "square": return u < 0.5 ? 1 : -1;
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

function validateLayer(layer: SoundLayer): void {
  if (layer.osc === undefined && layer.noise === undefined) throw new RangeError("SoundLayer requires osc or noise");
  if (!Number.isFinite(layer.duration) || layer.duration <= 0) throw new RangeError(`Invalid SoundLayer duration: ${String(layer.duration)}`);
  assertOptNonNeg(layer.delaySec, "delaySec");
  assertOptNonNeg(layer.rise, "rise");
  assertOptNonNeg(layer.decay, "decay");
  assertOptNonNeg(layer.sustain, "sustain");
  assertOptNonNeg(layer.release, "release");
  assertOptNonNeg(layer.gain, "gain");
  assertOptNonNeg(layer.drive, "drive");
  if (layer.osc !== undefined) {
    assertOptPos(layer.osc.freqFrom, "osc.freqFrom");
    assertOptPos(layer.osc.freqTo, "osc.freqTo");
    assertOptNonNeg(layer.osc.fmRatio, "osc.fmRatio");
    assertOptNonNeg(layer.osc.fmDepth, "osc.fmDepth");
  }
  if (layer.filter !== undefined) {
    assertOptPos(layer.filter.cutFrom, "filter.cutFrom");
    assertOptPos(layer.filter.cutTo, "filter.cutTo");
    assertOptPos(layer.filter.q, "filter.q");
  }
}

function biquadCoeffs(type: SoundFilterKind, cutoff: number, q: number, sr: number) {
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

function mixLayerInto(out: Float32Array, layer: SoundLayer, sr: number, nextRng: () => number): void {
  validateLayer(layer);
  const startIdx = Math.max(0, Math.floor((layer.delaySec ?? 0) * sr));
  const len = Math.max(1, Math.floor(layer.duration * sr));
  const env: EnvParams = {
    a: layer.rise ?? 0.004,
    d: layer.decay ?? 0.08,
    s: layer.sustain ?? 0.35,
    r: layer.release ?? Math.min(0.08, layer.duration * 0.4),
  };
  const gain = layer.gain ?? 0.6;
  const drive = layer.drive ?? 0;
  const osc = layer.osc;
  const flt = layer.filter;
  const st = { carPhase: 0, modPhase: 0, pink0: 0, pink1: 0, pink2: 0, x1: 0, x2: 0, y1: 0, y2: 0 };

  for (let i = 0; i < len; i += 1) {
    const idx = startIdx + i;
    if (idx >= out.length) break;
    const t = i / sr;
    const u = i / len;
    const rawOsc = osc === undefined ? 0 : (() => {
      const f = osc.freqTo === undefined ? osc.freqFrom : osc.freqFrom * Math.pow(Math.max(1, osc.freqTo) / osc.freqFrom, u);
      const fmRatio = osc.fmRatio ?? 0;
      const fmDepth = osc.fmDepth ?? 0;
      st.modPhase += (TWO_PI * f * fmRatio) / sr;
      const mod = fmRatio > 0 && fmDepth > 0 ? Math.sin(st.modPhase) * fmDepth : 0;
      st.carPhase += (TWO_PI * f) / sr;
      return oscSample(osc.wave, st.carPhase + mod);
    })();
    const rawNoise = layer.noise === undefined ? 0 : (() => {
      const w = nextRng() * 2 - 1;
      if (layer.noise === "white") return w;
      st.pink0 = 0.997 * st.pink0 + w * 0.029;
      st.pink1 = 0.985 * st.pink1 + w * 0.032;
      st.pink2 = 0.950 * st.pink2 + w * 0.048;
      return (st.pink0 + st.pink1 + st.pink2 + w * 0.18) * 1.6;
    })();
    const raw = rawOsc + rawNoise;
    const filtered = flt === undefined ? raw : (() => {
      const cut = flt.cutTo === undefined ? flt.cutFrom : flt.cutFrom * Math.pow(Math.max(20, flt.cutTo) / flt.cutFrom, u);
      const c = biquadCoeffs(flt.type, cut, flt.q ?? 1.0, sr);
      const y = c.b0 * raw + c.b1 * st.x1 + c.b2 * st.x2 - c.a1 * st.y1 - c.a2 * st.y2;
      st.x2 = st.x1; st.x1 = raw; st.y2 = st.y1; st.y1 = y;
      return y;
    })();
    const shaped = drive > 0 ? Math.tanh(filtered * (1 + drive * 4)) / Math.tanh(1 + drive * 4) : filtered;
    out[idx] = (out[idx] ?? 0) + shaped * adsrEnv(t, layer.duration, env) * gain;
  }
}

// True feedback comb micro-reverb (3 mutually-prime delay lines): `time` genuinely sets RT60 tail length!
function applyMicroReverb(buf: Float32Array, rev: SoundReverbSpec, sr: number): void {
  const mix = Math.max(0, Math.min(0.85, rev.mix ?? 0.25));
  const rt60 = Math.min(1.5, Math.max(0.05, rev.time ?? 0.18));
  if (mix <= 0) return;
  const dry = new Float32Array(buf);
  const wet = new Float32Array(buf.length);
  const tapMs = [19, 31, 47];
  for (const ms of tapMs) {
    const delay = Math.max(1, Math.floor((ms / 1000) * sr));
    const fb = Math.min(0.88, Math.pow(0.001, (ms / 1000) / rt60));
    const comb = new Float32Array(buf.length);
    for (let i = 0; i < buf.length; i += 1) {
      const prev = i >= delay ? (comb[i - delay] ?? 0) : 0;
      const v = (dry[i] ?? 0) + prev * fb;
      comb[i] = v;
      wet[i] = (wet[i] ?? 0) + v * (1 / tapMs.length);
    }
  }
  const dryMix = 1 - mix * 0.5;
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] = (dry[i] ?? 0) * dryMix + (wet[i] ?? 0) * mix;
  }
}

function validateSoundDef(def: Extract<SoundDef, { readonly layers: ReadonlyArray<SoundLayer> }>, sampleRate: number): void {
  if (!Number.isFinite(sampleRate) || sampleRate < 8000) throw new RangeError(`Invalid sampleRate: ${String(sampleRate)}`);
  if (def.layers.length === 0) throw new RangeError("SoundDef requires at least one layer");
  if (def.gain !== undefined && (!Number.isFinite(def.gain) || def.gain < 0)) throw new RangeError(`Invalid SoundDef gain: ${String(def.gain)}`);
  for (const l of def.layers) validateLayer(l);
}

export function renderSoundPcm(def: Extract<SoundDef, { readonly layers: ReadonlyArray<SoundLayer> }>, sampleRate = 44100, seed = 1): Float32Array {
  validateSoundDef(def, sampleRate);
  const tailSec = def.reverb === undefined ? 0 : Math.min(1.5, Math.max(0.05, def.reverb.time ?? 0.18));
  const maxEnd = def.layers.reduce((best, l) => Math.max(best, (l.delaySec ?? 0) + l.duration), 0) + tailSec;
  const out = new Float32Array(Math.max(1, Math.ceil(maxEnd * sampleRate)));
  const rng = { s: (seed || 1) >>> 0 };
  const nextRng = (): number => {
    rng.s = (Math.imul(rng.s, 1664525) + 1013904223) >>> 0;
    return rng.s / 0xffff_ffff;
  };
  for (const layer of def.layers) mixLayerInto(out, layer, sampleRate, nextRng);
  if (def.reverb !== undefined) applyMicroReverb(out, def.reverb, sampleRate);
  const master = def.gain ?? 1;
  for (let i = 0; i < out.length; i += 1) out[i] = Math.max(-1, Math.min(1, (out[i] ?? 0) * master));
  return out;
}

export interface SoundTrackEvent {
  readonly id: string;
  readonly atSec: number;
  readonly gain?: number;
  readonly rate?: number;
}

const safePosRate = (rate: number | undefined): number => (rate !== undefined && Number.isFinite(rate) && rate > 0 ? rate : 1);
const safeGain = (gain: number | undefined): number => (gain !== undefined && Number.isFinite(gain) && gain >= 0 ? gain : 1);

function mixResampledInto(out: Float32Array, pcm: Float32Array, start: number, rate: number, gain: number): void {
  const outLen = Math.floor(pcm.length / rate);
  for (let i = 0; i < outLen; i += 1) {
    const dst = start + i;
    if (dst >= out.length) break;
    const srcF = i * rate;
    const s0 = Math.floor(srcF);
    const frac = srcF - s0;
    const sample = (pcm[s0] ?? 0) * (1 - frac) + (pcm[Math.min(pcm.length - 1, s0 + 1)] ?? 0) * frac;
    out[dst] = (out[dst] ?? 0) + sample * gain;
  }
}

/** Mixes timed procedural SoundBank cues into one mono PCM track (pair with `encodeWav` for Chrome-free `.mp4` film audio!). */
export function mixSoundTrackPcm(
  defs: Readonly<Record<string, SoundDef>>,
  events: ReadonlyArray<SoundTrackEvent>,
  durationSec: number,
  sampleRate = 44100,
): Float32Array {
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new RangeError(`Invalid soundtrack durationSec: ${String(durationSec)}`);
  if (!Number.isFinite(sampleRate) || sampleRate < 8000) throw new RangeError(`Invalid soundtrack sampleRate: ${String(sampleRate)}`);
  const out = new Float32Array(Math.max(1, Math.ceil(durationSec * sampleRate)));
  const cache = new Map<string, Float32Array>();
  for (const [idx, ev] of events.entries()) {
    const def = defs[ev.id];
    if (def === undefined || !("layers" in def) || !Number.isFinite(ev.atSec) || ev.atSec < 0) continue;
    const pcm = cache.get(ev.id) ?? (() => { const p = renderSoundPcm(def, sampleRate, 1 + idx); cache.set(ev.id, p); return p; })();
    mixResampledInto(out, pcm, Math.floor(ev.atSec * sampleRate), safePosRate(ev.rate), safeGain(ev.gain));
  }
  for (let i = 0; i < out.length; i += 1) {
    const v = out[i] ?? 0;
    out[i] = Math.abs(v) > 1 ? Math.tanh(v) : v;
  }
  return out;
}

export function encodeWav(pcm: Float32Array, sampleRate = 44100): Uint8Array {
  const bytes = new ArrayBuffer(44 + pcm.length * 2);
  const view = new DataView(bytes);
  const writeStr = (off: number, s: string): void => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + pcm.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i += 1) {
    const s = Math.max(-1, Math.min(1, pcm[i] ?? 0));
    view.setInt16(44 + i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return new Uint8Array(bytes);
}

const NOOP_LOOP: SoundLoopHandle = { active: false, set(): void {}, stop(): void {} };

export function makeSoundBank(defs: Readonly<Record<string, SoundDef>>, options: SoundBankOptions = {}): SoundBank {
  const maxVoices = Math.max(1, Math.floor(options.maxVoices ?? 16));
  const sampleRate = options.sampleRate ?? 44100;
  const masterLevel = options.masterGain ?? 0.8;
  const rng = { s: (options.seed ?? 1) >>> 0 };
  const nextRnd = (): number => {
    rng.s = (Math.imul(rng.s, 1664525) + 1013904223) >>> 0;
    return rng.s / 0xffff_ffff;
  };
  const pcmCache = new Map<string, Float32Array>();
  for (const [id, def] of Object.entries(defs)) {
    if ("layers" in def) pcmCache.set(id, renderSoundPcm(def, sampleRate, rng.s));
  }

  const audio: { ctx: AudioContext | undefined; out: GainNode | undefined; limiter: DynamicsCompressorNode | undefined; owned: boolean; disposed: boolean; active: number } = {
    ctx: options.context,
    out: undefined,
    limiter: undefined,
    owned: options.context === undefined,
    disposed: false,
    active: 0,
  };
  const bufferCache = new Map<string, AudioBuffer>();
  const urlPending = new Map<string, Promise<AudioBuffer | undefined>>();
  const activeLoops = new Set<SoundLoopHandle>();

  function ensureContext(): AudioContext | undefined {
    if (audio.disposed) return undefined;
    if (audio.ctx === undefined && typeof AudioContext !== "undefined") audio.ctx = new AudioContext();
    if (audio.ctx !== undefined && audio.out === undefined) {
      audio.out = audio.ctx.createGain();
      audio.out.gain.value = masterLevel;
      if (typeof audio.ctx.createDynamicsCompressor === "function") {
        const comp = audio.ctx.createDynamicsCompressor();
        comp.threshold.value = -3;
        comp.knee.value = 6;
        comp.ratio.value = 12;
        audio.out.connect(comp);
        comp.connect(audio.ctx.destination);
        audio.limiter = comp;
      } else {
        audio.out.connect(audio.ctx.destination);
      }
    }
    return audio.ctx;
  }

  function bufferFor(ctx: AudioContext, id: string, def: SoundDef): AudioBuffer | undefined {
    const cached = bufferCache.get(id);
    if (cached !== undefined) return cached;
    if ("layers" in def) {
      const pcm = pcmCache.get(id);
      if (pcm === undefined) return undefined;
      const buf = ctx.createBuffer(1, pcm.length, sampleRate);
      buf.copyToChannel(new Float32Array(pcm), 0);
      bufferCache.set(id, buf);
      return buf;
    }
    if (!urlPending.has(id) && typeof fetch === "function") {
      urlPending.set(
        id,
        fetch(def.url)
          .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${String(res.status)} fetching "${def.url}"`);
            return res.arrayBuffer();
          })
          .then((ab) => ctx.decodeAudioData(ab))
          .then((buf) => { bufferCache.set(id, buf); return buf; })
          .catch((err: unknown) => {
            urlPending.delete(id);
            options.onLoadError?.(def.url, err);
            return undefined;
          }),
      );
    }
    return undefined;
  }

  function startVoice(ctx: AudioContext, out: GainNode, buf: AudioBuffer, def: SoundDef, opts?: SoundPlayOptions): void {
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const pj = def.pitchJitter ?? 0.04;
    const gj = def.gainJitter ?? 0.05;
    src.playbackRate.value = Math.max(0.1, safePosRate(opts?.rate) * (1 + (nextRnd() * 2 - 1) * pj));
    const gainNode = ctx.createGain();
    // Procedural PCM already baked `def.gain`; apply `def.gain` here ONLY for URL audio (prevents double attenuation!).
    const baseGain = "url" in def ? (def.gain ?? 1) : 1;
    gainNode.gain.value = Math.max(0, (opts?.gain ?? 1) * baseGain * (1 + (nextRnd() * 2 - 1) * gj));
    src.connect(gainNode);
    if (opts?.x !== undefined && opts.y !== undefined && opts.z !== undefined && typeof ctx.createPanner === "function") {
      const panner = ctx.createPanner();
      panner.panningModel = "HRTF";
      panner.positionX.value = opts.x; panner.positionY.value = opts.y; panner.positionZ.value = opts.z;
      gainNode.connect(panner);
      panner.connect(out);
    } else {
      gainNode.connect(out);
    }
    audio.active += 1;
    src.addEventListener("ended", () => { audio.active = Math.max(0, audio.active - 1); }, { once: true });
    src.start();
  }

  function startLoopVoice(ctx: AudioContext, out: GainNode, buf: AudioBuffer, def: SoundDef, opts?: SoundLoopOptions): SoundLoopHandle {
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const baseGain = "url" in def ? (def.gain ?? 1) : 1;
    src.playbackRate.value = Math.max(0.1, opts?.rate ?? 1);
    const gainNode = ctx.createGain();
    gainNode.gain.value = Math.max(0, (opts?.gain ?? 1) * baseGain);
    src.connect(gainNode);
    const panner =
      opts?.x !== undefined && opts.y !== undefined && opts.z !== undefined && typeof ctx.createPanner === "function"
        ? (() => {
            const p = ctx.createPanner();
            p.panningModel = "HRTF";
            p.positionX.value = opts.x; p.positionY.value = opts.y; p.positionZ.value = opts.z;
            gainNode.connect(p);
            p.connect(out);
            return p;
          })()
        : (() => { gainNode.connect(out); return undefined; })();
    audio.active += 1;
    const st = { active: true };
    src.addEventListener("ended", () => {
      if (st.active) { st.active = false; audio.active = Math.max(0, audio.active - 1); }
      activeLoops.delete(handle);
    }, { once: true });
    src.start();
    const handle: SoundLoopHandle = {
      get active(): boolean { return st.active; },
      set(next): void {
        if (!st.active || audio.disposed) return;
        const t = ctx.currentTime;
        if (next.gain !== undefined && Number.isFinite(next.gain)) {
          const g = Math.max(0, next.gain * baseGain);
          if (typeof gainNode.gain.setTargetAtTime === "function") gainNode.gain.setTargetAtTime(g, t, 0.025);
          else gainNode.gain.value = g;
        }
        if (next.rate !== undefined && Number.isFinite(next.rate)) {
          const r = Math.max(0.1, next.rate);
          if (typeof src.playbackRate.setTargetAtTime === "function") src.playbackRate.setTargetAtTime(r, t, 0.025);
          else src.playbackRate.value = r;
        }
        if (panner !== undefined && next.x !== undefined && next.y !== undefined && next.z !== undefined) {
          panner.positionX.value = next.x; panner.positionY.value = next.y; panner.positionZ.value = next.z;
        }
      },
      stop(fadeSec = 0): void {
        if (!st.active) return;
        st.active = false;
        audio.active = Math.max(0, audio.active - 1);
        activeLoops.delete(handle);
        const fade = Number.isFinite(fadeSec) ? Math.max(0, fadeSec) : 0;
        if (fade > 0 && typeof gainNode.gain.linearRampToValueAtTime === "function") {
          const t = ctx.currentTime;
          if (typeof gainNode.gain.setValueAtTime === "function") gainNode.gain.setValueAtTime(gainNode.gain.value, t);
          gainNode.gain.linearRampToValueAtTime(0, t + fade);
          try { src.stop(t + fade); } catch { /* already stopped */ }
        } else {
          try { src.stop(); } catch { /* already stopped */ }
        }
      },
    };
    activeLoops.add(handle);
    return handle;
  }

  return {
    get output(): GainNode | undefined {
      ensureContext();
      return audio.out;
    },
    get activeVoices(): number { return audio.active; },
    play(id, opts): void {
      if (audio.disposed) return;
      const def = defs[id];
      if (def === undefined) throw new RangeError(`Unknown sound id "${id}"`);
      if (audio.active >= maxVoices) return;
      const ctx = ensureContext();
      if (ctx === undefined || audio.out === undefined) return;
      // Never queue voices onto a suspended context (avoids 16-voice burst on first user click!).
      if (ctx.state !== "running") {
        if (ctx.state === "suspended") void ctx.resume();
        return;
      }
      const buf = bufferFor(ctx, id, def);
      if (buf !== undefined) startVoice(ctx, audio.out, buf, def, opts);
    },
    loop(id, opts): SoundLoopHandle {
      if (audio.disposed) return NOOP_LOOP;
      const def = defs[id];
      if (def === undefined) throw new RangeError(`Unknown sound id "${id}"`);
      if (audio.active >= maxVoices) return NOOP_LOOP;
      const ctx = ensureContext();
      if (ctx === undefined || audio.out === undefined) return NOOP_LOOP;
      if (ctx.state !== "running") {
        if (ctx.state === "suspended") void ctx.resume();
        return NOOP_LOOP;
      }
      const buf = bufferFor(ctx, id, def);
      return buf === undefined ? NOOP_LOOP : startLoopVoice(ctx, audio.out, buf, def, opts);
    },
    setListener(pos, forward): void {
      const ctx = audio.ctx;
      if (ctx === undefined || audio.disposed) return;
      const l = ctx.listener;
      if ("positionX" in l) {
        l.positionX.value = pos.x; l.positionY.value = pos.y; l.positionZ.value = pos.z;
        l.forwardX.value = forward.x; l.forwardY.value = forward.y; l.forwardZ.value = forward.z;
      }
    },
    dispose(): void {
      for (const h of Array.from(activeLoops)) h.stop(0);
      activeLoops.clear();
      audio.disposed = true;
      bufferCache.clear();
      urlPending.clear();
      audio.out?.disconnect();
      audio.limiter?.disconnect();
      if (audio.owned && audio.ctx !== undefined) void audio.ctx.close();
      audio.ctx = undefined;
      audio.out = undefined;
      audio.limiter = undefined;
      audio.active = 0;
    },
  };
}
