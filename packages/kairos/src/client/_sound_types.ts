// Internal Sound Engine v2 declarative types (ZERO cycles: imported by _sound_dsp, _sound_mix, _sound_stage, and sound.ts).

import type { EntityId } from "../protocol/ids.ts";
import type { Vec3 } from "../protocol/volume.ts";
import type { EntityQuerySpec } from "../sim/system.ts";
import type { World } from "../sim/world.ts";

export type OscWave = "sine" | "triangle" | "sawtooth" | "square";
export type NoiseKind = "white" | "pink";
export type SoundFilterKind = "lowpass" | "bandpass" | "highpass";
export type SoundBusId = "sfx" | "ui" | "music" | "ambience" | "master";

export interface OscSourceSpec {
  readonly wave: OscWave;
  readonly freqFrom: number;
  readonly freqTo?: number;
  /** Optional pitch-envelope duration in seconds (drops freqFrom -> freqTo quickly then sustains at freqTo for cinema sub-punch!). */
  readonly pitchDecaySec?: number;
  readonly fmRatio?: number;
  readonly fmDepth?: number;
}

export interface ModalModeSpec {
  readonly freq: number;
  readonly amp: number;
  readonly decaySec: number;
}

export interface ModalSourceSpec {
  readonly modes: ReadonlyArray<ModalModeSpec>;
  readonly exciteNoise?: number;
  /** Lowpass cutoff in Hz for the impact exciter (default 2400 Hz — replaces harsh raw white-noise buzz!). */
  readonly exciteCutoffHz?: number;
  /** Initial mechanical tension pitch-drop ratio (e.g. 0.15 starts modes at 1.15x freq and relaxes to 1.0x). */
  readonly pitchDrop?: number;
  /** Duration in seconds of the initial mechanical pitch drop (default 0.025 s). */
  readonly pitchDropSec?: number;
}

