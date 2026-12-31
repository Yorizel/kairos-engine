// kairos/sim/intents — Single globally-ordered IntentQueue (tick, controller, seq), input bufferTicks, O(1) Possession, full StateHash.

import {
  controllerId,
  entityId,
  type ControllerId,
  type EntityId,
  type SimTick,
} from "../protocol/ids.ts";
import { compareIntentEnvelope, type IntentEnvelope } from "../protocol/intent.ts";
import { fnvMixF64, fnvMixString, fnvMixU32, fnvMixU53 } from "../protocol/snapshot.ts";
import type { Vec3 } from "../protocol/volume.ts";

export interface Possession {
  possess(controller: ControllerId, entity: EntityId): void;
  release(controller: ControllerId): void;
  entityOf(controller: ControllerId): EntityId | 0;
  controllerOf(entity: EntityId): ControllerId | 0;
  hashState(h: number): number;
}

export interface BufferedIntent {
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
  drainBuffered(tick: SimTick, tryStart: (envelope: IntentEnvelope) => boolean): number;
  drainDue(tick: SimTick, visit: (envelope: IntentEnvelope) => void): number;
  clear(): void;
  hashState(h: number, scratch: DataView): number;
}

function sortEnvelopesInPlace(items: IntentEnvelope[]): void {
  for (let i = 1; i < items.length; i += 1) {
    const key = items[i];
    if (key === undefined) continue;
    let j = i - 1;
    while (j >= 0) {
      const prev = items[j];
      if (prev === undefined || compareIntentEnvelope(prev, key) <= 0) break;
      items[j + 1] = prev;
      j -= 1;
    }
    items[j + 1] = key;
  }
}

export function makePossession(onChange?: (controller: ControllerId) => void): Possession {
  const controllerToEntity = new Map<number, number>();
  const entityToController = new Map<number, number>();
  return {
    possess(controller: ControllerId, entity: EntityId): void {
      const previousEntity = controllerToEntity.get(controller);
      if (previousEntity !== undefined && previousEntity !== entity) {
        entityToController.delete(previousEntity);
        onChange?.(controller);
      }
      const previousController = entityToController.get(entity);
      if (previousController !== undefined && previousController !== controller) {
        controllerToEntity.delete(previousController);
        onChange?.(controllerId(previousController));
      }
      controllerToEntity.set(controller, entity);
      entityToController.set(entity, controller);
    },
    release(controller: ControllerId): void {
      const entity = controllerToEntity.get(controller);
      if (entity !== undefined) {
        entityToController.delete(entity);
        onChange?.(controller);
      }
      controllerToEntity.delete(controller);
    },
    entityOf(controller: ControllerId): EntityId | 0 {
      const entity = controllerToEntity.get(controller);
      return entity === undefined ? 0 : entityId(entity);
    },
    controllerOf(entity: EntityId): ControllerId | 0 {
      const controller = entityToController.get(entity);
      return controller === undefined ? 0 : controllerId(controller);
    },
    hashState(h: number): number {
      const controllers = Array.from(controllerToEntity.keys()).toSorted((a, b) => a - b);
      let acc = fnvMixU32(h, controllers.length);
      for (const c of controllers) {
        acc = fnvMixU32(fnvMixU32(acc, c), controllerToEntity.get(c) ?? 0);
      }
      return acc;
    },
  };
}

function hashOptPoint(h: number, pt: Vec3 | undefined, scratch: DataView): number {
  if (pt === undefined) return fnvMixU32(h, 0);
  return fnvMixF64(fnvMixF64(fnvMixF64(fnvMixU32(h, 1), pt.x, scratch), pt.y, scratch), pt.z, scratch);
}

function hashEnvelope(h: number, env: IntentEnvelope, scratch: DataView): number {
  const hasBuf = env.bufferTicks === undefined ? 0 : 1;
  let acc = fnvMixU32(fnvMixU32(fnvMixU32(fnvMixU32(fnvMixU53(h, env.tick), env.controller), env.seq), hasBuf), env.bufferTicks ?? 0);
  const intent = env.intent;
  switch (intent.kind) {
    case "discrete":
      acc = fnvMixU32(fnvMixString(fnvMixU32(acc, 1), intent.actionId), intent.pressed ? 1 : 0);
      return hashOptPoint(acc, intent.point, scratch);
    case "analog":
      acc = fnvMixF64(fnvMixF64(fnvMixF64(fnvMixString(fnvMixU32(acc, 2), intent.axisId), intent.x, scratch), intent.y, scratch), intent.magnitude, scratch);
      return hashOptPoint(acc, intent.point, scratch);
  }
}

function compactHead(items: IntentEnvelope[], count: number): void {
  const remaining = items.length - count;
  for (let i = 0; i < remaining; i += 1) {
    const moved = items[count + i];
    if (moved !== undefined) items[i] = moved;
  }
  items.length = remaining;
}

export function makeIntentScheduler(capacity = 512): IntentScheduler {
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
  const possession = makePossession(clearCtrlBuffer);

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
      if (envelope.bufferTicks !== undefined && (!Number.isInteger(envelope.bufferTicks) || envelope.bufferTicks < 0)) {
        throw new RangeError(`Invalid IntentEnvelope bufferTicks: ${String(envelope.bufferTicks)}`);
      }
      const pt = envelope.intent.point;
      if (pt !== undefined && (!Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z))) {
        throw new RangeError("Intent 3D point coordinates must be finite");
      }
      items.push(envelope);
    },
    buffer(envelope, expiresAtTick): void {
      clearCtrlBuffer(envelope.controller);
      buffered.push({ envelope, expiresAtTick });
    },
    clearBuffer: clearCtrlBuffer,
    drainBuffered(tick, tryStart): number {
      if (buffered.length === 0) return 0;
      const batch = buffered.splice(0, buffered.length).toSorted((a, b) => compareIntentEnvelope(a.envelope, b.envelope));
      let consumed = 0;
      for (const entry of batch) {
        if (entry.expiresAtTick < tick) continue;
        if (tryStart(entry.envelope)) {
          consumed += 1;
        } else {
          buffered.push(entry);
        }
      }
      return consumed;
    },
    drainDue(tick: SimTick, visit: (envelope: IntentEnvelope) => void): number {
      if (items.length === 0) return 0;
      sortEnvelopesInPlace(items);
      let dueCount = 0;
      try {
        while (dueCount < items.length) {
          const item = items[dueCount];
          if (item === undefined || item.tick > tick) break;
          dueCount += 1;
          visit(item);
        }
      } finally {
        if (dueCount > 0) compactHead(items, dueCount);
      }
      return dueCount;
    },
    clear(): void {
      items.length = 0;
      buffered.length = 0;
    },
    hashState(h: number, scratch: DataView): number {
      let acc = possession.hashState(h);
      const sorted = items.toSorted(compareIntentEnvelope);
      acc = fnvMixU32(acc, sorted.length);
      for (const env of sorted) acc = hashEnvelope(acc, env, scratch);
      const sortedBuf = buffered.toSorted((a, b) => compareIntentEnvelope(a.envelope, b.envelope));
      acc = fnvMixU32(acc, sortedBuf.length);
      for (const b of sortedBuf) {
        acc = fnvMixU53(hashEnvelope(acc, b.envelope, scratch), b.expiresAtTick);
      }
      return acc;
    },
  };
}
