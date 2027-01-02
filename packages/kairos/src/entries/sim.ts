// kairos/sim — Pure deterministic ECS simulation & protocol (0 Three.js, 0 PixiJS, Bun === Node bit-exact!).

export {
  controllerId,
  entityId,
  isControllerId,
  isEntityId,
  lit,
  nextTick,
  seqNo,
  simTick,
  stateHash,
  type ControllerId,
  type EntityId,
  type SeqNo,
  type SimTick,
  type StateHash,
} from "../protocol/ids.ts";
export {
  compareIntentEnvelope,
  type AnalogIntent,
  type DiscreteIntent,
  type Intent,
  type IntentEnvelope,
} from "../protocol/intent.ts";
export { detAtan2, detCos, detHypot2, detSin } from "../protocol/math.ts";
export { ALL_LAYERS, layer, layersIntersect, type LayerMask } from "../protocol/phase.ts";
export { type ContactConfirmed, type CueEmission, type CueTrigger } from "../protocol/cue.ts";
export { type ReadonlyNumericView, type ReadonlySnapshot } from "../protocol/snapshot.ts";
export { type WorldState } from "../protocol/state.ts";
export { type Vec3, type VolumeShape } from "../protocol/volume.ts";

export {
  compileProfile,
  defineAction,
  defineActionPatch,
  type ActionDef,
  type ActionGate,
  type ActionInput,
  type ActionPatch,
  type ActiveWindow,
  type ActiveWindowInput,
  type CompiledProfile,
  type FieldGate,
  type ProfilePassives,
} from "../sim/actions.ts";
export { makeClock, type RngStream, type SimClock, type SimClockOptions } from "../sim/clock.ts";
export {
  Attached,
  Col,
  Transform,
  Visual,
  defineComponent,
  denseSlot,
  type AnyComponentDef,
  type CatalogKey,
  type ColKindSpec,
  type ColumnKind,
  type ComponentDef,
  type ComponentFields,
  type ComponentShape,
  type DenseSlot,
  type FieldHandle,
  type ReadonlyNumericColumn,
  type TableKey,
  type WriteNumericColumn,
} from "../protocol/columns.ts";
export { type EffectOp, type EffectTargetRole, type LinearTerm, type LinearValue } from "../sim/effects.ts";
export {
  defineEvent,
  type AnyEventDef,
  type EventDef,
  type EventFieldSpec,
  type EventFieldValue,
  type EventPayload,
  type EventView,
} from "../sim/events.ts";
export {
  defineStateMachine,
  type FsmComponentShape,
  type FsmSpec,
  type FsmTransition,
  type StateMachineDef,
} from "../sim/fsm.ts";
export {
  bindCatalog,
  bindTable,
  defineCatalog,
  definePlugin,
  defineTable,
  type AxisInputRule,
  type CatalogEntry,
  type HoldInputRule,
  type PluginCueRule,
  type PluginDef,
  type PluginInputBindings,
  type ProjectWorldView,
  type ReadonlyActionsView,
  type ReadonlyCueQueue,
  type RestoreClockView,
  type RestoreWorldView,
  type TableEntry,
} from "../sim/plugin.ts";
export {
  definePrefab,
  part,
  type PrefabDef,
  type PrefabPart,
  type PrefabTagSpec,
  type SpawnOptions,
  type WorldCommand,
} from "../sim/prefab.ts";
export { type ContactFilter, type ContactView } from "../sim/spatial.ts";
export {
  type Conversion,
  type StatDef,
  type StatEdge,
  type StatExplainEntry,
  type StatExplainKind,
  type StatGraph,
  type StatModifier,
} from "../sim/stats.ts";
export {
  defineRoutine,
  defineSystem,
  type AccessItem,
  type AccessOwner,
  type AddTagOptions,
  type CueAtOptions,
  type EntityQuerySpec,
  type EntityQueryView,
  type EventNamesOf,
  type FieldKeysOf,
  type RoutineDef,
  type SystemActionsView,
  type SystemClockView,
  type SystemCommandsView,
  type SystemDef,
  type SystemIntentsView,
  type SystemPossessionView,
  type SystemSpatialView,
  type SystemStatsView,
  type SystemTagsView,
  type SystemView,
  type TickIntentView,
  type ViewFor,
} from "../sim/system.ts";
export { type InteractionRule, type TagGraph, type TagLease, type TagQuery } from "../sim/tags.ts";
export {
  decodeHeights16,
  makeHeightfield,
  sampleHeight,
  type Heightfield,
  type HeightfieldSpec,
} from "../sim/terrain.ts";
export {
  makeWorld,
  type CueQueue,
  type ScheduleStep,
  type WindowEventPhase,
  type WindowEventView,
  type World,
  type WorldOptions,
} from "../sim/world.ts";
