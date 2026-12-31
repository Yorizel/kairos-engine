// kairos/client/input — Genre-agnostic InputRouter: PhysicalCode, pointer bitmask, 1D/2D AxisBinding (space: "basis"|"raw", normalize),
// pointerLock + relative lookX/lookY + wheel, canvas-scoped pointerdown/wheel isolation, IME/editable guard.

import { Predicate } from "effect";
import { seqNo, type ControllerId, type SeqNo, type SimTick } from "../protocol/ids.ts";
import type { Intent, IntentEnvelope } from "../protocol/intent.ts";
import type { Vec3 } from "../protocol/volume.ts";

export interface InputBasis {
  readonly forwardX: number;
  readonly forwardZ: number;
  readonly rightX: number;
  readonly rightZ: number;
}

export type KeyCodeList = string | ReadonlyArray<string>;
export type AxisSpace = "basis" | "raw";

export interface DiscreteBinding {
  readonly code: string;
  readonly actions: ReadonlyArray<string>;
  readonly bufferTicks?: number;
}

export interface Axis1DBinding {
  readonly axisId: string;
  readonly negative: KeyCodeList;
  readonly positive: KeyCodeList;
  readonly space?: AxisSpace;
}

export interface Axis2DBinding {
  readonly axisId: string;
  readonly posX: KeyCodeList;
  readonly negX: KeyCodeList;
  readonly posY: KeyCodeList;
  readonly negY: KeyCodeList;
  readonly normalize?: boolean;
  readonly space?: AxisSpace;
}

export type AxisBinding = Axis1DBinding | Axis2DBinding;

export interface InputBindings {
  readonly discrete?: ReadonlyArray<DiscreteBinding>;
  readonly axes?: ReadonlyArray<AxisBinding>;
}

export interface InputRouterOptions extends InputBindings {
  readonly controller: ControllerId;
  readonly pointerLock?: boolean;
}

export interface InputWindowTarget {
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly document?: {
    readonly pointerLockElement?: unknown;
    addEventListener(type: string, listener: (ev: Event) => void): void;
    removeEventListener(type: string, listener: (ev: Event) => void): void;
  };
  addEventListener(type: string, listener: (ev: Event) => void): void;
  removeEventListener(type: string, listener: (ev: Event) => void): void;
}

