// Pure TypeScript stereo-aware audio inspection & Cooley-Tukey Radix-2 FFT (0 external deps: powers `inspectAudioPcm` AND `kairos preview --sound`!).

import type { AudioBandEnergy, AudioInspection, AudioIssueCode, StereoPcm } from "./_sound_types.ts";

const MIN_DB = -120;
const toDb = (lin: number): number => (lin <= 1e-6 ? MIN_DB : 20 * Math.log10(lin));
const pct = (v: number): string => `${String(Math.round(v * 100))}%`;

/** In-place iterative Cooley-Tukey radix-2 FFT (`re.length` must be a power of 2). */
export function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  const rev = { j: 0 };
  for (let i = 1; i < n; i += 1) {
    const step = { bit: n >> 1 };
    while ((rev.j & step.bit) !== 0) {
      rev.j ^= step.bit;
      step.bit >>= 1;
    }
    rev.j ^= step.bit;
    if (i < rev.j) {
      const tr = re[i] ?? 0; re[i] = re[rev.j] ?? 0; re[rev.j] = tr;
      const ti = im[i] ?? 0; im[i] = im[rev.j] ?? 0; im[rev.j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      const w = { re: 1, im: 0 };
      for (let k = 0; k < half; k += 1) {
        const uRe = re[i + k] ?? 0;
        const uIm = im[i + k] ?? 0;
        const r2 = re[i + k + half] ?? 0;
        const i2 = im[i + k + half] ?? 0;
        const vRe = r2 * w.re - i2 * w.im;
        const vIm = r2 * w.im + i2 * w.re;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + half] = uRe - vRe;
        im[i + k + half] = uIm - vIm;
        const nextRe = w.re * wRe - w.im * wIm;
        w.im = w.re * wIm + w.im * wRe;
        w.re = nextRe;
      }
    }
  }
}

interface ChannelStats {
  readonly length: number;
  readonly channels: ReadonlyArray<Float32Array>;
  readonly means: ReadonlyArray<number>;
  readonly nonFinite: boolean;
  readonly peak: number;
  readonly rms: number;
  readonly dc: number;
  readonly clipped: number;
  readonly crossings: number;
}

const CLIP_SAMPLE_THRESHOLD = Math.pow(10, -0.1 / 20); // -0.1 dBFS (~0.98855)

function scanOneChannel(
  ch: Float32Array,
  n: number,
  st: { sumSq: number; peak: number; clipped: number; crossings: number; nonFinite: boolean; worstDc: number },
): number {
  const c = { sum: 0, prev: 0 };
  for (let i = 0; i < n; i += 1) {
    const s = ch[i] ?? 0;
    if (!Number.isFinite(s)) { st.nonFinite = true; continue; }
    const a = Math.abs(s);
    if (a > st.peak) st.peak = a;
    if (a >= CLIP_SAMPLE_THRESHOLD) st.clipped += 1;
    st.sumSq += s * s;
    c.sum += s;
    if (i > 0 && ((c.prev >= 0 && s < 0) || (c.prev < 0 && s >= 0))) st.crossings += 1;
    c.prev = s;
  }
  const mean = n > 0 ? c.sum / n : 0;
  if (Math.abs(mean) > Math.abs(st.worstDc)) st.worstDc = mean;
  return mean;
}

function scanChannels(pcm: Float32Array | StereoPcm): ChannelStats {
  const isStereo = !(pcm instanceof Float32Array);
  const n = isStereo ? Math.min(pcm.left.length, pcm.right.length) : pcm.length;
  const channels: ReadonlyArray<Float32Array> = isStereo ? [pcm.left, pcm.right] : [pcm];
  const st = { sumSq: 0, peak: 0, clipped: 0, crossings: 0, nonFinite: false, worstDc: 0 };
  const means = channels.map((ch) => scanOneChannel(ch, n, st));
  const denom = Math.max(1, n * channels.length);
  return {
    length: n,
    channels,
    means,
    nonFinite: st.nonFinite,
    peak: st.peak,
    rms: Math.sqrt(st.sumSq / denom),
    dc: st.worstDc,
    clipped: st.clipped,
    crossings: st.crossings / channels.length,
  };
}

