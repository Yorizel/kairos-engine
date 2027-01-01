// kairos/client/sound — Kairos Sound Engine v2 Hybrid:
// Lazy on-demand synthesis (+ warm()), deterministic per-variant seed, PolyBLEP/Modal/Karplus, BusGraph (sfx/ui/music/ambience/master + optional HPF + limiter),
// Sidechain/Ducking, Priority + Voice Stealing + minGapSec, Wwise-style data containers, shared FDN Reverb ConvolverNode (normalize=false, post-bus send),
// Snapshots, resilient loops, stereo mix & makeSoundStage.

import type { Vec3 } from "../protocol/volume.ts";
import { makeClientRng } from "./_rng.ts";
import { cueSeedFor, listAllSoundLeaves, renderFdnImpulseResponse, renderSoundPcm, resolveSoundLeaves, type ResolvedSoundLeaf } from "./_sound_dsp.ts";
import { inspectAudioPcm } from "./_sound_inspect.ts";
import { computeSpatialGains, DEFAULT_MASTER_GAIN, encodeWav, makeSoundRecorder, mixSoundTrackPcm, safeGain, safePosRate, type EncodeWavOptions, type MixSoundTrackOptions, type SoundRecorder, type SoundTrackMetaOptions } from "./_sound_mix.ts";
import { makeSoundStage } from "./_sound_stage.ts";
import type {
  AudioBandEnergy,
  AudioInspection,
  AudioIssueCode,
  BusConfig,
  DuckSpec,
  KarplusSourceSpec,
  LayerContainerDef,
  LayeredSoundDef,
  ModalModeSpec,
  ModalSourceSpec,
  NoiseKind,
  OscSourceSpec,
  OscWave,
  RandomSoundDef,
  SoundBank,
  SoundBankOptions,
  SoundBusId,
  SoundCueSpec,
  SoundCues,
  SoundDef,
  SoundFilterKind,
  SoundFilterSpec,
  SoundLayer,
  SoundLoopHandle,
  SoundLoopOptions,
  SoundLoopRule,
  SoundPlayOptions,
  SoundReverbSpec,
  SoundSink,
  SoundSnapshotSpec,
  SoundStage,
  SoundStageSpec,
  SoundTrackData,
  SoundTrackEvent,
  SoundTrackListenerSample,
  SoundTrackLoop,
  SoundTrackLoopSample,
  StereoPcm,
  SwitchSoundDef,
  UrlSoundDef,
} from "./_sound_types.ts";

export {
  encodeWav,
  inspectAudioPcm as inspectSound,
  makeSoundRecorder,
  makeSoundStage,
  mixSoundTrackPcm as mixSoundTrack,
  renderSoundPcm as renderSound,
  type AudioBandEnergy,
  type AudioInspection,
  type AudioIssueCode,
  type BusConfig,
  type DuckSpec,
  type EncodeWavOptions,
  type KarplusSourceSpec,
  type LayerContainerDef,
  type LayeredSoundDef,
  type MixSoundTrackOptions,
  type ModalModeSpec,
  type ModalSourceSpec,
  type NoiseKind,
  type OscSourceSpec,
  type OscWave,
  type RandomSoundDef,
  type SoundBank,
  type SoundBankOptions,
  type SoundBusId,
  type SoundCueSpec,
  type SoundCues,
  type SoundDef,
  type SoundFilterKind,
  type SoundFilterSpec,
  type SoundLayer,
  type SoundLoopHandle,
  type SoundLoopOptions,
  type SoundLoopRule,
  type SoundPlayOptions,
  type SoundRecorder,
  type SoundReverbSpec,
  type SoundSink,
  type SoundSnapshotSpec,
  type SoundStage,
  type SoundStageSpec,
  type SoundTrackData,
  type SoundTrackEvent,
  type SoundTrackListenerSample,
  type SoundTrackLoop,
  type SoundTrackLoopSample,
  type SoundTrackMetaOptions,
  type StereoPcm,
  type SwitchSoundDef,
  type UrlSoundDef,
};

interface ActiveVoiceRecord {
  readonly priority: number;
  readonly startedAt: number;
  readonly stop: () => void;
}

interface BusNodeGroup {
  readonly input: GainNode;
  readonly duckGain: GainNode;
  readonly userGain: GainNode;
  readonly reverbTap: GainNode;
}

