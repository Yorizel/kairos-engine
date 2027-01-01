// Internal mocap clip retargeting & root-motion path sampler re-exported by `kairos/client/anim` (supports CC0 GLB libraries like UAL1_Standard.glb + extras.path!).

import { Predicate } from "effect";
import { AnimationClip, VectorKeyframeTrack, type KeyframeTrack } from "three/webgpu";

export interface RetargetClipOptions {
  /** Optional explicit source-bone -> target-bone map (checked first; throws if two source bones map to the same target!). */
  readonly boneMap?: Readonly<Record<string, string>>;
  /** Target skeleton bone names; enables automatic normalization (`mixamorig1:Hips` / `DEF-pelvis` / `Armature/Hips` -> `pelvis`) & orphan track pruning. */
  readonly targetBones?: ReadonlyArray<string>;
  /** Target root/pelvis bone name whose XZ translation should be stripped when `stripRootXZ` is true. */
  readonly rootBone?: string;
  /** Strip horizontal XZ translation from `rootBone.position` (keeping vertical Y bounce!) so ECS Transform drives locomotion without foot skating. */
  readonly stripRootXZ?: boolean;
  /** Optional uniform scale multiplier applied to position tracks AND `userData.path` (e.g. `targetHipHeight / sourceHipHeight`). */
  readonly hipScale?: number;
  /** Drop tracks targeting bones absent from `targetBones` (default `true` when `targetBones` is provided). */
  readonly dropUnmatched?: boolean;
  readonly name?: string;
}

const sanitizeGltfName = (name: string): string => name.replaceAll(/\s/gu, "_").replaceAll(/[[\].:/]/gu, "");

const extractLeafBoneName = (raw: string): string => {
  const bracket = /\.bones\[([^\]]+)\]/u.exec(raw);
  const base = bracket?.[1] ?? raw;
  const slashIdx = Math.max(base.lastIndexOf("/"), base.lastIndexOf("|"));
  return slashIdx >= 0 ? base.slice(slashIdx + 1) : base;
};

const normalizeBoneKey = (name: string): string =>
  extractLeafBoneName(name)
    .replace(/^(?:mixamorig\d*[:_]?|def[-_.]|org[-_.]|mch[-_.]|rig[-_.]|armature[:_.])/iu, "")
    .replaceAll(/[^a-z0-9]/giu, "")
    .toLowerCase();

interface TargetLookup {
  readonly exact: ReadonlySet<string>;
  readonly normalized: ReadonlyMap<string, string>;
  readonly mapByExact: ReadonlyMap<string, string>;
  readonly mapBySanitized: ReadonlyMap<string, string>;
}

function buildTargetLookup(targetBones: ReadonlyArray<string> | undefined, boneMap: Readonly<Record<string, string>> | undefined): TargetLookup {
  const exact = new Set<string>(targetBones ?? []);
  const normalized = new Map<string, string>();
  for (const bone of targetBones ?? []) {
    const key = normalizeBoneKey(bone);
    if (!normalized.has(key)) normalized.set(key, bone);
  }
  const mapByExact = new Map<string, string>();
  const mapBySanitized = new Map<string, string>();
  const seenTargets = new Set<string>();
  for (const [src, dst] of Object.entries(boneMap ?? {})) {
    if (seenTargets.has(dst)) throw new RangeError(`Duplicate boneMap target "${dst}" (two source bones cannot target one bone)`);
    seenTargets.add(dst);
    mapByExact.set(src, dst);
    mapBySanitized.set(sanitizeGltfName(src), dst);
  }
  return { exact, normalized, mapByExact, mapBySanitized };
}