function accumulateChannelBands(
  ch: Float32Array,
  nSamples: number,
  mean: number,
  sr: number,
  acc: { sub: number; low: number; mid: number; high: number },
): void {
  // 4096-point FFT gives ~10.8 Hz resolution at 44.1 kHz (crisp 20-80 Hz Sub band!), padded from -N/2 so t=0 attacks aren't under-weighted!
  const fftN = 4096;
  const hop = 2048;
  const re = new Float64Array(fftN);
  const im = new Float64Array(fftN);
  for (let base = -(fftN >> 1); base < nSamples; base += hop) {
    for (let i = 0; i < fftN; i += 1) {
      const idx = base + i;
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (fftN - 1));
      const raw = idx >= 0 && idx < nSamples ? (ch[idx] ?? 0) - mean : 0;
      re[i] = Number.isFinite(raw) ? raw * w : 0;
      im[i] = 0;
    }
    fftRadix2(re, im);
    for (let bin = 1; bin < fftN / 2; bin += 1) {
      const hz = (bin * sr) / fftN;
      if (hz < 20) continue;
      const p = (re[bin] ?? 0) ** 2 + (im[bin] ?? 0) ** 2;
      if (hz < 80) acc.sub += p;
      else if (hz < 300) acc.low += p;
      else if (hz < 2500) acc.mid += p;
      else acc.high += p;
    }
  }
}

function computeStereoSpectralBands(stats: ChannelStats, sr: number): AudioBandEnergy {
  const acc = { sub: 0, low: 0, mid: 0, high: 0 };
  for (let c = 0; c < stats.channels.length; c += 1) {
    const ch = stats.channels[c];
    if (ch !== undefined) accumulateChannelBands(ch, stats.length, stats.means[c] ?? 0, sr, acc);
  }
  const total = acc.sub + acc.low + acc.mid + acc.high;
  if (total <= 1e-12) return { sub: 0, low: 0, mid: 0, high: 0 };
  return { sub: acc.sub / total, low: acc.low / total, mid: acc.mid / total, high: acc.high / total };
}

function detectAudioIssues(m: {
  readonly nonFinite: boolean;
  readonly peak: number;
  readonly peakDb: number;
  readonly crestDb: number;
  readonly dcOffset: number;
  readonly clipped: number;
  readonly bands: AudioBandEnergy;
}): ReadonlyArray<AudioIssueCode> {
  if (m.nonFinite) return ["non_finite"];
  if (m.peak < 1e-4) return ["silent"];
  const issues: AudioIssueCode[] = [];
  if (m.peakDb >= -0.3 || m.clipped >= 1) issues.push("clipping");
  if (m.crestDb < 3.0) issues.push("crushed_dynamics");
  if (Math.abs(m.dcOffset) > 0.005) issues.push("dc_offset");
  if (m.bands.high > 0.55) issues.push("harsh_highs");
  return issues;
}

/** Analyzes mono or stereo PCM (per-channel power, worst-channel DC, NaN guard, 4096-pt FFT bands & defect flags; 0 deps). */
export function inspectAudioPcm(pcm: Float32Array | StereoPcm, sampleRate = 44100): AudioInspection {
  if (!Number.isFinite(sampleRate) || sampleRate < 8000) {
    throw new RangeError(`Invalid sampleRate for inspectAudioPcm: ${String(sampleRate)}`);
  }
  const stats = scanChannels(pcm);
  const durationSec = stats.length / sampleRate;
  const rmsDb = toDb(stats.rms);
  const peakDb = toDb(stats.peak);
  const crestDb = stats.nonFinite || stats.peak < 1e-4 ? 0 : Math.max(0, peakDb - rmsDb);
  const zcrHz = durationSec > 0 ? stats.crossings / durationSec : 0;
  const bands = stats.nonFinite || stats.peak < 1e-4 ? { sub: 0, low: 0, mid: 0, high: 0 } : computeStereoSpectralBands(stats, sampleRate);
  const issues = detectAudioIssues({ nonFinite: stats.nonFinite, peak: stats.peak, peakDb, crestDb, dcOffset: stats.dc, clipped: stats.clipped, bands });
  const dcStr = `${stats.dc >= 0 ? "+" : ""}${stats.dc.toFixed(4)}`;
  const summary =
    `dur=${durationSec.toFixed(2)}s rms=${rmsDb.toFixed(1)}dB peak=${peakDb.toFixed(1)}dB crest=${crestDb.toFixed(1)}dB ` +
    `dc=${dcStr} zcr=${String(Math.round(zcrHz))}Hz ` +
    `sub=${pct(bands.sub)} low=${pct(bands.low)} mid=${pct(bands.mid)} high=${pct(bands.high)} ` +
    `issues=${issues.length === 0 ? "none" : issues.join(",")}`;
  return { sampleRate, durationSec, rmsDb, peakDb, crestDb, dcOffset: stats.dc, zcrHz, bands, issues, summary };
}