interface VirtualLoopEntry {
  readonly id: string;
  readonly def: SoundDef;
  opts: SoundLoopOptions;
  active: boolean;
  liveSrc: AudioBufferSourceNode | undefined;
  liveGain: GainNode | undefined;
  livePan: StereoPannerNode | undefined;
  liveLeafGain: number;
  voiceRec: ActiveVoiceRecord | undefined;
}

const SUB_BUSES: ReadonlyArray<Exclude<SoundBusId, "master">> = ["sfx", "ui", "music", "ambience"];
const PENDING_PLAY_TTL_SEC = 0.15;

function setParamSmooth(param: AudioParam, value: number, now: number, fadeSec: number): void {
  if (typeof param.cancelScheduledValues === "function") param.cancelScheduledValues(now);
  if (fadeSec > 0 && typeof param.linearRampToValueAtTime === "function") {
    if (typeof param.setValueAtTime === "function") param.setValueAtTime(param.value, now);
    param.linearRampToValueAtTime(value, now + fadeSec);
  } else if (typeof param.setTargetAtTime === "function") {
    param.setTargetAtTime(value, now, 0.02);
  } else {
    param.value = value;
  }
}

export function makeSoundBank(defs: Readonly<Record<string, SoundDef>>, options: SoundBankOptions = {}): SoundBank {
  const maxVoices = Math.max(1, Math.floor(options.maxVoices ?? 24));
  const sampleRate = options.sampleRate ?? 44100;
  const baseSeed = (options.seed ?? 1) >>> 0;
  const rng = makeClientRng(baseSeed);
  const readNow = options.nowSec ?? (() => performance.now() / 1000);

  const pcmCache = new Map<string, Float32Array>();
  const bufferCache = new Map<string, AudioBuffer>();
  const urlPending = new Map<string, Promise<AudioBuffer | undefined>>();
  const urlFailed = new Set<string>();
  const lastGapAt = new Map<string, number>();
  const activeVoices = new Set<ActiveVoiceRecord>();
  const virtualLoops = new Set<VirtualLoopEntry>();
  const pendingPlays: Array<{ readonly id: string; readonly opts: SoundPlayOptions | undefined; readonly expiresAt: number }> = [];

  const desiredBusGains = new Map<Exclude<SoundBusId, "master">, number>();
  for (const bId of SUB_BUSES) desiredBusGains.set(bId, options.buses?.[bId]?.gain ?? 1);

  const audio: {
    ctx: AudioContext | undefined;
    masterIn: GainNode | undefined;
    masterLpf: BiquadFilterNode | undefined;
    limiter: DynamicsCompressorNode | undefined;
    reverbIn: GainNode | undefined;
    buses: Map<Exclude<SoundBusId, "master">, BusNodeGroup>;
    owned: boolean;
    disposed: boolean;
    muted: boolean;
    masterGain: number;
    snapshot: string | null;
    listenerPos: Vec3;
    listenerFwd: Vec3;
  } = {
    ctx: options.context,
    masterIn: undefined,
    masterLpf: undefined,
    limiter: undefined,
    reverbIn: undefined,
    buses: new Map(),
    owned: options.context === undefined,
    disposed: false,
    muted: options.muted === true,
    masterGain: options.buses?.master?.gain ?? options.masterGain ?? DEFAULT_MASTER_GAIN,
    snapshot: null,
    listenerPos: { x: 0, y: 0, z: 0 },
    listenerFwd: { x: 0, y: 0, z: -1 },
  };

  function getOrSynthPcm(key: string, leaf: LayeredSoundDef): Float32Array {
    const cached = pcmCache.get(key);
    if (cached !== undefined) return cached;
    const pcm = renderSoundPcm(leaf, sampleRate, cueSeedFor(baseSeed, key));
    pcmCache.set(key, pcm);
    return pcm;
  }

  const activeSnap = (): SoundSnapshotSpec | undefined =>
    audio.snapshot === null ? undefined : options.snapshots?.[audio.snapshot];

  const effectiveMasterGain = (): number =>
    audio.muted ? 0 : (activeSnap()?.buses?.master ?? audio.masterGain);

  const effectiveBusGain = (bId: Exclude<SoundBusId, "master">): number =>
    activeSnap()?.buses?.[bId] ?? desiredBusGains.get(bId) ?? 1;

  function buildSubBuses(ctx: AudioContext, master: GainNode, reverbIn: GainNode | undefined): void {
    for (const bId of SUB_BUSES) {
      const cfg = options.buses?.[bId];
      const input = ctx.createGain();
      const duckGain = ctx.createGain();
      const userGain = ctx.createGain();
      const reverbTap = ctx.createGain();
      const bg = effectiveBusGain(bId);
      userGain.gain.value = bg;
      reverbTap.gain.value = bg;
      if (cfg?.hpfHz !== undefined && cfg.hpfHz > 10 && typeof ctx.createBiquadFilter === "function") {
        const hpf = ctx.createBiquadFilter();
        hpf.type = "highpass";
        hpf.frequency.value = cfg.hpfHz;
        input.connect(hpf);
        hpf.connect(duckGain);
      } else {
        input.connect(duckGain);
      }
      duckGain.connect(userGain);
      userGain.connect(master);
      if (reverbIn !== undefined) reverbTap.connect(reverbIn);
      audio.buses.set(bId, { input, duckGain, userGain, reverbTap });
    }
  }

  function buildBusGraph(ctx: AudioContext): void {
    const master = ctx.createGain();
    master.gain.value = effectiveMasterGain();
    audio.masterIn = master;
    const lpf = typeof ctx.createBiquadFilter === "function" ? (() => {
      const f = ctx.createBiquadFilter();
      f.type = "lowpass";
      f.frequency.value = activeSnap()?.lpfHz ?? 20_000;
      master.connect(f);
      return f;
    })() : undefined;
    audio.masterLpf = lpf;
    const masterTail: AudioNode = lpf ?? master;
    if (typeof ctx.createDynamicsCompressor === "function") {
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -3; comp.knee.value = 6; comp.ratio.value = 12;
      masterTail.connect(comp);
      comp.connect(ctx.destination);
      audio.limiter = comp;
    } else {
      masterTail.connect(ctx.destination);
    }
    if (typeof ctx.createConvolver === "function") {
      const revIn = ctx.createGain();
      const conv = ctx.createConvolver();
      // Disable ConvolverNode auto-normalization so live FDN reverb matches offline mix at every rt60!
      conv.normalize = false;
      const sr = ctx.sampleRate || sampleRate;
      const ir = renderFdnImpulseResponse(options.reverbTimeSec ?? 0.65, sr);
      const irBuf = ctx.createBuffer(2, ir.left.length, sr);
      irBuf.copyToChannel(new Float32Array(ir.left), 0);
      irBuf.copyToChannel(new Float32Array(ir.right), 1);
      conv.buffer = irBuf;
      revIn.connect(conv);
      conv.connect(master);
      audio.reverbIn = revIn;
    }
    buildSubBuses(ctx, master, audio.reverbIn);
  }

  function applyStoredListener(ctx: AudioContext): void {
    const l = ctx.listener;
    if ("positionX" in l) {
      l.positionX.value = audio.listenerPos.x; l.positionY.value = audio.listenerPos.y; l.positionZ.value = audio.listenerPos.z;
      l.forwardX.value = audio.listenerFwd.x; l.forwardY.value = audio.listenerFwd.y; l.forwardZ.value = audio.listenerFwd.z;
    }
  }

  function ensureContext(): AudioContext | undefined {
    if (audio.disposed) return undefined;
    if (audio.ctx === undefined && typeof AudioContext !== "undefined") audio.ctx = new AudioContext();
    if (audio.ctx !== undefined && audio.masterIn === undefined) {
      buildBusGraph(audio.ctx);
      applyStoredListener(audio.ctx);
      if (typeof audio.ctx.addEventListener === "function") {
        audio.ctx.addEventListener("statechange", () => { engagePending(); });
      }
    }
    return audio.ctx;
  }

  function bufferForLeaf(ctx: AudioContext, key: string, leaf: LayeredSoundDef | UrlSoundDef): AudioBuffer | undefined {
    const cached = bufferCache.get(key);
    if (cached !== undefined) return cached;
    if ("layers" in leaf) {
      const pcm = getOrSynthPcm(key, leaf);
      const buf = ctx.createBuffer(1, pcm.length, sampleRate);
      buf.copyToChannel(new Float32Array(pcm), 0);
      bufferCache.set(key, buf);
      return buf;
    }
    if (urlFailed.has(leaf.url)) return undefined;
    if (!urlPending.has(key) && typeof fetch === "function") {
      urlPending.set(
        key,
        fetch(leaf.url)
          .then((res) => { if (!res.ok) throw new Error(`HTTP ${String(res.status)} fetching "${leaf.url}"`); return res.arrayBuffer(); })
          .then((ab) => ctx.decodeAudioData(ab))
          .then((buf) => { urlPending.delete(key); bufferCache.set(key, buf); engagePending(); return buf; })
          .catch((err: unknown) => {
            urlPending.delete(key);
            urlFailed.add(leaf.url);
            options.onLoadError?.(leaf.url, err);
            return undefined;
          }),
      );
    }
    return undefined;
  }

  function triggerDuck(ctx: AudioContext, duck: DuckSpec): void {
    const minG = Math.pow(10, -Math.abs(duck.db) / 20);
    const t = ctx.currentTime;
    const rise = duck.riseSec ?? 0.015;
    const hold = duck.holdSec ?? 0.08;
    const rel = duck.releaseSec ?? 0.25;
    for (const tb of duck.targets) {
      const node = audio.buses.get(tb)?.duckGain;
      if (node === undefined) continue;
      if (typeof node.gain.cancelScheduledValues === "function") node.gain.cancelScheduledValues(t);
      if (typeof node.gain.setValueAtTime === "function" && typeof node.gain.linearRampToValueAtTime === "function") {
        node.gain.setValueAtTime(node.gain.value, t);
        node.gain.linearRampToValueAtTime(minG, t + rise);
        node.gain.setValueAtTime(minG, t + rise + hold);
        node.gain.linearRampToValueAtTime(1, t + rise + hold + rel);
      } else {
        node.gain.value = minG;
      }
    }
  }

  function ensureVoiceSlot(priority: number, allowEqualSteal: boolean): boolean {
    if (activeVoices.size < maxVoices) return true;
    const victim: { rec: ActiveVoiceRecord | undefined } = { rec: undefined };
    for (const rec of activeVoices) {
      const canSteal = allowEqualSteal ? rec.priority <= priority : rec.priority < priority;
      if (!canSteal) continue;
      if (victim.rec === undefined || rec.priority < victim.rec.priority || (rec.priority === victim.rec.priority && rec.startedAt < victim.rec.startedAt)) {
        victim.rec = rec;
      }
    }
    if (victim.rec === undefined) return false;
    victim.rec.stop();
    return true;
  }

  function routeTailToBus(ctx: AudioContext, gainNode: GainNode, pan: number, busId: Exclude<SoundBusId, "master">, revSend: number): void {
    const bus = audio.buses.get(busId);
    const busOut = bus?.input ?? audio.masterIn;
    if (busOut === undefined) return;
    const tail: AudioNode = typeof ctx.createStereoPanner === "function" && Math.abs(pan) > 1e-3 ? (() => {
      const p = ctx.createStereoPanner();
      p.pan.value = pan;
      gainNode.connect(p);
      return p;
    })() : gainNode;
    tail.connect(busOut);
    if (revSend > 0 && bus !== undefined && audio.reverbIn !== undefined) {
      const send = ctx.createGain();
      send.gain.value = Math.min(1, revSend);
      tail.connect(send);
      // Route through per-bus reverbTap so muting/lowering the bus also scales its reverb send!
      send.connect(bus.reverbTap);
    }
  }

  function computeLeafGain(_def: SoundDef, resolved: ResolvedSoundLeaf, atten: number, opts?: SoundPlayOptions): number {
    const gj = resolved.gainJitter ?? 0.05;
    const leafGain = "url" in resolved.leaf ? (resolved.leaf.gain ?? 1) : 1;
    return Math.max(0, safeGain(opts?.gain) * resolved.gainMul * leafGain * atten * (1 + (rng.next() * 2 - 1) * gj));
  }

  function startOneShotLeaf(ctx: AudioContext, buf: AudioBuffer, def: SoundDef, resolved: ResolvedSoundLeaf, opts?: SoundPlayOptions): void {
    const prio = opts?.priority ?? def.priority ?? 0;
    if (!ensureVoiceSlot(prio, true)) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const pj = resolved.pitchJitter ?? 0.04;
    src.playbackRate.value = Math.max(0.1, safePosRate(opts?.rate) * (1 + (rng.next() * 2 - 1) * pj));
    const gainNode = ctx.createGain();
    const sp = computeSpatialGains(opts, audio.listenerPos, audio.listenerFwd);
    gainNode.gain.value = computeLeafGain(def, resolved, sp.atten, opts);
    src.connect(gainNode);
    routeTailToBus(ctx, gainNode, sp.pan, opts?.bus ?? def.bus ?? "sfx", def.reverbSend ?? 0);
    const rec: ActiveVoiceRecord = { priority: prio, startedAt: readNow(), stop: () => { activeVoices.delete(rec); try { src.stop(); } catch { /* stopped */ } } };
    activeVoices.add(rec);
    src.addEventListener("ended", () => { activeVoices.delete(rec); }, { once: true });
    src.start();
  }

  function connectLoopNode(ctx: AudioContext, gainNode: GainNode, pan: number, busId: Exclude<SoundBusId, "master">): StereoPannerNode | undefined {
    const busOut = audio.buses.get(busId)?.input ?? audio.masterIn;
    if (busOut === undefined) return undefined;
    if (typeof ctx.createStereoPanner === "function") {
      const p = ctx.createStereoPanner();
      p.pan.value = pan;
      gainNode.connect(p);
      p.connect(busOut);
      return p;
    }
    gainNode.connect(busOut);
    return undefined;
  }

  function bindLoopNodes(ctx: AudioContext, vl: VirtualLoopEntry, buf: AudioBuffer, leafGain: number, prio: number): void {
    const src = ctx.createBufferSource();
    src.buffer = buf; src.loop = true; src.playbackRate.value = safePosRate(vl.opts.rate);
    const gainNode = ctx.createGain();
    const sp = computeSpatialGains(vl.opts, audio.listenerPos, audio.listenerFwd);
    gainNode.gain.value = safeGain(vl.opts.gain) * leafGain * sp.atten;
    src.connect(gainNode);
    const panner = connectLoopNode(ctx, gainNode, sp.pan, vl.opts.bus ?? vl.def.bus ?? "sfx");
    const rec: ActiveVoiceRecord = {
      priority: prio,
      startedAt: readNow(),
      stop: () => {
        activeVoices.delete(rec);
        if (vl.liveSrc === src) vl.liveSrc = undefined;
        try { src.stop(); } catch { /* stopped */ }
      },
    };
    activeVoices.add(rec);
    vl.liveSrc = src; vl.liveGain = gainNode; vl.livePan = panner; vl.liveLeafGain = leafGain; vl.voiceRec = rec;
    // Guard against stale ended events from previously stolen sources clearing the replacement source!
    src.addEventListener("ended", () => {
      activeVoices.delete(rec);
      if (vl.liveSrc === src) vl.liveSrc = undefined;
    }, { once: true });
    src.start();
  }

  function tryEngageLoop(vl: VirtualLoopEntry): void {
    if (!vl.active || vl.liveSrc !== undefined || audio.disposed) return;
    const ctx = ensureContext();
    if (ctx === undefined || ctx.state !== "running") return;
    const resolved = resolveSoundLeaves(vl.id, vl.def, vl.opts.variant, () => rng.next())[0];
    const prio = vl.def.priority ?? 5;
    const buf = resolved === undefined ? undefined : bufferForLeaf(ctx, resolved.key, resolved.leaf);
    // Continuous loops only steal strictly lower-priority voices (prevents equal-priority loop thrashing!).
    if (resolved === undefined || buf === undefined || !ensureVoiceSlot(prio, false)) return;
    const leafGain = resolved.gainMul * ("url" in resolved.leaf ? (resolved.leaf.gain ?? 1) : 1);
    bindLoopNodes(ctx, vl, buf, leafGain, prio);
  }

  function emitOnPlay(id: string, now: number, opts?: SoundPlayOptions): void {
    if (options.onPlay === undefined) return;
    options.onPlay(opts === undefined ? { id, atSec: now } : { id, atSec: now, ...opts });
  }

  function checkGapAllowed(id: string, minGapSec: number | undefined, now: number): boolean {
    if (minGapSec === undefined || minGapSec <= 0) return true;
    const prev = lastGapAt.get(id);
    if (prev !== undefined && now - prev < minGapSec) return false;
    lastGapAt.set(id, now);
    return true;
  }

  function dispatchAudible(ctx: AudioContext, id: string, def: SoundDef, opts?: SoundPlayOptions): void {
    if (def.duck !== undefined) triggerDuck(ctx, def.duck);
    for (const resolved of resolveSoundLeaves(id, def, opts?.variant, () => rng.next())) {
      const buf = bufferForLeaf(ctx, resolved.key, resolved.leaf);
      if (buf !== undefined) startOneShotLeaf(ctx, buf, def, resolved, opts);
    }
  }

  function engagePending(): void {
    if (audio.disposed || audio.ctx === undefined || audio.ctx.state !== "running") return;
    const ctx = audio.ctx;
    const now = readNow();
    const ready = pendingPlays.splice(0);
    for (const p of ready) {
      const def = defs[p.id];
      // Dispatch directly without re-running minGapSec or firing onPlay a second time!
      if (p.expiresAt >= now && def !== undefined) dispatchAudible(ctx, p.id, def, p.opts);
    }
    for (const vl of virtualLoops) {
      if (vl.active && vl.liveSrc === undefined) tryEngageLoop(vl);
    }
  }

  function playInternal(id: string, opts?: SoundPlayOptions): void {
    if (audio.disposed) return;
    const def = defs[id];
    if (def === undefined) throw new RangeError(`Unknown sound id "${id}"`);
    const now = readNow();
    if (!checkGapAllowed(id, def.minGapSec, now)) return;
    emitOnPlay(id, now, opts);
    const ctx = ensureContext();
    if (ctx === undefined) return;
    if (ctx.state !== "running") {
      if (ctx.state === "suspended") void ctx.resume();
      if (pendingPlays.length >= maxVoices * 2) pendingPlays.shift();
      pendingPlays.push({ id, opts, expiresAt: now + PENDING_PLAY_TTL_SEC });
      return;
    }
    dispatchAudible(ctx, id, def, opts);
  }

  function applyBusParams(fadeSec: number): void {
    const ctx = audio.ctx;
    if (ctx === undefined) return;
    const t = ctx.currentTime;
    if (audio.masterIn !== undefined) setParamSmooth(audio.masterIn.gain, effectiveMasterGain(), t, fadeSec);
    for (const bId of SUB_BUSES) {
      const node = audio.buses.get(bId);
      if (node === undefined) continue;
      const g = effectiveBusGain(bId);
      setParamSmooth(node.userGain.gain, g, t, fadeSec);
      setParamSmooth(node.reverbTap.gain, g, t, fadeSec);
    }
    if (audio.masterLpf !== undefined) setParamSmooth(audio.masterLpf.frequency, activeSnap()?.lpfHz ?? 20_000, t, fadeSec);
  }

  return {
    cues: {
      sound(spec, ctx): void {
        playInternal(spec.id, {
          ...(spec.gain === undefined ? {} : { gain: spec.gain }),
          ...(spec.rate === undefined ? {} : { rate: spec.rate }),
          ...(spec.variant === undefined ? {} : { variant: spec.variant }),
          ...(spec.positional === true ? { x: ctx.point.x, y: ctx.point.y, z: ctx.point.z } : {}),
        });
      },
    },
    get output(): GainNode | undefined { ensureContext(); return audio.masterIn; },
    get activeVoices(): number { return activeVoices.size; },
    get muted(): boolean { return audio.muted; },
    setMuted(muted): void {
      audio.muted = muted;
      if (audio.masterIn !== undefined && audio.ctx !== undefined) {
        setParamSmooth(audio.masterIn.gain, effectiveMasterGain(), audio.ctx.currentTime, 0.02);
      }
    },
    setBusGain(bus, gain, fadeSec = 0.04): void {
      const g = safeGain(gain);
      if (bus === "master") audio.masterGain = g;
      else desiredBusGains.set(bus, g);
      applyBusParams(fadeSec);
    },
    setSnapshot(name, fadeSec = 0.15): void {
      audio.snapshot = name;
      applyBusParams(fadeSec);
    },
    warm(ids): void {
      const ctx = audio.ctx;
      for (const id of ids ?? Object.keys(defs)) {
        const def = defs[id];
        if (def === undefined) continue;
        for (const { key, leaf } of listAllSoundLeaves(id, def)) {
          if ("layers" in leaf) getOrSynthPcm(key, leaf);
          else if (ctx !== undefined) bufferForLeaf(ctx, key, leaf);
        }
      }
    },
    play: playInternal,
    loop(id, opts): SoundLoopHandle {
      const def = defs[id];
      if (def === undefined) throw new RangeError(`Unknown sound id "${id}"`);
      if (audio.disposed) return { active: false, set(): void {}, stop(): void {} };
      const vl: VirtualLoopEntry = { id, def, opts: opts ?? {}, active: true, liveSrc: undefined, liveGain: undefined, livePan: undefined, liveLeafGain: 1, voiceRec: undefined };
      virtualLoops.add(vl);
      const ctx = ensureContext();
      if (ctx !== undefined && ctx.state === "suspended") void ctx.resume();
      tryEngageLoop(vl);
      return {
        get active(): boolean { return vl.active; },
        set(next): void {
          if (!vl.active || audio.disposed) return;
          vl.opts = { ...vl.opts, ...next };
          if (vl.liveSrc === undefined) { tryEngageLoop(vl); return; }
          const c = audio.ctx;
          if (c === undefined) return;
          const sp = computeSpatialGains(vl.opts, audio.listenerPos, audio.listenerFwd);
          if (vl.liveGain !== undefined) setParamSmooth(vl.liveGain.gain, safeGain(vl.opts.gain) * vl.liveLeafGain * sp.atten, c.currentTime, 0.02);
          if (next.rate !== undefined) setParamSmooth(vl.liveSrc.playbackRate, safePosRate(next.rate), c.currentTime, 0.02);
          if (vl.livePan !== undefined) vl.livePan.pan.value = sp.pan;
        },
        stop(fadeSec = 0): void {
          if (!vl.active) return;
          vl.active = false;
          virtualLoops.delete(vl);
          if (vl.voiceRec !== undefined) activeVoices.delete(vl.voiceRec);
          const src = vl.liveSrc;
          const g = vl.liveGain;
          const c = audio.ctx;
          vl.liveSrc = undefined; vl.liveGain = undefined; vl.livePan = undefined; vl.voiceRec = undefined;
          if (src === undefined) return;
          const fade = Number.isFinite(fadeSec) ? Math.max(0, fadeSec) : 0;
          if (fade > 0 && g !== undefined && c !== undefined && typeof g.gain.linearRampToValueAtTime === "function") {
            setParamSmooth(g.gain, 0, c.currentTime, fade);
            try { src.stop(c.currentTime + fade); } catch { /* stopped */ }
          } else {
            try { src.stop(); } catch { /* stopped */ }
          }
        },
      };
    },
    setListener(pos, forward): void {
      audio.listenerPos = { x: pos.x, y: pos.y, z: pos.z };
      audio.listenerFwd = { x: forward.x, y: forward.y, z: forward.z };
      if (audio.ctx !== undefined && !audio.disposed) applyStoredListener(audio.ctx);
    },
    dispose(): void {
      audio.disposed = true;
      for (const vl of Array.from(virtualLoops)) {
        vl.active = false;
        if (vl.liveSrc !== undefined) { try { vl.liveSrc.stop(); } catch { /* stopped */ } }
      }
      virtualLoops.clear();
      for (const rec of Array.from(activeVoices)) rec.stop();
      activeVoices.clear();
      pendingPlays.length = 0;
      bufferCache.clear();
      urlPending.clear();
      urlFailed.clear();
      audio.masterIn?.disconnect();
      audio.masterLpf?.disconnect();
      audio.limiter?.disconnect();
      audio.reverbIn?.disconnect();
      audio.buses.clear();
      if (audio.owned && audio.ctx !== undefined) void audio.ctx.close();
      audio.ctx = undefined;
      audio.masterIn = undefined;
      audio.masterLpf = undefined;
      audio.limiter = undefined;
      audio.reverbIn = undefined;
    },
  };
}