export interface InputSurfaceTarget {
  getBoundingClientRect(): {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
  addEventListener?(type: string, listener: (ev: Event) => void): void;
  removeEventListener?(type: string, listener: (ev: Event) => void): void;
  requestPointerLock?(): unknown;
}

export interface InputRouter {
  setKey(code: string, pressed: boolean, tick: SimTick): void;
  isHeld(code: string): boolean;
  push(intent: Intent, tick: SimTick, bufferTicks?: number): void;
  trigger(actions: string | ReadonlyArray<string>, tick: SimTick, bufferTicks?: number): void;
  setBindings(bindings: InputBindings): void;
  setPointerNdc(ndcX: number, ndcY: number): void;
  setWorldPoint(point: Vec3 | undefined): void;
  addLookDelta(dx: number, dy: number): void;
  addWheel(delta: number): void;
  setPointerLocked(locked: boolean, tick?: SimTick): void;
  consumeLook(): { readonly dx: number; readonly dy: number };
  consumeWheel(): number;
  readonly pointerNdcX: number;
  readonly pointerNdcY: number;
  readonly worldPoint: Vec3 | undefined;
  readonly lookX: number;
  readonly lookY: number;
  readonly wheel: number;
  readonly pointerLocked: boolean;
  sampleAxes(tick: SimTick, basis?: InputBasis): void;
  drain(visit: (envelope: IntentEnvelope) => void): number;
  clearKeys(tick?: SimTick): void;
  attachWindow(target: InputWindowTarget, getTick: () => SimTick, surface?: InputSurfaceTarget): () => void;
}

const POINTER_BUTTON_BITS: ReadonlyArray<readonly [bit: number, code: string]> = [
  [1, "Mouse0"],
  [2, "Mouse2"],
  [4, "Mouse1"],
  [8, "Mouse3"],
  [16, "Mouse4"],
];

export function intersectHorizontalPlane(rayOrigin: Vec3, rayDir: Vec3, planeY = 0): Vec3 | undefined {
  if (Math.abs(rayDir.y) <= 1e-6) return undefined;
  const t = (planeY - rayOrigin.y) / rayDir.y;
  if (t < 0 || !Number.isFinite(t)) return undefined;
  return { x: rayOrigin.x + rayDir.x * t, y: planeY, z: rayOrigin.z + rayDir.z * t };
}

function anyHeld(held: ReadonlySet<string>, codes: KeyCodeList): boolean {
  if (typeof codes === "string") return held.has(codes);
  for (const code of codes) {
    if (held.has(code)) return true;
  }
  return false;
}

function projectAxisToBasis(
  rawX: number,
  rawY: number,
  basis: InputBasis | undefined,
  normalize: boolean,
): { readonly x: number; readonly y: number; readonly mag: number } {
  const len = Math.hypot(rawX, rawY);
  if (len <= 1e-6) return { x: 0, y: 0, mag: 0 };
  const scale = normalize ? 1 / len : 1;
  const nx = rawX * scale;
  const ny = rawY * scale;
  if (basis === undefined) return { x: nx, y: ny, mag: normalize ? 1 : Math.min(1, len) };
  const wx = basis.rightX * nx + basis.forwardX * ny;
  const wz = basis.rightZ * nx + basis.forwardZ * ny;
  const wLen = Math.hypot(wx, wz);
  if (wLen <= 1e-6) return { x: 0, y: 0, mag: 0 };
  return normalize ? { x: wx / wLen, y: wz / wLen, mag: 1 } : { x: wx, y: wz, mag: Math.min(1, wLen) };
}

function isEditableTarget(target: unknown): boolean {
  if (!Predicate.isObject(target)) return false;
  if (target.isContentEditable === true) return true;
  if (typeof target.tagName !== "string") return false;
  const tag = target.tagName.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

const isTyping = (ev: Event): boolean => isEditableTarget(ev.target) || isEditableTarget(ev.composedPath()[0]);

function updatePointerFromEvent(
  router: InputRouter,
  target: InputWindowTarget,
  surface: InputSurfaceTarget | undefined,
  ev: Event,
): void {
  if (!Predicate.isObject(ev) || typeof ev.clientX !== "number" || typeof ev.clientY !== "number") return;
  if (surface !== undefined) {
    const rect = surface.getBoundingClientRect();
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    router.setPointerNdc(((ev.clientX - rect.left) / w) * 2 - 1, -((ev.clientY - rect.top) / h) * 2 + 1);
    return;
  }
  const w = Math.max(1, target.innerWidth);
  const h = Math.max(1, target.innerHeight);
  router.setPointerNdc((ev.clientX / w) * 2 - 1, -(ev.clientY / h) * 2 + 1);
}

function readPointerButtons(ev: Event): number | undefined {
  if (!Predicate.isObject(ev) || typeof ev.buttons !== "number") return undefined;
  return ev.buttons & 0x1f;
}

function resolveDocTarget(target: InputWindowTarget): InputWindowTarget["document"] {
  if (target.document !== undefined) return target.document;
  if (typeof document !== "undefined") return document;
  return undefined;
}

interface AttachContext {
  readonly router: InputRouter;
  readonly windowKeys: Set<string>;
  readonly pointerLock: boolean;
  readonly target: InputWindowTarget;
  readonly getTick: () => SimTick;
  readonly surface: InputSurfaceTarget | undefined;
}

function attachInputListeners(ctx: AttachContext): () => void {
  const { router, windowKeys, pointerLock, target, getTick, surface } = ctx;
  if (pointerLock && surface === undefined) {
    throw new RangeError("InputRouter with pointerLock: true requires a surface element in attachWindow()");
  }
  const pointer = { buttons: 0 };
  const downHost = surface !== undefined && surface.addEventListener !== undefined && surface.removeEventListener !== undefined ? surface : target;
  const doc = resolveDocTarget(target);
  const isDocLocked = (): boolean =>
    doc !== undefined && (surface !== undefined ? doc.pointerLockElement === surface : doc.pointerLockElement !== null && doc.pointerLockElement !== undefined);
  router.setPointerLocked(isDocLocked());

  const syncPointerButtons = (nextMask: number, tick: SimTick, changed = pointer.buttons ^ nextMask): void => {
    if (changed === 0) return;
    pointer.buttons = nextMask;
    for (const [bit, code] of POINTER_BUTTON_BITS) {
      if ((changed & bit) !== 0) router.setKey(code, (nextMask & bit) !== 0, tick);
    }
  };

  const releaseAll = (tick: SimTick): void => {
    syncPointerButtons(0, tick);
    for (const code of windowKeys) router.setKey(code, false, tick);
    windowKeys.clear();
  };

  const onKeyDown = (ev: Event): void => {
    if (!Predicate.isObject(ev) || typeof ev.code !== "string") return;
    if (ev.repeat === true || ev.isComposing === true || isTyping(ev)) return;
    windowKeys.add(ev.code);
    router.setKey(ev.code, true, getTick());
  };

  const onKeyUp = (ev: Event): void => {
    if (!Predicate.isObject(ev) || typeof ev.code !== "string") return;
    if (windowKeys.delete(ev.code)) router.setKey(ev.code, false, getTick());
  };

  const onPointerMove = (ev: Event): void => {
    updatePointerFromEvent(router, target, surface, ev);
    if (Predicate.isObject(ev) && typeof ev.movementX === "number" && typeof ev.movementY === "number") {
      if (!pointerLock || router.pointerLocked) router.addLookDelta(ev.movementX, ev.movementY);
    }
    const mask = readPointerButtons(ev);
    // Only sync button chords when an accepted pointerdown started the gesture (prevents HUD & lock-click leaks!).
    if (mask !== undefined && pointer.buttons !== 0 && (!pointerLock || router.pointerLocked)) syncPointerButtons(mask, getTick());
  };

  const onPointerUpOrLost = (ev: Event): void => {
    updatePointerFromEvent(router, target, surface, ev);
    const mask = readPointerButtons(ev);
    if (mask !== undefined && pointer.buttons !== 0) syncPointerButtons(mask, getTick());
  };

  const onPointerDown = (ev: Event): void => {
    updatePointerFromEvent(router, target, surface, ev);
    if (pointerLock && !router.pointerLocked) {
      void Promise.resolve(surface?.requestPointerLock?.()).then(undefined, () => undefined);
      return;
    }
    const mask = readPointerButtons(ev);
    if (mask !== undefined) syncPointerButtons(mask, getTick(), pointer.buttons | mask);
  };

  const onWheel = (ev: Event): void => {
    if (Predicate.isObject(ev) && typeof ev.deltaY === "number") router.addWheel(ev.deltaY);
  };

  const onPointerLockChange = (): void => {
    const locked = isDocLocked();
    const wasLocked = router.pointerLocked;
    router.setPointerLocked(locked, getTick());
    if (wasLocked && !locked) releaseAll(getTick());
  };

  const onPointerCancel = (): void => { syncPointerButtons(0, getTick()); };
  const onBlur = (): void => { releaseAll(getTick()); };

  target.addEventListener("keydown", onKeyDown);
  target.addEventListener("keyup", onKeyUp);
  downHost.addEventListener?.("pointerdown", onPointerDown);
  downHost.addEventListener?.("wheel", onWheel);
  target.addEventListener("pointerup", onPointerUpOrLost);
  target.addEventListener("pointermove", onPointerMove);
  target.addEventListener("lostpointercapture", onPointerUpOrLost);
  target.addEventListener("pointercancel", onPointerCancel);
  target.addEventListener("blur", onBlur);
  doc?.addEventListener("pointerlockchange", onPointerLockChange);

  return () => {
    const tick = getTick();
    releaseAll(tick);
    router.setPointerLocked(false, tick);
    target.removeEventListener("keydown", onKeyDown);
    target.removeEventListener("keyup", onKeyUp);
    downHost.removeEventListener?.("pointerdown", onPointerDown);
    downHost.removeEventListener?.("wheel", onWheel);
    target.removeEventListener("pointerup", onPointerUpOrLost);
    target.removeEventListener("pointermove", onPointerMove);
    target.removeEventListener("lostpointercapture", onPointerUpOrLost);
    target.removeEventListener("pointercancel", onPointerCancel);
    target.removeEventListener("blur", onBlur);
    doc?.removeEventListener("pointerlockchange", onPointerLockChange);
  };
}

function buildDiscreteMap(bindings: ReadonlyArray<DiscreteBinding> | undefined): Map<string, DiscreteBinding> {
  const next = new Map<string, DiscreteBinding>();
  for (const b of bindings ?? []) {
    if (next.has(b.code)) throw new RangeError(`Duplicate discrete binding for key code "${b.code}"`);
    next.set(b.code, b);
  }
  return next;
}

export function makeInputRouter(options: InputRouterOptions): InputRouter {
  const discreteByCode = buildDiscreteMap(options.discrete);
  const axesList: AxisBinding[] = [...(options.axes ?? [])];
  const pointerLock = options.pointerLock === true;

  const held = new Set<string>();
  const windowKeys = new Set<string>();
  const state: {
    queue: IntentEnvelope[];
    nextSeq: number;
    pointerNdcX: number;
    pointerNdcY: number;
    worldPoint: Vec3 | undefined;
    lookX: number;
    lookY: number;
    wheel: number;
    pointerLocked: boolean;
  } = {
    queue: [],
    nextSeq: 0,
    pointerNdcX: 0,
    pointerNdcY: 0,
    worldPoint: undefined,
    lookX: 0,
    lookY: 0,
    wheel: 0,
    pointerLocked: false,
  };

  function nextSeqNo(): SeqNo {
    const s = seqNo(state.nextSeq);
    state.nextSeq = state.nextSeq === 0xffff_ffff ? 0 : state.nextSeq + 1;
    return s;
  }

  function copyPoint(): Vec3 | undefined {
    const wp = state.worldPoint;
    return wp === undefined ? undefined : { x: wp.x, y: wp.y, z: wp.z };
  }

  function enqueue(intent: Intent, tick: SimTick, bufferTicks?: number): void {
    state.queue.push({
      tick,
      controller: options.controller,
      seq: nextSeqNo(),
      intent,
      ...(bufferTicks === undefined ? {} : { bufferTicks }),
    });
  }

  function enqueueDiscrete(binding: DiscreteBinding, pressed: boolean, tick: SimTick): void {
    const pt = copyPoint();
    enqueue(
      {
        kind: "discrete",
        actions: binding.actions,
        pressed,
        ...(pt === undefined ? {} : { point: pt }),
      },
      tick,
      pressed ? binding.bufferTicks : undefined,
    );
  }

  return {
    setKey(code: string, pressed: boolean, tick: SimTick): void {
      const wasHeld = held.has(code);
      if (pressed) held.add(code);
      else held.delete(code);
      if (wasHeld === pressed) return;
      const binding = discreteByCode.get(code);
      if (binding !== undefined) enqueueDiscrete(binding, pressed, tick);
    },
    isHeld: (code) => held.has(code),
    push(intent, tick, bufferTicks): void { enqueue(intent, tick, bufferTicks); },
    trigger(actions, tick, bufferTicks): void {
      const list = typeof actions === "string" ? [actions] : actions;
      const pt = copyPoint();
      enqueue(
        pt === undefined ? { kind: "discrete", actions: list, pressed: true } : { kind: "discrete", actions: list, pressed: true, point: pt },
        tick,
        bufferTicks,
      );
    },
    setBindings(bindings): void {
      if (bindings.discrete !== undefined) {
        const next = buildDiscreteMap(bindings.discrete);
        discreteByCode.clear();
        for (const [k, v] of next) discreteByCode.set(k, v);
      }
      if (bindings.axes !== undefined) axesList.splice(0, axesList.length, ...bindings.axes);
    },
    setPointerNdc(ndcX: number, ndcY: number): void {
      if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return;
      state.pointerNdcX = ndcX;
      state.pointerNdcY = ndcY;
    },
    setWorldPoint(point: Vec3 | undefined): void {
      if (point === undefined) {
        state.worldPoint = undefined;
        return;
      }
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) return;
      state.worldPoint = { x: point.x, y: point.y, z: point.z };
    },
    addLookDelta(dx: number, dy: number): void {
      if (Number.isFinite(dx)) state.lookX += dx;
      if (Number.isFinite(dy)) state.lookY += dy;
    },
    addWheel(delta: number): void {
      if (Number.isFinite(delta)) state.wheel += delta;
    },
    setPointerLocked(locked: boolean, tick?: SimTick): void {
      const wasLocked = state.pointerLocked;
      state.pointerLocked = locked;
      if (wasLocked && !locked) this.clearKeys(tick);
    },
    consumeLook(): { readonly dx: number; readonly dy: number } {
      const out = { dx: state.lookX, dy: state.lookY };
      state.lookX = 0;
      state.lookY = 0;
      return out;
    },
    consumeWheel(): number {
      const out = state.wheel;
      state.wheel = 0;
      return out;
    },
    get pointerNdcX(): number { return state.pointerNdcX; },
    get pointerNdcY(): number { return state.pointerNdcY; },
    get worldPoint(): Vec3 | undefined { return state.worldPoint; },
    get lookX(): number { return state.lookX; },
    get lookY(): number { return state.lookY; },
    get wheel(): number { return state.wheel; },
    get pointerLocked(): boolean { return state.pointerLocked; },
    sampleAxes(tick: SimTick, basis?: InputBasis): void {
      const pt = copyPoint();
      for (const axis of axesList) {
        if ("negative" in axis) {
          const v = (anyHeld(held, axis.positive) ? 1 : 0) - (anyHeld(held, axis.negative) ? 1 : 0);
          // 1D axes default to "raw" (never rotated by camera basis unless space: "basis" is explicitly requested!)
          const projected = axis.space === "basis" ? projectAxisToBasis(v, 0, basis, false) : { x: v, y: 0, mag: Math.abs(v) };
          enqueue({ kind: "analog", axisId: axis.axisId, x: projected.x, y: projected.y, magnitude: projected.mag, ...(pt === undefined ? {} : { point: pt }) }, tick);
          continue;
        }
        const rx = (anyHeld(held, axis.posX) ? 1 : 0) - (anyHeld(held, axis.negX) ? 1 : 0);
        const ry = (anyHeld(held, axis.posY) ? 1 : 0) - (anyHeld(held, axis.negY) ? 1 : 0);
        const effectiveBasis = axis.space === "raw" ? undefined : basis;
        const projected = projectAxisToBasis(rx, ry, effectiveBasis, axis.normalize !== false);
        enqueue(
          { kind: "analog", axisId: axis.axisId, x: projected.x, y: projected.y, magnitude: projected.mag, ...(pt === undefined ? {} : { point: pt }) },
          tick,
        );
      }
    },
    drain(visit: (envelope: IntentEnvelope) => void): number {
      if (state.queue.length === 0) return 0;
      const batch = state.queue;
      state.queue = [];
      for (const item of batch) visit(item);
      return batch.length;
    },
    clearKeys(tick?: SimTick): void {
      if (tick !== undefined) {
        for (const code of held) {
          const binding = discreteByCode.get(code);
          if (binding !== undefined) enqueueDiscrete(binding, false, tick);
        }
      }
      held.clear();
      windowKeys.clear();
    },
    attachWindow(target: InputWindowTarget, getTick: () => SimTick, surface?: InputSurfaceTarget): () => void {
      return attachInputListeners({ router: this, windowKeys, pointerLock, target, getTick, surface });
    },
  };
}
