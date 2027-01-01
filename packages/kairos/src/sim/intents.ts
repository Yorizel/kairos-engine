// kairos/sim/intents — Single globally-ordered IntentQueue (tick, controller, seq), input bufferTicks, O(1) Possession, full StateHash.

import {
  controllerId,
  entityId,
  isControllerId,
  isEntityId,
  type ControllerId,
  type EntityId,
  type SimTick,
} from "../protocol/ids.ts";
import { compareIntentEnvelope, type IntentEnvelope } from "../protocol/intent.ts";
import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixString, fnvMixU32, fnvMixU53, mixUnordered } from "../protocol/snapshot.ts";
import type { SavedIntentsState } from "../protocol/state.ts";
import type { Vec3 } from "../protocol/volume.ts";

export interface Possession {
  possess(controller: ControllerId, entity: EntityId): void;
  release(controller: ControllerId): void;
  entityOf(controller: ControllerId): EntityId | 0;
  controllerOf(entity: EntityId): ControllerId | 0;
  save(): ReadonlyArray<readonly [controller: ControllerId, entity: EntityId]>;
  load(entries: ReadonlyArray<readonly [controller: ControllerId, entity: EntityId]>): void;
  hashState(h: number): number;
}

interface BufferedIntent {
  readonly envelope: IntentEnvelope;
  readonly expiresAtTick: number;
}

export interface IntentScheduler {
  readonly size: number;
  readonly bufferedSize: number;
  readonly possession: Possession;
  push(envelope: IntentEnvelope): void;
  buffer(envelope: IntentEnvelope, expiresAtTick: number): void;
  clearBuffer(controller: ControllerId): void;
  drainBuffered(tick: SimTick, tryStart: (envelope: IntentEnvelope) => boolean): void;
  drainDue(tick: SimTick, visit: (envelope: IntentEnvelope) => void): void;
  save(): SavedIntentsState;
  load(saved: SavedIntentsState): void;
  hashState(h: number, scratch: DataView): number;
}

function makePossession(
  onChange: (controller: ControllerId, oldEntity: EntityId | 0) => void,
  isAlive?: (entity: EntityId) => boolean,
): Possession {
  const controllerToEntity = new Map<number, number>();
  const entityToController = new Map<number, number>();
  return {
    possess(controller: ControllerId, entity: EntityId): void {
      if (!isControllerId(controller) || (isAlive !== undefined && !isAlive(entity))) {
        throw new RangeError("possess requires a live entity and valid controller");
      }
      const previousEntity = controllerToEntity.get(controller);
      if (previousEntity !== undefined && previousEntity !== entity) {
        entityToController.delete(previousEntity);
        onChange(controller, entityId(previousEntity));
      }
      const previousController = entityToController.get(entity);
      if (previousController !== undefined && previousController !== controller) {
        controllerToEntity.delete(previousController);
        onChange(controllerId(previousController), entity);
      }
      controllerToEntity.set(controller, entity);
      entityToController.set(entity, controller);
    },
    release(controller: ControllerId): void {
      const entity = controllerToEntity.get(controller);
      controllerToEntity.delete(controller);
      if (entity !== undefined) {
        entityToController.delete(entity);
        onChange(controller, entityId(entity));
      } else {
        onChange(controller, 0);
      }
    },
    entityOf(controller: ControllerId): EntityId | 0 {
      const entity = controllerToEntity.get(controller);
      return entity === undefined ? 0 : entityId(entity);
    },
    controllerOf(entity: EntityId): ControllerId | 0 {
      const controller = entityToController.get(entity);
      return controller === undefined ? 0 : controllerId(controller);
    },
    save(): ReadonlyArray<readonly [ControllerId, EntityId]> {
      const out: Array<readonly [ControllerId, EntityId]> = [];
      for (const [c, e] of controllerToEntity) out.push([controllerId(c), entityId(e)]);
      return out;
    },
    load(entries): void {
      // Bypass possess() domain API so load never fires onChange or drops restored holds!
      controllerToEntity.clear();
      entityToController.clear();
      for (const [c, e] of entries) {
        controllerToEntity.set(c, e);
        entityToController.set(e, c);
      }
    },
    hashState(h: number): number {
      const acc = { sum: 0 };
      for (const [controller, entity] of controllerToEntity) {
        acc.sum = mixUnordered(acc.sum, fnvMixU32(fnvMixU32(FNV_OFFSET_BASIS, controller), entity));
      }
      return fnvMixU32(fnvMixU32(h, controllerToEntity.size), acc.sum);
    },
  };
}

function hashOptPoint(h: number, pt: Vec3 | undefined, scratch: DataView): number {
  if (pt === undefined) return fnvMixU32(h, 0);
  return fnvMixF64(fnvMixF64(fnvMixF64(fnvMixU32(h, 1), pt.x, scratch), pt.y, scratch), pt.z, scratch);
}