function resolveTargetBone(srcBone: string, lookup: TargetLookup, dropUnmatched: boolean): { readonly bone: string; readonly prio: number } | undefined {
  const leaf = extractLeafBoneName(srcBone);
  const explicit =
    lookup.mapByExact.get(srcBone) ??
    lookup.mapByExact.get(leaf) ??
    lookup.mapBySanitized.get(sanitizeGltfName(srcBone)) ??
    lookup.mapBySanitized.get(sanitizeGltfName(leaf));
  if (explicit !== undefined) {
    if (lookup.exact.size > 0 && dropUnmatched && !lookup.exact.has(explicit)) return undefined;
    return { bone: explicit, prio: 3 };
  }
  if (lookup.exact.size === 0) return { bone: srcBone, prio: 2 };
  if (lookup.exact.has(srcBone)) return { bone: srcBone, prio: 2 };
  const norm = lookup.normalized.get(normalizeBoneKey(srcBone));
  return norm === undefined ? undefined : { bone: norm, prio: 1 };
}

function cloneTrackWithName(track: KeyframeTrack, newName: string, stripXZ: boolean, hipScale: number): KeyframeTrack {
  const cloned = track.clone();
  cloned.name = newName;
  if (cloned instanceof VectorKeyframeTrack && newName.endsWith(".position")) {
    const vals = cloned.values;
    const baseX = stripXZ ? (vals[0] ?? 0) : 0;
    const baseZ = stripXZ ? (vals[2] ?? 0) : 0;
    for (let i = 0; i < vals.length; i += 3) {
      vals[i] = stripXZ ? baseX * hipScale : (vals[i] ?? 0) * hipScale;
      vals[i + 1] = (vals[i + 1] ?? 0) * hipScale;
      vals[i + 2] = stripXZ ? baseZ * hipScale : (vals[i + 2] ?? 0) * hipScale;
    }
  }
  return cloned;
}

function scaleUserDataPath(raw: unknown, hipScale: number): unknown {
  if (hipScale === 1 || !Array.isArray(raw)) return raw;
  return raw.map((item: unknown) => {
    if (Array.isArray(item) && typeof item[0] === "number" && typeof item[1] === "number" && typeof item[2] === "number") {
      return typeof item[3] === "number"
        ? [item[0] * hipScale, item[1] * hipScale, item[2] * hipScale, item[3]]
        : [item[0] * hipScale, item[1] * hipScale, item[2] * hipScale];
    }
    if (Predicate.isObject(item) && typeof item.x === "number" && typeof item.z === "number") {
      return { ...item, x: item.x * hipScale, ...(typeof item.y === "number" ? { y: item.y * hipScale } : {}), z: item.z * hipScale };
    }
    return item;
  });
}

function insertRetargetTrack(
  track: KeyframeTrack,
  lookup: TargetLookup,
  cfg: { readonly dropUnmatched: boolean; readonly stripRootXZ: boolean; readonly rootBone?: string; readonly hipScale: number },
  chosen: Map<string, { readonly prio: number; readonly track: KeyframeTrack }>,
): void {
  const dot = track.name.lastIndexOf(".");
  if (dot <= 0) return;
  const srcBone = track.name.slice(0, dot);
  const prop = track.name.slice(dot + 1);
  const resolved = resolveTargetBone(srcBone, lookup, cfg.dropUnmatched);
  if (resolved === undefined) {
    if (!cfg.dropUnmatched && !chosen.has(track.name)) {
      chosen.set(track.name, { prio: 0, track: cloneTrackWithName(track, track.name, false, cfg.hipScale) });
    }
    return;
  }
  const targetName = `${resolved.bone}.${prop}`;
  const prev = chosen.get(targetName);
  if (prev !== undefined && prev.prio >= resolved.prio) return;
  const stripXZ = cfg.stripRootXZ && prop === "position" && resolved.bone === cfg.rootBone;
  chosen.set(targetName, { prio: resolved.prio, track: cloneTrackWithName(track, targetName, stripXZ, cfg.hipScale) });
}

