// kairos/pixi — PixiJS v8 2D WebGPU/WebGL client (renderer, stage, camera, vfx, 1-quad GPU tilemap, premultiplied RGBA texture — 0 Three.js).

export {
  makeRenderer,
  type PixiRenderer,
  type PixiRendererOptions,
  type Renderer2dBackend,
} from "../client-2d/renderer.ts";
export {
  makeCamera,
  makeRgbaTexture,
  makeStage,
  type Camera2d,
  type Camera2dCues,
  type CameraOptions,
  type CameraPose2d,
  type CameraShakeCueSpec,
  type CameraShakeSpec,
  type FlashOptions,
  type FloaterOptions,
  type ParallaxLayerSpec,
  type RoomBounds,
  type SpriteAsset,
  type SpriteSource,
  type Stage2d,
  type Stage2dActor,
  type Stage2dCues,
  type Stage2dFlashCueSpec,
  type Stage2dFloaterCueSpec,
  type Stage2dOptions,
  type Vec2Like,
} from "../client-2d/stage.ts";
export { makeTilemap, type Tilemap2d, type Tilemap2dOptions } from "../client-2d/tilemap.ts";
export {
  makeVfx,
  type Vfx2d,
  type Vfx2dAt,
  type Vfx2dBurstOp,
  type Vfx2dCueSpec,
  type Vfx2dCues,
  type Vfx2dCurve,
  type Vfx2dOptions,
  type Vfx2dRibbon,
  type Vfx2dRibbonSpec,
} from "../client-2d/vfx.ts";
