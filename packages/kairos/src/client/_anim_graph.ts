// Pure backend-agnostic Animation State Graph (re-exported via kairos/client/anim):
// Typed params, crossfade transitions, phase-synced 1D/2D blend trees (weights sum to 1), and dominant-clip timestamped AnimEvents.

export type AnimParamValue = number | boolean;
export type AnimParams = Readonly<Record<string, AnimParamValue>>;

export interface Blend1dPoint {
  readonly at: number;
  readonly clip: string;
}

export interface Blend2dPoint {
  readonly x: number;
  readonly y: number;
  readonly clip: string;
}

export type AnimStateMotion =
  | { readonly clip: string; readonly loop?: boolean; readonly speed?: number }
  | { readonly blend1d: { readonly param: string; readonly points: ReadonlyArray<Blend1dPoint>; readonly loop?: boolean; readonly speed?: number } }
  | { readonly blend2d: { readonly x: string; readonly y: string; readonly points: ReadonlyArray<Blend2dPoint>; readonly loop?: boolean; readonly speed?: number } };

export interface AnimTransitionSpec {
  /** Source state name, or `"*"` for any state. */
  readonly from: string;
  readonly to: string;
  readonly when: (params: AnimParams) => boolean;
  readonly fade: number;
}

export interface AnimEventSpec {
  readonly clip: string;
  readonly atSec: number;
  readonly id: string;
}

export interface AnimGraphSpec {
  readonly params: AnimParams;
  readonly initial: string;
  readonly states: Readonly<Record<string, AnimStateMotion>>;
  readonly transitions: ReadonlyArray<AnimTransitionSpec>;
  readonly events?: ReadonlyArray<AnimEventSpec>;
}

export interface AnimGraphInstance {
  readonly state: string;
  readonly weights: ReadonlyMap<string, number>;
  readonly times: ReadonlyMap<string, number>;
  step(params: AnimParams, dtSec: number, onEvent?: (eventId: string) => void): void;
  reset(): void;
}

export interface AnimGraph {
  readonly initial: string;
  readonly stateNames: ReadonlyArray<string>;
  readonly clipNames: ReadonlyArray<string>;
  instantiate(durations: ReadonlyMap<string, number>): AnimGraphInstance;
}

const numParam = (params: AnimParams, defaults: AnimParams, key: string): number => {
  const v = params[key] ?? defaults[key];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
};

function evalBlend1d(val: number, points: ReadonlyArray<Blend1dPoint>): ReadonlyArray<readonly [clip: string, weight: number]> {
  const sorted = points.toSorted((a, b) => a.at - b.at);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (first === undefined || last === undefined) return [];
  if (sorted.length === 1 || val <= first.at) return [[first.clip, 1]];
  if (val >= last.at) return [[last.clip, 1]];
  for (let i = 1; i < sorted.length; i += 1) {
    const a = sorted[i - 1]; const b = sorted[i];
    if (a === undefined || b === undefined || val > b.at) continue;
    const span = b.at - a.at;
    const t = span > 1e-6 ? (val - a.at) / span : 0;
    return [[a.clip, 1 - t], [b.clip, t]];
  }
  return [[last.clip, 1]];
}

function evalBlend2d(px: number, py: number, points: ReadonlyArray<Blend2dPoint>): ReadonlyArray<readonly [clip: string, weight: number]> {
  if (points.length === 0) return [];
  if (points.length === 1 && points[0] !== undefined) return [[points[0].clip, 1]];
  const raw: Array<readonly [string, number]> = [];
  const acc = { sum: 0 };
  for (const pt of points) {
    const d2 = (px - pt.x) ** 2 + (py - pt.y) ** 2;
    if (d2 < 1e-8) return [[pt.clip, 1]];
    const w = 1 / d2;
    acc.sum += w;
    raw.push([pt.clip, w]);
  }
  return raw.map(([clip, w]) => [clip, w / acc.sum] as const);
}

function evalStateMotion(motion: AnimStateMotion, params: AnimParams, defaults: AnimParams): ReadonlyArray<readonly [clip: string, weight: number]> {
  if ("clip" in motion) return [[motion.clip, 1]];
  if ("blend1d" in motion) return evalBlend1d(numParam(params, defaults, motion.blend1d.param), motion.blend1d.points);
  return evalBlend2d(numParam(params, defaults, motion.blend2d.x), numParam(params, defaults, motion.blend2d.y), motion.blend2d.points);
}

function collectMotionClips(motion: AnimStateMotion, out: Set<string>): void {
  if ("clip" in motion) { out.add(motion.clip); return; }
  if ("blend1d" in motion) { for (const p of motion.blend1d.points) out.add(p.clip); return; }
  for (const p of motion.blend2d.points) out.add(p.clip);
}