export interface KarplusSourceSpec {
  readonly freq: number;
  readonly damping?: number;
  readonly brightness?: number;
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
  readonly modal?: ModalSourceSpec;
  readonly karplus?: KarplusSourceSpec;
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

export interface DuckSpec {
  readonly targets: ReadonlyArray<Exclude<SoundBusId, "master">>;
  readonly db: number;
  readonly riseSec?: number;
  readonly holdSec?: number;
  readonly releaseSec?: number;
}

export interface SoundCommonMeta {
  readonly bus?: Exclude<SoundBusId, "master">;
  readonly priority?: number;
  readonly minGapSec?: number;
  readonly reverbSend?: number;
  readonly duck?: DuckSpec;
  readonly gain?: number;
  readonly pitchJitter?: number;
  readonly gainJitter?: number;
}

export interface LayeredSoundDef extends SoundCommonMeta {
  readonly layers: ReadonlyArray<SoundLayer>;
  readonly reverb?: SoundReverbSpec;
}

export interface UrlSoundDef extends SoundCommonMeta {
  readonly url: string;
}

export interface RandomSoundDef extends SoundCommonMeta {
  readonly kind: "random";
  readonly variants: ReadonlyArray<SoundDef>;
}

export interface SwitchSoundDef extends SoundCommonMeta {
  readonly kind: "switch";
  readonly defaultVariant: string;
  readonly cases: Readonly<Record<string, SoundDef>>;
}

export interface LayerContainerDef extends SoundCommonMeta {
  readonly kind: "layer";
  readonly parts: ReadonlyArray<SoundDef>;
}

export type SoundDef = LayeredSoundDef | UrlSoundDef | RandomSoundDef | SwitchSoundDef | LayerContainerDef;

export interface StereoPcm {
  readonly left: Float32Array;
  readonly right: Float32Array;
}

export type AudioIssueCode = "clipping" | "crushed_dynamics" | "dc_offset" | "harsh_highs" | "non_finite" | "silent";

export interface AudioBandEnergy {
  /** 20–80 Hz spectral energy share (0..1). */
  readonly sub: number;
  /** 80–300 Hz spectral energy share (0..1). */
  readonly low: number;
  /** 300–2500 Hz spectral energy share (0..1). */
  readonly mid: number;
  /** 2500 Hz–Nyquist spectral energy share (0..1). */
  readonly high: number;
}

export interface AudioInspection {
  readonly sampleRate: number;
  readonly durationSec: number;
  readonly rmsDb: number;
  readonly peakDb: number;
  readonly crestDb: number;
  readonly dcOffset: number;
  readonly zcrHz: number;
  readonly bands: AudioBandEnergy;
  readonly issues: ReadonlyArray<AudioIssueCode>;
  readonly summary: string;
}

export interface BusConfig {
  readonly gain?: number;
  readonly hpfHz?: number;
}

export interface SoundSnapshotSpec {
  readonly buses?: Readonly<Partial<Record<SoundBusId, number>>>;
  readonly lpfHz?: number;
}

export interface SoundPlayOptions {
  readonly gain?: number;
  readonly rate?: number;
  readonly variant?: string;
  readonly bus?: Exclude<SoundBusId, "master">;
  readonly priority?: number;
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
}

export interface SoundLoopOptions {
  readonly gain?: number;
  readonly rate?: number;
  readonly variant?: string;
  readonly bus?: Exclude<SoundBusId, "master">;
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
}

export interface SoundLoopHandle {
  readonly active: boolean;
  set(opts: SoundLoopOptions): void;
  stop(fadeSec?: number): void;
}

export interface SoundTrackEvent {
  readonly id: string;
  readonly atSec: number;
  readonly gain?: number;
  readonly rate?: number;
  readonly variant?: string;
  readonly bus?: Exclude<SoundBusId, "master">;
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
}

export interface SoundTrackLoopSample {
  readonly atSec: number;
  readonly gain: number;
  readonly rate: number;
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
}

export interface SoundTrackLoop {
  readonly id: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly variant?: string;
  readonly bus?: Exclude<SoundBusId, "master">;
  readonly samples: ReadonlyArray<SoundTrackLoopSample>;
}

export interface SoundTrackListenerSample {
  readonly atSec: number;
  readonly pos: Vec3;
  readonly forward: Vec3;
}

export interface SoundTrackData {
  readonly defs: Readonly<Record<string, SoundDef>>;
  readonly events: ReadonlyArray<SoundTrackEvent>;
  readonly loops?: ReadonlyArray<SoundTrackLoop>;
  readonly listeners?: ReadonlyArray<SoundTrackListenerSample>;
  readonly durationSec?: number;
  readonly sampleRate?: number;
  readonly buses?: Readonly<Partial<Record<SoundBusId, BusConfig>>>;
  readonly masterGain?: number;
  readonly reverbTimeSec?: number;
  readonly seed?: number;
}

import type { CueContext } from "./cues.ts";

export interface SoundCueSpec {
  readonly id: string;
  readonly gain?: number;
  readonly rate?: number;
  readonly variant?: string;
  readonly positional?: boolean;
}

export interface SoundCues {
  readonly sound: (spec: SoundCueSpec, ctx: CueContext) => void;
}

export interface SoundSink {
  readonly cues: SoundCues;
  play(id: string, opts?: SoundPlayOptions): void;
  loop(id: string, opts?: SoundLoopOptions): SoundLoopHandle;
  setListener(pos: Vec3, forward: Vec3): void;
}

export interface SoundBankOptions {
  readonly maxVoices?: number;
  readonly masterGain?: number;
  readonly sampleRate?: number;
  readonly seed?: number;
  readonly muted?: boolean;
  readonly buses?: Readonly<Partial<Record<SoundBusId, BusConfig>>>;
  readonly reverbTimeSec?: number;
  readonly snapshots?: Readonly<Record<string, SoundSnapshotSpec>>;
  readonly context?: AudioContext;
  readonly nowSec?: () => number;
  readonly onPlay?: (ev: SoundTrackEvent) => void;
  readonly onLoadError?: (url: string, error: unknown) => void;
}

export interface SoundBank extends SoundSink {
  readonly output: GainNode | undefined;
  readonly activeVoices: number;
  readonly muted: boolean;
  setMuted(muted: boolean): void;
  setBusGain(bus: SoundBusId, gain: number, fadeSec?: number): void;
  setSnapshot(name: string | null, fadeSec?: number): void;
  /** Pre-synthesizes procedural PCM caches up front (prevents first-play mid-frame drops after lazy boot). */
  warm(ids?: ReadonlyArray<string>): void;
  dispose(): void;
}

export interface SoundLoopRule {
  readonly id: string;
  readonly soundId: string;
  readonly query?: EntityQuerySpec;
  readonly gain: (world: World, entity?: EntityId) => number;
  readonly rate?: (world: World, entity?: EntityId) => number;
  readonly nearest?: boolean;
  readonly bus?: Exclude<SoundBusId, "master">;
  readonly minGain?: number;
}

export interface SoundStageSpec {
  readonly loops: ReadonlyArray<SoundLoopRule>;
  readonly listener?: (world: World) => { readonly pos: Vec3; readonly forward: Vec3 };
}

export interface SoundStage {
  step(world: World): void;
  dispose(): void;
}
