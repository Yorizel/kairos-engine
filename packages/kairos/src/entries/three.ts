// kairos/three — WebGPU Three.js 3D client (renderer, stage, camera, light, vfx, GPU pose-texture instances, heightfield mesh, IK/inertializer — 0 PixiJS).

export {
  makeInertializer,
  makeTwoBoneIk,
  type TwoBoneIkRig,
  type VectorInertializer,
} from "../client/_anim_solvers.ts";
export {
  makeCamera,
  syncCamera,
  type CameraCues,
  type CameraLayer,
  type CameraOffset,
  type CameraPose,
  type CameraSpringCueSpec,
  type CameraStack,
  type CameraWaveCueSpec,
  type InputBasis,
  type SpringSpec,
  type SyncableThreeCamera,
  type WaveSpec,
} from "../client/camera.ts";
export {
  makeInstances,
  type InstancesOptions,
  type InstancesPool,
  type InstanceUpdate,
} from "../client/instances.ts";
export {
  makeLightRig,
  type FogSpec,
  type LightRig,
  type LightRigSpec,
  type StudioEnvSpec,
  type SunSpec,
} from "../client/light.ts";
export {
  makeRenderer,
  type BloomOptions,
  type RendererBackend,
  type RendererOptions,
  type RenderPassHandle,
  type ThreeRenderer,
} from "../client/renderer.ts";
export {
  instanceStatic,
  makeStage,
  makeVolumeOverlay,
  type ClipSourceSpec,
  type FlashSpec,
  type LoadedModel,
  type OverlayScale,
  type OverlayStyle,
  type RecoilSpec,
  type Stage,
  type StageActor,
  type StageClipSpec,
  type StageCues,
  type StageFlashCueSpec,
  type StageOptions,
  type StageParamSpringCueSpec,
  type StageRecoilCueSpec,
  type VisualAsset,
  type VisualParam,
  type VolumeOverlay,
  type VolumeOverlaySpec,
} from "../client/scene.ts";
export {
  makeHeightfieldMesh,
  type HeightfieldMesh,
  type HeightfieldMeshOptions,
} from "../client/terrain.ts";
export {
  makeVfx,
  type VfxAt,
  type VfxBlend,
  type VfxBuiltInGeo,
  type VfxBurstBaseOp,
  type VfxCueSpec,
  type VfxCues,
  type VfxCurve,
  type VfxForce,
  type VfxLeafOp,
  type VfxLightOp,
  type VfxMeshGeo,
  type VfxMeshOp,
  type VfxOp,
  type VfxOptions,
  type VfxRibbon,
  type VfxRibbonSpec,
  type VfxSystem,
  type VfxTrailRule,
} from "../client/vfx.ts";
