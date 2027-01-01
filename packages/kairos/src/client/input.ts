// kairos/client/input — Genre-agnostic InputRouter (`makeInput`): PhysicalCode, pointer bitmask, 1D/2D AxisBinding,
// deterministic held-key/gamepad `repeat` (`{ afterTicks, everyTicks }`, `bufferTicks: 0`, never OS `ev.repeat`),
// pointerLock + relative lookX/lookY + wheel, canvas-scoped pointerdown/wheel isolation, IME/editable guard.

import { Predicate } from "effect";
import { seqNo, type ControllerId, type EntityId, type SeqNo, type SimTick } from "../protocol/ids.ts";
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

export interface RepeatSpec {
  /** Number of sim ticks after initial press before the first repeated emission (integer >= 1). */
  readonly afterTicks: number;
  /** Number of sim ticks between subsequent repeated emissions while held (integer >= 1). */
  readonly everyTicks: number;
}

export interface DiscreteBinding {
  readonly code: string;
  readonly actions: ReadonlyArray<string>;
  readonly bufferTicks?: number;
  readonly value?: number;
  /** Deterministic sim-tick repeat while held (emitted inside `sample(tick)` with `bufferTicks: 0` & `repeat: true`). */
  readonly repeat?: RepeatSpec;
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

export interface GamepadButtonBinding {
  readonly button: number;
  readonly actions: ReadonlyArray<string>;
  readonly bufferTicks?: number;
  readonly value?: number;
  readonly repeat?: RepeatSpec;
}

export interface GamepadStickBinding {
  readonly axisId: string;
  readonly xAxis?: number;
  readonly yAxis?: number;
  readonly invertY?: boolean;
  readonly deadzone?: number;
  readonly space?: AxisSpace;
}

export interface GamepadBinding {
  readonly index: number;
  readonly stick?: GamepadStickBinding;
  readonly buttons?: ReadonlyArray<GamepadButtonBinding>;
}

export interface GamepadLike {
  readonly axes: ReadonlyArray<number>;
  readonly buttons: ReadonlyArray<{ readonly pressed: boolean }>;
}

export interface TriggerOptions {
  readonly bufferTicks?: number;
  readonly value?: number;
  readonly target?: EntityId;
}

export interface InputBindings {
  readonly discrete?: ReadonlyArray<DiscreteBinding>;
  readonly axes?: ReadonlyArray<AxisBinding>;
  readonly gamepad?: GamepadBinding;
}

export interface InputOptions extends InputBindings {
  readonly controller: ControllerId;
  readonly pointerLock?: boolean;
  /** Suppresses browser scroll/contextmenu on game keys (`Arrow*`, `Space`, `Slash` by default, or custom key codes; `false` disables). */
  readonly preventDefault?: boolean | ReadonlyArray<string>;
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
  trigger(actions: string | ReadonlyArray<string>, tick: SimTick, opts?: number | TriggerOptions): void;
  setBindings(bindings: InputBindings): void;
  pollGamepad(tick: SimTick, pad?: GamepadLike | null): void;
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
  /** Samples analog axes AND fires deterministic `repeat` discrete intents for held keys/gamepad buttons (idempotent per tick!). */
  sample(tick: SimTick, basis?: InputBasis): void;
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

function isInteractiveControl(target: unknown): boolean {
  if (!Predicate.isObject(target) || typeof target.tagName !== "string") return false;
  const tag = target.tagName.toUpperCase();
  return tag === "BUTTON" || tag === "A" || tag === "SUMMARY";
}

const isInteractive = (ev: Event): boolean => isInteractiveControl(ev.target) || isInteractiveControl(ev.composedPath()[0]);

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

const DEFAULT_PREVENT_CODES: ReadonlyArray<string> = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space", "Slash"];

interface AttachContext {
  readonly router: InputRouter;
  readonly windowKeys: Set<string>;
  readonly pointerLock: boolean;
  readonly preventCodes: ReadonlySet<string> | undefined;
  readonly target: InputWindowTarget;
  readonly getTick: () => SimTick;
  readonly surface: InputSurfaceTarget | undefined;
}

function attachInputListeners(ctx: AttachContext): () => void {
  const { router, windowKeys, pointerLock, preventCodes, target, getTick, surface } = ctx;
  if (pointerLock && surface === undefined) {
    throw new RangeError("InputRouter with pointerLock: true requires a surface element in attachWindow()");
  }
  let pointerButtons = 0;
  const downHost = surface !== undefined && surface.addEventListener !== undefined && surface.removeEventListener !== undefined ? surface : target;
  const doc = resolveDocTarget(target);
  const isDocLocked = (): boolean =>
    doc !== undefined && (surface !== undefined ? doc.pointerLockElement === surface : doc.pointerLockElement !== null && doc.pointerLockElement !== undefined);
  router.setPointerLocked(isDocLocked());

  const syncPointerButtons = (nextMask: number, tick: SimTick, changed = pointerButtons ^ nextMask): void => {
    if (changed === 0) return;
    pointerButtons = nextMask;
    for (const [bit, code] of POINTER_BUTTON_BITS) {
      if ((changed & bit) !== 0) router.setKey(code, (nextMask & bit) !== 0, tick);
    }
  };

  const releaseAll = (tick: SimTick): void => {
    syncPointerButtons(0, tick);
    for (const code of windowKeys) router.setKey(code, false, tick);
    windowKeys.clear();
    router.clearKeys(tick);
  };

  const onKeyDown = (ev: Event): void => {
    if (!Predicate.isObject(ev) || typeof ev.code !== "string") return;
    if (isTyping(ev)) return;
    const skipActivate = ev.code === "Space" && isInteractive(ev);
    if (!skipActivate && preventCodes?.has(ev.code) === true && typeof ev.preventDefault === "function") ev.preventDefault();
    if (ev.repeat === true || ev.isComposing === true) return;
    windowKeys.add(ev.code);
    router.setKey(ev.code, true, getTick());
  };

  const onContextMenu = (ev: Event): void => {
    if (preventCodes !== undefined && typeof ev.preventDefault === "function") ev.preventDefault();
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
    if (mask !== undefined && pointerButtons !== 0 && (!pointerLock || router.pointerLocked)) syncPointerButtons(mask, getTick());
  };

  const onPointerUpOrLost = (ev: Event): void => {
    updatePointerFromEvent(router, target, surface, ev);
    const mask = readPointerButtons(ev);
    if (mask !== undefined && pointerButtons !== 0) syncPointerButtons(mask, getTick());
  };

  const onPointerDown = (ev: Event): void => {
    updatePointerFromEvent(router, target, surface, ev);
    if (pointerLock && !router.pointerLocked) {
      void Promise.resolve(surface?.requestPointerLock?.()).then(undefined, () => undefined);
      return;
    }
    const mask = readPointerButtons(ev);
    if (mask !== undefined) syncPointerButtons(mask, getTick(), pointerButtons | mask);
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
  if (preventCodes !== undefined) downHost.addEventListener?.("contextmenu", onContextMenu);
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
    if (preventCodes !== undefined) downHost.removeEventListener?.("contextmenu", onContextMenu);
    target.removeEventListener("pointerup", onPointerUpOrLost);
    target.removeEventListener("pointermove", onPointerMove);
    target.removeEventListener("lostpointercapture", onPointerUpOrLost);
    target.removeEventListener("pointercancel", onPointerCancel);
    target.removeEventListener("blur", onBlur);
    doc?.removeEventListener("pointerlockchange", onPointerLockChange);
  };
}

function validateRepeat(rep: RepeatSpec | undefined, label: string): void {
  if (rep === undefined) return;
  if (!Number.isInteger(rep.afterTicks) || rep.afterTicks < 1 || !Number.isInteger(rep.everyTicks) || rep.everyTicks < 1) {
    throw new RangeError(`Invalid repeat on ${label}: afterTicks and everyTicks must be integers >= 1`);
  }
}

function buildDiscreteMap(bindings: ReadonlyArray<DiscreteBinding> | undefined): Map<string, DiscreteBinding> {
  const next = new Map<string, DiscreteBinding>();
  for (const b of bindings ?? []) {
    if (next.has(b.code)) throw new RangeError(`Duplicate discrete binding for key code "${b.code}"`);
    validateRepeat(b.repeat, `key "${b.code}"`);
    next.set(b.code, b);
  }
  return next;
}

function validateGamepadBinding(cfg: GamepadBinding | undefined): void {
  for (const b of cfg?.buttons ?? []) validateRepeat(b.repeat, `gamepad button ${String(b.button)}`);
}

function isGamepadLike(v: unknown): v is GamepadLike {
  return Predicate.isObject(v) && Array.isArray(v.axes) && Array.isArray(v.buttons);
}

function readBrowserGamepad(index: number): GamepadLike | undefined {
  const nav: unknown = globalThis.navigator;
  if (!Predicate.isObject(nav) || typeof nav.getGamepads !== "function") return undefined;
  const pads: unknown = nav.getGamepads();
  if (!Array.isArray(pads)) return undefined;
  const pad: unknown = pads[index];
  return isGamepadLike(pad) ? pad : undefined;
}

function resolvePreventCodes(opt: boolean | ReadonlyArray<string> | undefined): ReadonlySet<string> | undefined {
  if (opt === false) return undefined;
  if (Array.isArray(opt)) return new Set(opt);
  return new Set(DEFAULT_PREVENT_CODES);
}

export function makeInput(options: InputOptions): InputRouter {
  const discreteByCode = buildDiscreteMap(options.discrete);
  validateGamepadBinding(options.gamepad);
  const axesList: AxisBinding[] = [...(options.axes ?? [])];
  let gamepadCfg: GamepadBinding | undefined = options.gamepad;
  const gamepadHeld = new Set<number>();
  const gamepadStick = { x: 0, y: 0, active: false };
  const pointerLock = options.pointerLock === true;
  const preventCodes = resolvePreventCodes(options.preventDefault);

  const held = new Set<string>();
  const windowKeys = new Set<string>();
  const keyNextRepeat = new Map<string, number>();
  const padNextRepeat = new Map<number, number>();
  let lastSampledRepeatTick = -1;

  let queue: IntentEnvelope[] = [];
  let nextSeq = 0;
  let pointerNdcX = 0;
  let pointerNdcY = 0;
  let worldPoint: Vec3 | undefined;
  let lookX = 0;
  let lookY = 0;
  let wheel = 0;
  let pointerLocked = false;

  function nextSeqNo(): SeqNo {
    const s = seqNo(nextSeq);
    nextSeq = nextSeq === 0xffff_ffff ? 0 : nextSeq + 1;
    return s;
  }

  function copyPoint(): Vec3 | undefined {
    return worldPoint === undefined ? undefined : { x: worldPoint.x, y: worldPoint.y, z: worldPoint.z };
  }

  function enqueue(intent: Intent, tick: SimTick, bufferTicks?: number): void {
    queue.push({
      tick,
      controller: options.controller,
      seq: nextSeqNo(),
      intent,
      ...(bufferTicks === undefined ? {} : { bufferTicks }),
    });
  }

  function sampleGamepadStick(pad: GamepadLike, cfg: GamepadStickBinding): void {
    const dz = cfg.deadzone ?? 0.18;
    const rx = pad.axes[cfg.xAxis ?? 0] ?? 0;
    const rawY = pad.axes[cfg.yAxis ?? 1] ?? 0;
    const ry = cfg.invertY === false ? rawY : -rawY;
    const len = Math.hypot(rx, ry);
    if (len > dz) {
      const scaled = Math.min(1, (len - dz) / Math.max(1e-4, 1 - dz));
      gamepadStick.x = (rx / len) * scaled;
      gamepadStick.y = (ry / len) * scaled;
      gamepadStick.active = true;
      return;
    }
    gamepadStick.x = 0; gamepadStick.y = 0; gamepadStick.active = false;
  }

  const axisPair = (pos: KeyCodeList, neg: KeyCodeList): number => (anyHeld(held, pos) ? 1 : 0) - (anyHeld(held, neg) ? 1 : 0);

  function sampleOneAxis(axis: AxisBinding, tick: SimTick, basis: InputBasis | undefined, pt: Vec3 | undefined): boolean {
    if ("negative" in axis) {
      const v = axisPair(axis.positive, axis.negative);
      const projected = axis.space === "basis" ? projectAxisToBasis(v, 0, basis, false) : { x: v, y: 0, mag: Math.abs(v) };
      enqueue({ kind: "analog", axisId: axis.axisId, x: projected.x, y: projected.y, magnitude: projected.mag, ...(pt === undefined ? {} : { point: pt }) }, tick);
      return false;
    }
    const kx = axisPair(axis.posX, axis.negX);
    const ky = axisPair(axis.posY, axis.negY);
    const matchStick = gamepadCfg?.stick?.axisId === axis.axisId;
    const useStick = matchStick && gamepadStick.active && kx === 0 && ky === 0;
    const projected = projectAxisToBasis(useStick ? gamepadStick.x : kx, useStick ? gamepadStick.y : ky, axis.space === "raw" ? undefined : basis, !useStick && axis.normalize !== false);
    enqueue({ kind: "analog", axisId: axis.axisId, x: projected.x, y: projected.y, magnitude: projected.mag, ...(pt === undefined ? {} : { point: pt }) }, tick);
    return matchStick;
  }

  function releaseGamepadButtons(tick: SimTick | undefined): void {
    const cfg = gamepadCfg;
    if (tick !== undefined && cfg !== undefined && gamepadHeld.size > 0) {
      const pt = copyPoint();
      for (const b of cfg.buttons ?? []) {
        if (gamepadHeld.has(b.button)) {
          enqueue({ kind: "discrete", actions: b.actions, pressed: false, ...(pt === undefined ? {} : { point: pt }), ...(b.value === undefined ? {} : { value: b.value }) }, tick);
        }
      }
    }
    gamepadHeld.clear();
    padNextRepeat.clear();
    gamepadStick.x = 0; gamepadStick.y = 0; gamepadStick.active = false;
  }

  function enqueueDiscrete(binding: DiscreteBinding, pressed: boolean, tick: SimTick): void {
    const pt = copyPoint();
    enqueue(
      {
        kind: "discrete",
        actions: binding.actions,
        pressed,
        ...(pt === undefined ? {} : { point: pt }),
        ...(binding.value === undefined ? {} : { value: binding.value }),
      },
      tick,
      pressed ? binding.bufferTicks : undefined,
    );
  }

  function enqueueRepeat(actions: ReadonlyArray<string>, value: number | undefined, tick: SimTick, pt: Vec3 | undefined): void {
    enqueue(
      { kind: "discrete", actions, pressed: true, repeat: true, ...(pt === undefined ? {} : { point: pt }), ...(value === undefined ? {} : { value }) },
      tick,
      0,
    );
  }

  function sampleKeyRepeats(tick: SimTick, pt: Vec3 | undefined): void {
    for (const [code, nextTickAt] of keyNextRepeat) {
      const b = discreteByCode.get(code);
      if (b?.repeat === undefined || !held.has(code)) { keyNextRepeat.delete(code); continue; }
      if (tick >= nextTickAt) {
        enqueueRepeat(b.actions, b.value, tick, pt);
        keyNextRepeat.set(code, tick + b.repeat.everyTicks);
      }
    }
  }

  function resetRepeatBackwards(tick: SimTick): void {
    for (const code of keyNextRepeat.keys()) {
      const b = discreteByCode.get(code);
      if (b?.repeat !== undefined && held.has(code)) keyNextRepeat.set(code, tick + b.repeat.afterTicks);
      else keyNextRepeat.delete(code);
    }
    for (const b of gamepadCfg?.buttons ?? []) {
      if (padNextRepeat.has(b.button) && b.repeat !== undefined && gamepadHeld.has(b.button)) {
        padNextRepeat.set(b.button, tick + b.repeat.afterTicks);
      }
    }
  }

  function sampleRepeats(tick: SimTick, pt: Vec3 | undefined): void {
    if (tick === lastSampledRepeatTick) return;
    if (tick < lastSampledRepeatTick) resetRepeatBackwards(tick);
    lastSampledRepeatTick = tick;
    sampleKeyRepeats(tick, pt);
    for (const b of gamepadCfg?.buttons ?? []) {
      const nextTickAt = padNextRepeat.get(b.button);
      if (nextTickAt === undefined || b.repeat === undefined || !gamepadHeld.has(b.button)) continue;
      if (tick >= nextTickAt) {
        enqueueRepeat(b.actions, b.value, tick, pt);
        padNextRepeat.set(b.button, tick + b.repeat.everyTicks);
      }
    }
  }

  return {
    setKey(code: string, pressed: boolean, tick: SimTick): void {
      const wasHeld = held.has(code);
      if (pressed) held.add(code);
      else { held.delete(code); keyNextRepeat.delete(code); }
      if (wasHeld === pressed) return;
      const binding = discreteByCode.get(code);
      if (binding !== undefined) {
        enqueueDiscrete(binding, pressed, tick);
        if (pressed && binding.repeat !== undefined) keyNextRepeat.set(code, tick + binding.repeat.afterTicks);
      }
    },
    isHeld: (code) => held.has(code),
    push(intent, tick, bufferTicks): void { enqueue(intent, tick, bufferTicks); },
    trigger(actions, tick, opts): void {
      const list = typeof actions === "string" ? [actions] : actions;
      const pt = copyPoint();
      const parsed: TriggerOptions = typeof opts === "number" ? { bufferTicks: opts } : (opts ?? {});
      enqueue(
        {
          kind: "discrete",
          actions: list,
          pressed: true,
          ...(pt === undefined ? {} : { point: pt }),
          ...(parsed.value === undefined ? {} : { value: parsed.value }),
          ...(parsed.target === undefined ? {} : { target: parsed.target }),
        },
        tick,
        parsed.bufferTicks,
      );
    },
    setBindings(bindings): void {
      if (bindings.discrete !== undefined) {
        const next = buildDiscreteMap(bindings.discrete);
        discreteByCode.clear();
        for (const [k, v] of next) discreteByCode.set(k, v);
        keyNextRepeat.clear();
      }
      if (bindings.axes !== undefined) axesList.splice(0, axesList.length, ...bindings.axes);
      if (bindings.gamepad !== undefined) {
        validateGamepadBinding(bindings.gamepad);
        gamepadCfg = bindings.gamepad;
        padNextRepeat.clear();
      }
    },
    pollGamepad(tick, injectedPad): void {
      const cfg = gamepadCfg;
      if (cfg === undefined) return;
      const pad = injectedPad === undefined ? readBrowserGamepad(cfg.index) : (injectedPad ?? undefined);
      if (pad === undefined) {
        releaseGamepadButtons(tick);
        return;
      }
      if (cfg.stick !== undefined) sampleGamepadStick(pad, cfg.stick);
      for (const b of cfg.buttons ?? []) {
        const down = pad.buttons[b.button]?.pressed === true;
        if (down === gamepadHeld.has(b.button)) continue;
        if (down) {
          gamepadHeld.add(b.button);
          if (b.repeat !== undefined) padNextRepeat.set(b.button, tick + b.repeat.afterTicks);
        } else {
          gamepadHeld.delete(b.button);
          padNextRepeat.delete(b.button);
        }
        const pt = copyPoint();
        enqueue(
          { kind: "discrete", actions: b.actions, pressed: down, ...(pt === undefined ? {} : { point: pt }), ...(b.value === undefined ? {} : { value: b.value }) },
          tick,
          down ? b.bufferTicks : undefined,
        );
      }
    },
    setPointerNdc(ndcX: number, ndcY: number): void {
      if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return;
      pointerNdcX = ndcX;
      pointerNdcY = ndcY;
    },
    setWorldPoint(point: Vec3 | undefined): void {
      if (point === undefined) { worldPoint = undefined; return; }
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) return;
      worldPoint = { x: point.x, y: point.y, z: point.z };
    },
    addLookDelta(dx: number, dy: number): void {
      if (Number.isFinite(dx)) lookX += dx;
      if (Number.isFinite(dy)) lookY += dy;
    },
    addWheel(delta: number): void {
      if (Number.isFinite(delta)) wheel += delta;
    },
    setPointerLocked(locked: boolean, tick?: SimTick): void {
      const wasLocked = pointerLocked;
      pointerLocked = locked;
      if (wasLocked && !locked) this.clearKeys(tick);
    },
    consumeLook(): { readonly dx: number; readonly dy: number } {
      const out = { dx: lookX, dy: lookY };
      lookX = 0;
      lookY = 0;
      return out;
    },
    consumeWheel(): number {
      const out = wheel;
      wheel = 0;
      return out;
    },
    get pointerNdcX(): number { return pointerNdcX; },
    get pointerNdcY(): number { return pointerNdcY; },
    get worldPoint(): Vec3 | undefined { return worldPoint; },
    get lookX(): number { return lookX; },
    get lookY(): number { return lookY; },
    get wheel(): number { return wheel; },
    get pointerLocked(): boolean { return pointerLocked; },
    sample(tick: SimTick, basis?: InputBasis): void {
      const pt = copyPoint();
      sampleRepeats(tick, pt);
      const stickCfg = gamepadCfg?.stick;
      let stickConsumed = false;
      for (const axis of axesList) {
        if (sampleOneAxis(axis, tick, basis, pt)) stickConsumed = true;
      }
      if (stickCfg !== undefined && !stickConsumed) {
        const projected = projectAxisToBasis(gamepadStick.x, gamepadStick.y, stickCfg.space === "raw" ? undefined : basis, false);
        enqueue({ kind: "analog", axisId: stickCfg.axisId, x: projected.x, y: projected.y, magnitude: projected.mag, ...(pt === undefined ? {} : { point: pt }) }, tick);
      }
    },
    drain(visit: (envelope: IntentEnvelope) => void): number {
      if (queue.length === 0) return 0;
      const batch = queue;
      queue = [];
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
      keyNextRepeat.clear();
      releaseGamepadButtons(tick);
    },
    attachWindow(target: InputWindowTarget, getTick: () => SimTick, surface?: InputSurfaceTarget): () => void {
      return attachInputListeners({ router: this, windowKeys, pointerLock, preventCodes, target, getTick, surface });
    },
  };
}