function hashEnvelope(h: number, env: IntentEnvelope, scratch: DataView): number {
  const hasBuf = env.bufferTicks === undefined ? 0 : 1;
  const head = fnvMixU32(fnvMixU32(fnvMixU32(fnvMixU32(fnvMixU53(h, env.tick), env.controller), env.seq), hasBuf), env.bufferTicks ?? 0);
  const intent = env.intent;
  switch (intent.kind) {
    case "discrete": {
      const flags = (intent.pressed ? 1 : 0) | (intent.repeat === true ? 2 : 0);
      const base = fnvMixU32(fnvMixU32(head, 1), flags);
      const withIds = intent.actions.reduce((acc, id) => fnvMixString(acc, id), fnvMixU32(base, intent.actions.length));
      const withVal = intent.value === undefined ? fnvMixU32(withIds, 0) : fnvMixF64(fnvMixU32(withIds, 1), intent.value, scratch);
      const withTgt = intent.target === undefined ? fnvMixU32(withVal, 0) : fnvMixU32(fnvMixU32(withVal, 1), intent.target);
      return hashOptPoint(withTgt, intent.point, scratch);
    }
    case "analog":
      return hashOptPoint(
        fnvMixF64(fnvMixF64(fnvMixF64(fnvMixString(fnvMixU32(head, 2), intent.axisId), intent.x, scratch), intent.y, scratch), intent.magnitude, scratch),
        intent.point,
        scratch,
      );
  }
}

export function validatePoint(pt: { readonly x: number; readonly y: number; readonly z: number } | undefined): void {
  if (pt !== undefined && (!Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z))) {
    throw new RangeError("Intent 3D point coordinates must be finite");
  }
}

function validateIntentEnvelope(envelope: IntentEnvelope): void {
  if (envelope.bufferTicks !== undefined && (!Number.isInteger(envelope.bufferTicks) || envelope.bufferTicks < 0)) {
    throw new RangeError(`Invalid IntentEnvelope bufferTicks: ${String(envelope.bufferTicks)}`);
  }
  validatePoint(envelope.intent.point);
  if (envelope.intent.kind === "discrete") {
    if (envelope.intent.value !== undefined && !Number.isFinite(envelope.intent.value)) throw new RangeError("Discrete intent value must be finite");
    if (envelope.intent.target !== undefined && !isEntityId(envelope.intent.target)) throw new RangeError(`Invalid discrete intent target EntityId: ${String(envelope.intent.target)}`);
    return;
  }
  const { x, y, magnitude } = envelope.intent;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(magnitude)) throw new RangeError("Analog intent x, y, and magnitude must be finite");
}

export function makeIntentScheduler(
  capacity = 512,
  isAlive?: (entity: EntityId) => boolean,
  onPossessionChange?: (controller: ControllerId, oldEntity: EntityId | 0) => void,
): IntentScheduler {
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new RangeError(`Invalid IntentScheduler capacity: ${String(capacity)}`);
  }
  const items: IntentEnvelope[] = [];
  const buffered: BufferedIntent[] = [];
  const clearCtrlBuffer = (controller: ControllerId): void => {
    for (let i = buffered.length - 1; i >= 0; i -= 1) {
      if (buffered[i]?.envelope.controller === controller) buffered.splice(i, 1);
    }
  };
  const possession = makePossession((controller, oldEntity) => {
    clearCtrlBuffer(controller);
    onPossessionChange?.(controller, oldEntity);
  }, isAlive);

  return {
    get size(): number {
      return items.length;
    },
    get bufferedSize(): number {
      return buffered.length;
    },
    possession,
    push(envelope: IntentEnvelope): void {
      if (items.length >= capacity) throw new RangeError(`IntentScheduler capacity exceeded: ${String(capacity)}`);
      validateIntentEnvelope(envelope);
      items.push(envelope);
    },
    buffer(envelope, expiresAtTick): void {
      clearCtrlBuffer(envelope.controller);
      buffered.push({ envelope, expiresAtTick });
    },
    clearBuffer: clearCtrlBuffer,
    drainBuffered(tick, tryStart): void {
      if (buffered.length === 0) return;
      const batch = buffered.splice(0).toSorted((a, b) => compareIntentEnvelope(a.envelope, b.envelope));
      for (const entry of batch) {
        if (entry.expiresAtTick < tick || tryStart(entry.envelope)) continue;
        // The last retry of an entry is its expiry tick: keeping it longer would only change the hash.
        if (entry.expiresAtTick > tick) buffered.push(entry);
      }
    },
    drainDue(tick, visit): void {
      if (items.length === 0) return;
      items.sort(compareIntentEnvelope);
      const firstFuture = items.findIndex((item) => item.tick > tick);
      for (const item of items.splice(0, firstFuture === -1 ? items.length : firstFuture)) visit(item);
    },
    save(): SavedIntentsState {
      const queued: IntentEnvelope[] = [];
      for (const e of items.toSorted(compareIntentEnvelope)) queued.push({ ...e });
      const savedBuf: Array<{ readonly envelope: IntentEnvelope; readonly expiresAtTick: number }> = [];
      for (const b of buffered.toSorted((a, c) => compareIntentEnvelope(a.envelope, c.envelope))) {
        savedBuf.push({ envelope: { ...b.envelope }, expiresAtTick: b.expiresAtTick });
      }
      return { queued, buffered: savedBuf, possession: possession.save() };
    },
    load(saved): void {
      items.length = 0;
      buffered.length = 0;
      for (const env of saved.queued) items.push({ ...env });
      for (const b of saved.buffered) buffered.push({ envelope: { ...b.envelope }, expiresAtTick: b.expiresAtTick });
      possession.load(saved.possession);
    },
    hashState(h, scratch): number {
      const queued = items
        .toSorted(compareIntentEnvelope)
        .reduce((acc, env) => hashEnvelope(acc, env, scratch), fnvMixU32(possession.hashState(h), items.length));
      return buffered
        .toSorted((a, b) => compareIntentEnvelope(a.envelope, b.envelope))
        .reduce((acc, b) => fnvMixU53(hashEnvelope(acc, b.envelope, scratch), b.expiresAtTick), fnvMixU32(queued, buffered.length));
    },
  };
}
