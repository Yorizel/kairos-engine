// kairos/client — Backend-agnostic client primitives (input, fixed loop, DRS, FxClock, Canvas2D HUD, Presenter, effect/ui SendIntent — 0 Three.js, 0 PixiJS).

export {
  makeFixedLoop,
  makeResolutionScaler,
  type FixedLoop,
  type FixedLoopOptions,
  type FrameScheduler,
  type RenderLoop,
  type ResolutionScaler,
  type ResolutionScalerOptions,
} from "../client/_frame.ts";
export type { ContactConfirmed, CueEmission, CueTrigger } from "../protocol/cue.ts";
export {
  defineEventCue,
  makePresenter,
  type CueContext,
  type CueHandler,
  type CueHandlers,
  type CueStep,
  type CueStepMap,
  type EventCueRule,
  type Presenter,
  type PresenterOptions,
} from "../client/cues.ts";
export {
  makeFxClock,
  type FxClock,
  type FxClockCues,
  type FxTimeScaleCueSpec,
} from "../client/fx-clock.ts";
export {
  makeHudSurface,
  type HudCanvasLike,
  type HudPaintContext,
  type HudPointerTarget,
  type HudRegion,
  type HudSurface,
  type HudSurfaceOptions,
} from "../client/hud.ts";
export {
  intersectHorizontalPlane,
  makeInput,
  type Axis1DBinding,
  type Axis2DBinding,
  type AxisBinding,
  type AxisSpace,
  type DiscreteBinding,
  type GamepadBinding,
  type GamepadButtonBinding,
  type GamepadLike,
  type GamepadStickBinding,
  type InputBasis,
  type InputBindings,
  type InputOptions,
  type InputRouter,
  type InputSurfaceTarget,
  type InputWindowTarget,
  type KeyCodeList,
  type RepeatSpec,
  type TriggerOptions,
} from "../client/input.ts";
export { SendIntent, sendIntentLayer } from "../client/ui.ts";
