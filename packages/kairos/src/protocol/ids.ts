// kairos/protocol/ids — Branded IDs (zero `as`, zero `any`, zero `!`) and `lit`.

export const lit = <const T>(value: T): T => value;

declare const EntityIdBrand: unique symbol;
export type EntityId = number & { readonly [EntityIdBrand]: "EntityId" };

declare const SimTickBrand: unique symbol;
export type SimTick = number & { readonly [SimTickBrand]: "SimTick" };

declare const SocketIdBrand: unique symbol;
export type SocketId = string & { readonly [SocketIdBrand]: "SocketId" };

declare const ControllerIdBrand: unique symbol;
export type ControllerId = number & { readonly [ControllerIdBrand]: "ControllerId" };

declare const SeqNoBrand: unique symbol;
export type SeqNo = number & { readonly [SeqNoBrand]: "SeqNo" };

declare const StateHashBrand: unique symbol;
export type StateHash = number & { readonly [StateHashBrand]: "StateHash" };

const MAX_U32 = 0xffff_ffff;

function isU32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_U32;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

export function isEntityId(value: number): value is EntityId {
  return isU32(value);
}

export function entityId(value: number): EntityId {
  const normalized = normalizeZero(value);
  if (!isEntityId(normalized)) {
    throw new RangeError(`Invalid EntityId: ${String(value)}`);
  }
  return normalized;
}

export function isSimTick(value: number): value is SimTick {
  return Number.isSafeInteger(value) && value >= 0;
}

export function simTick(value: number): SimTick {
  const normalized = normalizeZero(value);
  if (!isSimTick(normalized)) {
    throw new RangeError(`Invalid SimTick: ${String(value)}`);
  }
  return normalized;
}

export function nextTick(tick: SimTick, delta = 1): SimTick {
  if (!Number.isSafeInteger(delta) || delta < 0) {
    throw new RangeError(`Invalid tick delta: ${String(delta)}`);
  }
  return simTick(tick + delta);
}

export function isSocketId(value: string): value is SocketId {
  return value.trim().length > 0 && value === value.trim();
}

export function socketId(value: string): SocketId {
  if (!isSocketId(value)) {
    throw new RangeError(`Invalid SocketId: "${value}"`);
  }
  return value;
}

export function isControllerId(value: number): value is ControllerId {
  return isU32(value);
}

export function controllerId(value: number): ControllerId {
  const normalized = normalizeZero(value);
  if (!isControllerId(normalized)) {
    throw new RangeError(`Invalid ControllerId: ${String(value)}`);
  }
  return normalized;
}

export function isSeqNo(value: number): value is SeqNo {
  return isU32(value);
}

export function seqNo(value: number): SeqNo {
  const normalized = normalizeZero(value);
  if (!isSeqNo(normalized)) {
    throw new RangeError(`Invalid SeqNo: ${String(value)}`);
  }
  return normalized;
}

export function isStateHash(value: number): value is StateHash {
  return isU32(value);
}

export function stateHash(value: number): StateHash {
  const normalized = normalizeZero(value);
  if (!isStateHash(normalized)) {
    throw new RangeError(`Invalid StateHash: ${String(value)}`);
  }
  return normalized;
}