/** Retargets a Three.js/GLB `AnimationClip` onto another skeleton without mutating the source clip (deduplicates tracks by priority `boneMap > exact > normalized`). */
export function retargetClip(clip: AnimationClip, options: RetargetClipOptions = {}): AnimationClip {
  const hipScale = options.hipScale ?? 1;
  if (!Number.isFinite(hipScale) || hipScale <= 0) throw new RangeError(`Invalid retargetClip hipScale: ${String(hipScale)}`);
  if (options.stripRootXZ === true && options.rootBone === undefined) {
    throw new RangeError("retargetClip requires `rootBone` when `stripRootXZ` is true");
  }
  const cfg = {
    dropUnmatched: options.dropUnmatched ?? (options.targetBones !== undefined),
    stripRootXZ: options.stripRootXZ === true,
    hipScale,
    ...(options.rootBone === undefined ? {} : { rootBone: options.rootBone }),
  };
  const lookup = buildTargetLookup(options.targetBones, options.boneMap);
  const chosen = new Map<string, { readonly prio: number; readonly track: KeyframeTrack }>();
  for (const track of clip.tracks) insertRetargetTrack(track, lookup, cfg, chosen);

  const outTracks = Array.from(chosen.values()).map((e) => e.track);
  const result = new AnimationClip(options.name ?? clip.name, clip.duration, outTracks, clip.blendMode);
  if (Predicate.isObject(clip.userData)) {
    const nextUd: Record<string, unknown> = { ...clip.userData };
    if ("path" in nextUd) nextUd.path = scaleUserDataPath(nextUd.path, hipScale);
    result.userData = nextUd;
  }
  return result;
}

export interface RootPathPoint {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

export interface RootMotionPath {
  readonly duration: number;
  readonly sampleCount: number;
  readonly totalDx: number;
  readonly totalDz: number;
  sample(tSec: number, out?: RootPathPoint): RootPathPoint;
  delta(fromSec: number, toSec: number, out?: RootPathPoint, loop?: boolean): RootPathPoint;
}

interface InternalPathSample {
  readonly t: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
}

function parseOnePathItem(item: unknown, fallbackT: number): InternalPathSample | undefined {
  if (Array.isArray(item) && typeof item[0] === "number" && typeof item[1] === "number" && typeof item[2] === "number") {
    return { t: fallbackT, x: item[0], y: item[1], z: item[2], yaw: typeof item[3] === "number" ? item[3] : 0 };
  }
  if (Predicate.isObject(item) && typeof item.x === "number" && typeof item.z === "number") {
    return {
      t: typeof item.t === "number" ? item.t : fallbackT,
      x: item.x,
      y: typeof item.y === "number" ? item.y : 0,
      z: item.z,
      yaw: typeof item.yaw === "number" ? item.yaw : 0,
    };
  }
  return undefined;
}

function parseUserDataPath(raw: unknown, duration: number): ReadonlyArray<InternalPathSample> | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: InternalPathSample[] = [];
  const denom = Math.max(1, raw.length - 1);
  for (let i = 0; i < raw.length; i += 1) {
    const parsed = parseOnePathItem(raw[i], (i / denom) * duration);
    if (parsed !== undefined) out.push(parsed);
  }
  return out.length > 0 ? out : undefined;
}

function parsePositionTrackPath(clip: AnimationClip, rootBone: string | undefined): ReadonlyArray<InternalPathSample> {
  const track = clip.tracks.find((tr) =>
    tr instanceof VectorKeyframeTrack &&
    tr.name.endsWith(".position") &&
    (rootBone === undefined || tr.name === `${rootBone}.position`),
  );
  if (!(track instanceof VectorKeyframeTrack) || track.times.length === 0) {
    return [{ t: 0, x: 0, y: 0, z: 0, yaw: 0 }];
  }
  const x0 = track.values[0] ?? 0;
  const y0 = track.values[1] ?? 0;
  const z0 = track.values[2] ?? 0;
  const out: InternalPathSample[] = [];
  for (let i = 0; i < track.times.length; i += 1) {
    out.push({
      t: track.times[i] ?? 0,
      x: (track.values[i * 3] ?? x0) - x0,
      y: (track.values[i * 3 + 1] ?? y0) - y0,
      z: (track.values[i * 3 + 2] ?? z0) - z0,
      yaw: 0,
    });
  }
  return out;
}

const shortestAngleDiff = (from: number, to: number): number => Math.atan2(Math.sin(to - from), Math.cos(to - from));

