// kairos/client/input — Genre-agnostic InputRouter (PhysicalCode + pointer + canvas NDC + IME guard + clean release -> IntentEnvelopes).

import { seqNo, type ControllerId, type SimTick } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import type { Vec3 } from "../protocol/volume.ts";
import type { InputBasis } from "./camera.ts";

export interface DiscreteBinding {
  readonly code: string;
  readonly actionId: string;
}

export interface AxisBinding {
  readonly axisId: string;
  readonly posX: string;
  readonly negX: string;
  readonly posY: string;
  readonly negY: string;
}

export interface InputRouterOptions {
  readonly controller: ControllerId;
  readonly discrete?: ReadonlyArray<DiscreteBinding>;
  readonly axes?: ReadonlyArray<AxisBinding>;
}

export interface InputRouter {
  setKey(code: string, pressed: boolean, tick: SimTick, isComposing?: boolean): void;
  setPointerNdc(ndcX: number, ndcY: number): void;
  readonly pointerNdcX: number;
  readonly pointerNdcY: number;
  sampleAxes(tick: SimTick, basis?: InputBasis): void;
  drain(visit: (envelope: IntentEnvelope) => void): number;
  clearKeys(tick?: SimTick): void;
  attachWindow(target: Window, getTick: () => SimTick, surface?: HTMLElement): () => void;
}

export function intersectHorizontalPlane(rayOrigin: Vec3, rayDir: Vec3, planeY = 0): Vec3 | undefined {
  if (Math.abs(rayDir.y) <= 1e-6) return undefined;
  const t = (planeY - rayOrigin.y) / rayDir.y;
  if (t < 0 || !Number.isFinite(t)) return undefined;
  return { x: rayOrigin.x + rayDir.x * t, y: planeY, z: rayOrigin.z + rayDir.z * t };
}

function projectAxisToBasis(
  rawX: number,
  rawY: number,
  basis: InputBasis | undefined,
): { readonly x: number; readonly y: number; readonly mag: number } {
  const len = Math.hypot(rawX, rawY);
  if (len <= 1e-6) return { x: 0, y: 0, mag: 0 };
  const nx = rawX / len;
  const ny = rawY / len;
  if (basis === undefined) return { x: nx, y: ny, mag: 1 };
  const wx = basis.rightX * nx + basis.forwardX * ny;
  const wz = basis.rightZ * nx + basis.forwardZ * ny;
  const wLen = Math.hypot(wx, wz);
  return wLen <= 1e-6 ? { x: 0, y: 0, mag: 0 } : { x: wx / wLen, y: wz / wLen, mag: 1 };
}

function updatePointerFromEvent(router: InputRouter, target: Window, surface: HTMLElement | undefined, ev: PointerEvent): void {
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

function attachInputListeners(
  router: InputRouter,
  target: Window,
  getTick: () => SimTick,
  surface: HTMLElement | undefined,
): () => void {
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (!ev.repeat) router.setKey(ev.code, true, getTick(), ev.isComposing);
  };
  const onKeyUp = (ev: KeyboardEvent): void => {
    router.setKey(ev.code, false, getTick(), ev.isComposing);
  };
  const onPointerDown = (ev: PointerEvent): void => {
    updatePointerFromEvent(router, target, surface, ev);
    router.setKey(`Mouse${String(ev.button)}`, true, getTick());
  };
  const onPointerUp = (ev: PointerEvent): void => {
    updatePointerFromEvent(router, target, surface, ev);
    router.setKey(`Mouse${String(ev.button)}`, false, getTick());
  };
  const onPointerMove = (ev: PointerEvent): void => {
    updatePointerFromEvent(router, target, surface, ev);
  };
  const onReleaseAll = (): void => {
    router.clearKeys(getTick());
  };
  target.addEventListener("keydown", onKeyDown);
  target.addEventListener("keyup", onKeyUp);
  target.addEventListener("pointerdown", onPointerDown);
  target.addEventListener("pointerup", onPointerUp);
  target.addEventListener("pointercancel", onReleaseAll);
  target.addEventListener("pointermove", onPointerMove);
  target.addEventListener("blur", onReleaseAll);
  return () => {
    router.clearKeys(getTick());
    target.removeEventListener("keydown", onKeyDown);
    target.removeEventListener("keyup", onKeyUp);
    target.removeEventListener("pointerdown", onPointerDown);
    target.removeEventListener("pointerup", onPointerUp);
    target.removeEventListener("pointercancel", onReleaseAll);
    target.removeEventListener("pointermove", onPointerMove);
    target.removeEventListener("blur", onReleaseAll);
  };
}

export function makeInputRouter(options: InputRouterOptions): InputRouter {
  const discreteByCode = new Map<string, string>();
  for (const b of options.discrete ?? []) discreteByCode.set(b.code, b.actionId);
  const axes = options.axes ?? [];

  const held = new Set<string>();
  let queue: IntentEnvelope[] = [];
  let nextSeq = 0;
  let pointerNdcX = 0;
  let pointerNdcY = 0;

  function enqueueDiscrete(actionId: string, pressed: boolean, tick: SimTick): void {
    queue.push({ tick, controller: options.controller, seq: seqNo(nextSeq), intent: { kind: "discrete", actionId, pressed } });
    nextSeq = nextSeq === 0xffff_ffff ? 0 : nextSeq + 1;
  }

  return {
    setKey(code: string, pressed: boolean, tick: SimTick, isComposing = false): void {
      // Only ignore keydown during IME composition; always allow keyup so keys never strand!
      if (isComposing && pressed) return;
      const wasHeld = held.has(code);
      if (pressed) held.add(code);
      else held.delete(code);
      if (wasHeld === pressed) return;
      const actionId = discreteByCode.get(code);
      if (actionId !== undefined) enqueueDiscrete(actionId, pressed, tick);
    },
    setPointerNdc(ndcX: number, ndcY: number): void {
      if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return;
      pointerNdcX = ndcX;
      pointerNdcY = ndcY;
    },
    get pointerNdcX(): number {
      return pointerNdcX;
    },
    get pointerNdcY(): number {
      return pointerNdcY;
    },
    sampleAxes(tick: SimTick, basis?: InputBasis): void {
      for (const axis of axes) {
        const rx = (held.has(axis.posX) ? 1 : 0) - (held.has(axis.negX) ? 1 : 0);
        const ry = (held.has(axis.posY) ? 1 : 0) - (held.has(axis.negY) ? 1 : 0);
        const projected = projectAxisToBasis(rx, ry, basis);
        queue.push({
          tick,
          controller: options.controller,
          seq: seqNo(nextSeq),
          intent: { kind: "analog", axisId: axis.axisId, x: projected.x, y: projected.y, magnitude: projected.mag },
        });
        nextSeq = nextSeq === 0xffff_ffff ? 0 : nextSeq + 1;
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
          const actionId = discreteByCode.get(code);
          if (actionId !== undefined) enqueueDiscrete(actionId, false, tick);
        }
      }
      held.clear();
    },
    attachWindow(target: Window, getTick: () => SimTick, surface?: HTMLElement): () => void {
      return attachInputListeners(this, target, getTick, surface);
    },
  };
}
