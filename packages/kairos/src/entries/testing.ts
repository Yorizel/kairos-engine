// kairos/testing — Headless deterministic testing toolkit (scenarios, schedule invariance, property invariants, save round-trip, profiler, matrix, bots, motion — 0 Three.js, 0 PixiJS).

export {
  makeBot,
  stepBots,
  type Bot,
  type BotCueRecord,
  type BotPressOptions,
  type BotTapOptions,
  type BotUntilOptions,
} from "../testing/bot.ts";
export { assertFiniteWorld, checkInvariants, WorldPropertyError } from "../testing/invariant.ts";
export {
  measureCameraJerk,
  measurePoseJump,
  type CameraJerkReport,
  type MotionCameraSample,
  type MotionPoseSample,
  type PoseJumpReport,
} from "../testing/motion.ts";
export { runScenario, type ScenarioOptions, type ScenarioResult } from "../testing/scenario.ts";
export {
  proveScheduleInvariance,
  shuffleSchedule,
  type ScheduleInvarianceReport,
  type ScheduleShuffleOrder,
  type ScheduleShuffleResult,
} from "../testing/shuffle.ts";
export {
  assertSaveRoundTrip,
  makeTestWorld,
  profileSystems,
  runMatrix,
  type MatrixCaseOutcome,
  type MatrixMetricStats,
  type MatrixReport,
  type SaveRoundTripReport,
  type SystemProfileEntry,
  type SystemProfileReport,
} from "../testing/toolkit.ts";