function evalSamples(samples: ReadonlyArray<InternalPathSample>, tSec: number, out: RootPathPoint): RootPathPoint {
  const first = samples[0] ?? { t: 0, x: 0, y: 0, z: 0, yaw: 0 };
  const last = samples[samples.length - 1] ?? first;
  if (samples.length === 1 || tSec <= first.t) {
    out.x = first.x; out.y = first.y; out.z = first.z; out.yaw = first.yaw;
    return out;
  }
  if (tSec >= last.t) {
    out.x = last.x; out.y = last.y; out.z = last.z; out.yaw = last.yaw;
    return out;
  }
  for (let i = 0; i < samples.length - 1; i += 1) {
    const a = samples[i];
    const b = samples[i + 1];
    if (a === undefined || b === undefined || tSec > b.t) continue;
    const u = (tSec - a.t) / Math.max(1e-9, b.t - a.t);
    out.x = a.x + (b.x - a.x) * u;
    out.y = a.y + (b.y - a.y) * u;
    out.z = a.z + (b.z - a.z) * u;
    out.yaw = a.yaw + shortestAngleDiff(a.yaw, b.yaw) * u;
    return out;
  }
  out.x = last.x; out.y = last.y; out.z = last.z; out.yaw = last.yaw;
  return out;
}

/** Extracts a deterministic root-motion path from `clip.userData.path` (`extras.path`) or `rootBone.position` (shortest-arc yaw + loop wraparound!). */
export function sampleClipRootPath(clip: AnimationClip, opts?: { readonly rootBone?: string; readonly scale?: number }): RootMotionPath {
  const scale = opts?.scale ?? 1;
  if (!Number.isFinite(scale) || scale <= 0) throw new RangeError(`Invalid root path scale: ${String(scale)}`);
  const udPath = Predicate.isObject(clip.userData) ? parseUserDataPath(clip.userData.path, clip.duration) : undefined;
  const rawSamples = udPath ?? parsePositionTrackPath(clip, opts?.rootBone);
  const samples: ReadonlyArray<InternalPathSample> = scale === 1
    ? rawSamples
    : rawSamples.map((s) => ({ t: s.t, x: s.x * scale, y: s.y * scale, z: s.z * scale, yaw: s.yaw }));
  const first = samples[0] ?? { t: 0, x: 0, y: 0, z: 0, yaw: 0 };
  const last = samples[samples.length - 1] ?? first;
  const totalDx = last.x - first.x;
  const totalDy = last.y - first.y;
  const totalDz = last.z - first.z;
  const totalYaw = shortestAngleDiff(first.yaw, last.yaw);
  const scratchA: RootPathPoint = { x: 0, y: 0, z: 0, yaw: 0 };
  const scratchB: RootPathPoint = { x: 0, y: 0, z: 0, yaw: 0 };

  return {
    duration: clip.duration,
    sampleCount: samples.length,
    totalDx,
    totalDz,
    sample(tSec, out = { x: 0, y: 0, z: 0, yaw: 0 }): RootPathPoint {
      return evalSamples(samples, tSec, out);
    },
    delta(fromSec, toSec, out = { x: 0, y: 0, z: 0, yaw: 0 }, loop = false): RootPathPoint {
      evalSamples(samples, fromSec, scratchA);
      evalSamples(samples, toSec, scratchB);
      if (loop && toSec < fromSec) {
        out.x = totalDx - scratchA.x + scratchB.x;
        out.y = totalDy - scratchA.y + scratchB.y;
        out.z = totalDz - scratchA.z + scratchB.z;
        out.yaw = shortestAngleDiff(scratchA.yaw, last.yaw) + shortestAngleDiff(first.yaw, scratchB.yaw);
        return out;
      }
      out.x = scratchB.x - scratchA.x;
      out.y = scratchB.y - scratchA.y;
      out.z = scratchB.z - scratchA.z;
      out.yaw = toSec === clip.duration && fromSec === 0 ? totalYaw : shortestAngleDiff(scratchA.yaw, scratchB.yaw);
      return out;
    },
  };
}