function stateLoopAndSpeed(motion: AnimStateMotion): { readonly loop: boolean; readonly speed: number } {
  if ("clip" in motion) return { loop: motion.loop !== false, speed: motion.speed ?? 1 };
  if ("blend1d" in motion) return { loop: motion.blend1d.loop !== false, speed: motion.blend1d.speed ?? 1 };
  return { loop: motion.blend2d.loop !== false, speed: motion.blend2d.speed ?? 1 };
}

function fireCrossedEvents(
  events: ReadonlyArray<AnimEventSpec>,
  clip: string,
  span: { readonly prev: number; readonly next: number; readonly wrapped: boolean },
  onEvent: ((id: string) => void) | undefined,
): void {
  if (onEvent === undefined || events.length === 0) return;
  for (const ev of events) {
    if (ev.clip !== clip) continue;
    const crossed = span.wrapped ? (ev.atSec > span.prev || ev.atSec <= span.next) : (ev.atSec > span.prev && ev.atSec <= span.next);
    if (crossed) onEvent(ev.id);
  }
}

function normalizeAndPickDominant(weights: Map<string, number>): string | undefined {
  const best: { clip: string | undefined; weight: number; total: number } = { clip: undefined, weight: -1, total: 0 };
  for (const [c, w] of weights) {
    best.total += w;
    if (w > best.weight) { best.clip = c; best.weight = w; }
  }
  if (best.total > 1e-6 && Math.abs(best.total - 1) > 1e-5) {
    for (const [c, w] of weights) weights.set(c, w / best.total);
  }
  return best.clip;
}

function validateAnimEvents(events: ReadonlyArray<AnimEventSpec> | undefined, clipSet: ReadonlySet<string>): void {
  for (const ev of events ?? []) {
    if (!Number.isFinite(ev.atSec) || ev.atSec < 0) throw new RangeError(`Invalid AnimEvent atSec: ${String(ev.atSec)}`);
    if (!clipSet.has(ev.clip)) throw new RangeError(`AnimEvent "${ev.id}" references unknown clip "${ev.clip}". Available clips: [${Array.from(clipSet).join(", ")}]`);
  }
}

function validateAnimGraphSpec(spec: AnimGraphSpec): ReadonlyArray<string> {
  if (!Object.hasOwn(spec.states, spec.initial)) {
    throw new RangeError(`AnimGraph initial state "${spec.initial}" does not exist in states`);
  }
  for (const tr of spec.transitions) {
    if (tr.from !== "*" && !Object.hasOwn(spec.states, tr.from)) throw new RangeError(`AnimGraph transition unknown "from" state "${tr.from}"`);
    if (!Object.hasOwn(spec.states, tr.to)) throw new RangeError(`AnimGraph transition unknown "to" state "${tr.to}"`);
    if (!Number.isFinite(tr.fade) || tr.fade < 0) throw new RangeError(`Invalid AnimGraph transition fade: ${String(tr.fade)}`);
  }
  const clipSet = new Set<string>();
  for (const [stateName, m] of Object.entries(spec.states)) {
    const { speed } = stateLoopAndSpeed(m);
    if (!Number.isFinite(speed) || speed < 0) throw new RangeError(`AnimGraph state "${stateName}" speed must be finite >= 0, got ${String(speed)}`);
    collectMotionClips(m, clipSet);
  }
  validateAnimEvents(spec.events, clipSet);
  return Array.from(clipSet);
}

export function defineAnimGraph(spec: AnimGraphSpec): AnimGraph {
  const clipNames = validateAnimGraphSpec(spec);
  const events = spec.events ?? [];
  const stateNames = Object.keys(spec.states);

  return {
    initial: spec.initial,
    stateNames,
    clipNames,
    instantiate(durations): AnimGraphInstance {
      const weights = new Map<string, number>();
      const times = new Map<string, number>();
      const clipOwner = new Map<string, "cur" | "prev">();
      const st: {
        cur: string; prev: string | undefined;
        curPhase: number; prevPhase: number;
        curSeeded: boolean; prevSeeded: boolean;
        fadeElapsed: number; fadeDur: number;
      } = { cur: spec.initial, prev: undefined, curPhase: 0, prevPhase: 0, curSeeded: false, prevSeeded: false, fadeElapsed: 0, fadeDur: 0 };

      const durationOf = (clip: string): number => Math.max(1e-4, durations.get(clip) ?? 1);

      function advancePhase(motion: AnimStateMotion, curPhase: number, contribs: ReadonlyArray<readonly [string, number]>, dt: number): { readonly phase: number; readonly wrapped: boolean } {
        const { loop, speed } = stateLoopAndSpeed(motion);
        const avgDur = Math.max(1e-4, contribs.reduce((s, [c, w]) => s + durationOf(c) * w, 0));
        const raw = curPhase + (dt * speed) / avgDur;
        if (loop) return { phase: ((raw % 1) + 1) % 1, wrapped: raw >= 1 };
        return { phase: Math.max(0, Math.min(1, raw)), wrapped: false };
      }

      function addContribs(contribs: ReadonlyArray<readonly [string, number]>, scale: number, phase: number, owner: "cur" | "prev"): void {
        for (const [clip, w] of contribs) {
          const scaled = w * scale;
          if (scaled <= 1e-6) continue;
          const prevW = weights.get(clip) ?? 0;
          weights.set(clip, prevW + scaled);
          if (scaled >= prevW) {
            times.set(clip, phase * durationOf(clip));
            clipOwner.set(clip, owner);
          }
        }
      }

      function tryTransition(merged: AnimParams): void {
        for (const tr of spec.transitions) {
          if ((tr.from === "*" || tr.from === st.cur) && tr.to !== st.cur && tr.when(merged)) {
            const reversing = st.prev === tr.to && st.fadeDur > 0 && st.fadeElapsed < st.fadeDur;
            const prevCurW = reversing ? st.fadeElapsed / st.fadeDur : 0;
            const nextCurPhase = reversing ? st.prevPhase : 0;
            const nextCurSeeded = reversing ? st.prevSeeded : false;
            st.prev = st.cur;
            st.prevPhase = st.curPhase;
            st.prevSeeded = st.curSeeded;
            st.cur = tr.to;
            st.curPhase = nextCurPhase;
            st.curSeeded = nextCurSeeded;
            st.fadeDur = tr.fade;
            st.fadeElapsed = reversing ? (1 - prevCurW) * tr.fade : 0;
            return;
          }
        }
      }

      function blendOutgoing(merged: AnimParams, dt: number, curContribs: ReadonlyArray<readonly [string, number]>): { readonly start: number; readonly wrapped: boolean } {
        const fading = st.prev !== undefined && st.fadeDur > 0 && st.fadeElapsed < st.fadeDur;
        if (!fading || st.prev === undefined) {
          st.prev = undefined;
          addContribs(curContribs, 1, st.curPhase, "cur");
          return { start: -1e-6, wrapped: false };
        }
        st.fadeElapsed = Math.min(st.fadeDur, st.fadeElapsed + dt);
        const curW = st.fadeElapsed / st.fadeDur;
        const prevMotion = spec.states[st.prev];
        const prevSpan = { start: -1e-6, wrapped: false };
        if (prevMotion !== undefined && 1 - curW > 1e-5) {
          const prevContribs = evalStateMotion(prevMotion, merged, spec.params);
          prevSpan.start = st.prevSeeded ? st.prevPhase : -1e-6;
          const prevAdv = advancePhase(prevMotion, st.prevPhase, prevContribs, dt);
          st.prevPhase = prevAdv.phase;
          st.prevSeeded = true;
          prevSpan.wrapped = prevAdv.wrapped;
          addContribs(prevContribs, 1 - curW, st.prevPhase, "prev");
        }
        addContribs(curContribs, curW, st.curPhase, "cur");
        if (st.fadeElapsed >= st.fadeDur) st.prev = undefined;
        return prevSpan;
      }

      function evaluate(params: AnimParams, dtSec: number, onEvent?: (id: string) => void): void {
        const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.25, dtSec)) : 0;
        const merged: Record<string, AnimParamValue> = { ...spec.params, ...params };
        tryTransition(merged);
        const curMotion = spec.states[st.cur];
        if (curMotion === undefined) return;
        const curContribs = evalStateMotion(curMotion, merged, spec.params);
        const curStartPhase = st.curSeeded ? st.curPhase : -1e-6;
        const curAdv = advancePhase(curMotion, st.curPhase, curContribs, dt);
        st.curPhase = curAdv.phase;
        st.curSeeded = true;

        weights.clear();
        times.clear();
        clipOwner.clear();
        const prevSpan = blendOutgoing(merged, dt, curContribs);

        const dom = normalizeAndPickDominant(weights);
        if (dom !== undefined) {
          const dur = durationOf(dom);
          const next = times.get(dom) ?? 0;
          const fromPrev = clipOwner.get(dom) === "prev";
          const startPhase = fromPrev ? prevSpan.start : curStartPhase;
          const wrapped = fromPrev ? prevSpan.wrapped : curAdv.wrapped;
          fireCrossedEvents(events, dom, { prev: startPhase < 0 ? -1e-6 : startPhase * dur, next, wrapped }, onEvent);
        }
      }

      return {
        get state(): string { return st.cur; },
        weights,
        times,
        step: evaluate,
        reset(): void {
          st.cur = spec.initial;
          st.prev = undefined;
          st.curPhase = 0;
          st.prevPhase = 0;
          st.curSeeded = false;
          st.prevSeeded = false;
          st.fadeElapsed = 0;
          st.fadeDur = 0;
          weights.clear();
          times.clear();
          clipOwner.clear();
        },
      };
    },
  };
}
