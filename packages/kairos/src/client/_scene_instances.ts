// Internal Stage crowd-instancing manager (`VisualAsset.instances?: number` over `makeInstances`) + shared actor resolution/validation helpers.

import { Matrix4, Quaternion, Vector3, type AnimationClip, type Object3D, type Scene } from "three/webgpu";
import type { EntityId } from "../protocol/ids.ts";
import type { Vec3 } from "../protocol/volume.ts";
import type { World } from "../sim/world.ts";
import { makeFlashState, type FlashSpec, type FlashState, type StageClipSpec } from "./_scene_anim.ts";
import type { FxClock } from "./fx-clock.ts";
import { makeInstances, type InstancesPool } from "./instances.ts";

export interface InstancedAssetConfig {
  readonly assetIndex: number;
  readonly assetId: string;
  readonly capacity: number;
  readonly shadows: boolean;
}

export interface StageActor {
  readonly id: EntityId;
  /** 1-based index into `StageOptions.assets` OR string `VisualAsset.id` (`0` hides/drops; invalid index or unknown id throws `RangeError`). */
  readonly asset: number | string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly clip?: StageClipSpec;
  /** Optional socket attachment (`parent` entity + 0-based `socket` index on parent's `VisualAsset.sockets`). */
  readonly attach?: { readonly parent: EntityId; readonly socket: number };
  /** Per-actor albedo tint hex (applied on `VisualAsset.instances` / `makeInstances`; resets to `0xffffff` when omitted). */
  readonly tint?: number;
}

export interface ResolvedStageItem {
  readonly id: EntityId;
  readonly assetIndex: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly clipSpec: StageClipSpec | undefined;
  readonly attach: { readonly parent: EntityId; readonly socket: number } | undefined;
  readonly tint: number | undefined;
}

export function resolveAssetRef(
  ref: number | string,
  assetCount: number,
  assetIndexById: ReadonlyMap<string, number>,
): number {
  if (typeof ref === "string") {
    const idx = assetIndexById.get(ref);
    if (idx === undefined) {
      throw new RangeError(`Unknown Stage asset id "${ref}". Available assets: [${Array.from(assetIndexById.keys()).join(", ")}]`);
    }
    return idx;
  }
  if (ref === 0) return 0;
  if (!Number.isInteger(ref) || ref < 0 || ref > assetCount) {
    throw new RangeError(`Invalid Stage asset index ${String(ref)} (expected 0..${String(assetCount)})`);
  }
  return ref;
}

export function assertValidStageAttachments(
  items: ReadonlyArray<ResolvedStageItem>,
  isInstanced: (assetIndex: number) => boolean,
): void {
  const parentByChild = new Map<EntityId, EntityId>();
  for (const it of items) {
    if (it.attach === undefined) continue;
    if (isInstanced(it.assetIndex)) {
      throw new RangeError(`Instanced Stage entity ${String(it.id)} cannot attach to a socket`);
    }
    if (it.attach.parent === it.id) {
      throw new RangeError(`Stage entity ${String(it.id)} cannot attach to itself`);
    }
    parentByChild.set(it.id, it.attach.parent);
  }
  for (const start of parentByChild.keys()) {
    const seen = new Set<EntityId>([start]);
    let cur = parentByChild.get(start);
    while (cur !== undefined) {
      if (seen.has(cur)) throw new RangeError(`Stage attachment cycle detected involving entity ${String(cur)}`);
      seen.add(cur);
      cur = parentByChild.get(cur);
    }
  }
}

export function prepareStageActors(
  actors: ReadonlyArray<StageActor>,
  assetCount: number,
  assetIndexById: ReadonlyMap<string, number>,
  isInstanced: (assetIndex: number) => boolean,
): { readonly items: ReadonlyArray<ResolvedStageItem>; readonly desiredAssets: ReadonlyMap<EntityId, number> } {
  const seenIds = new Set<EntityId>();
  const desiredAssets = new Map<EntityId, number>();
  const items: ResolvedStageItem[] = [];
  for (const actor of actors) {
    if (seenIds.has(actor.id)) throw new RangeError(`Duplicate actor id ${String(actor.id)} in Stage.projectActors()`);
    seenIds.add(actor.id);
    const assetIndex = resolveAssetRef(actor.asset, assetCount, assetIndexById);
    if (assetIndex === 0) continue;
    desiredAssets.set(actor.id, assetIndex);
    items.push({
      id: actor.id,
      assetIndex,
      x: actor.x,
      y: actor.y,
      z: actor.z,
      yaw: actor.yaw,
      clipSpec: actor.clip,
      attach: actor.attach,
      tint: actor.tint,
    });
  }
  assertValidStageAttachments(items, isInstanced);
  return { items, desiredAssets };
}

interface InstancedEntityState {
  readonly entity: EntityId;
  readonly assetIndex: number;
  slot: number;
  readonly prev: { x: number; y: number; z: number; yaw: number };
  readonly curr: { x: number; y: number; z: number; yaw: number };
  clip: string | undefined;
  clipTime: number;
  clipLoop: boolean;
  playGen: number | undefined;
  flash: FlashState | undefined;
  flashHex: number;
}

export interface StageInstancedCrowd {
  isInstanced(assetIndex: number): boolean;
  bindAssetModel(assetIndex: number, model: Object3D, clips?: ReadonlyArray<AnimationClip>): void;
  setLoadError(assetIndex: number, error: unknown): void;
  capture(world: World, cols: { readonly x: ReturnType<World["read"]>; readonly y: ReturnType<World["read"]>; readonly z: ReturnType<World["read"]>; readonly yaw: ReturnType<World["read"]> }): void;
  captureLast(): void;
  syncEntity(args: {
    readonly id: EntityId;
    readonly assetIndex: number;
    readonly pose: { readonly x: number; readonly y: number; readonly z: number; readonly yaw: number };
    readonly alpha: number;
    readonly dt: number;
    readonly clipSpec: StageClipSpec | undefined;
    readonly origin: Vec3 | undefined;
    readonly tint?: number;
  }): void;
  pruneOrChanged(desiredAssets: ReadonlyMap<EntityId, number>): void;
  drop(id: EntityId): void;
  flushAll(): void;
  triggerFlash(entity: EntityId, spec: FlashSpec): boolean;
  stepPresentation(fxClock: FxClock): void;
  readonly size: number;
  clear(): void;
  dispose(): void;
}

const lerpYaw = (a: number, b: number, t: number): number => a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * t;
const Y_AXIS = new Vector3(0, 1, 0);
const UNIT_SCALE = new Vector3(1, 1, 1);

function applyClipProgress(ent: InstancedEntityState, spec: StageClipSpec | undefined, dt: number): void {
  if (spec === undefined) { ent.clipTime += dt; return; }
  if (typeof spec === "string") {
    if (ent.clip !== spec) { ent.clip = spec; ent.clipTime = 0; }
    else ent.clipTime += dt;
    ent.clipLoop = true;
    return;
  }
  const restart = spec.play !== undefined && spec.play !== ent.playGen;
  if (ent.clip !== spec.clip || restart) {
    ent.clip = spec.clip;
    ent.clipTime = spec.atSec ?? 0;
    ent.playGen = spec.play;
  } else if (spec.atSec !== undefined) {
    ent.clipTime = spec.atSec;
  } else {
    ent.clipTime += dt;
  }
  ent.clipLoop = spec.loop !== false;
}

export function makeStageInstancedCrowd(scene: Scene, configs: ReadonlyArray<InstancedAssetConfig>): StageInstancedCrowd {
  const cfgByAsset = new Map<number, InstancedAssetConfig>(configs.map((c) => [c.assetIndex, c]));
  const pools = new Map<number, InstancesPool>();
  const loadErrors = new Map<number, unknown>();
  const entities = new Map<EntityId, InstancedEntityState>();
  const tmpMat = new Matrix4();
  const tmpPos = new Vector3();
  const tmpQuat = new Quaternion();

  function dropEntity(id: EntityId, ent: InstancedEntityState): void {
    if (ent.slot >= 0) pools.get(ent.assetIndex)?.release(ent.slot);
    entities.delete(id);
  }

  function ensureEntityState(
    id: EntityId,
    assetIndex: number,
    pose: { readonly x: number; readonly y: number; readonly z: number; readonly yaw: number },
  ): InstancedEntityState {
    const existing = entities.get(id);
    if (existing !== undefined && existing.assetIndex === assetIndex) return existing;
    if (existing !== undefined) dropEntity(id, existing);
    const created: InstancedEntityState = {
      entity: id, assetIndex, slot: -1,
      prev: { x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw },
      curr: { x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw },
      clip: undefined, clipTime: 0, clipLoop: true, playGen: undefined,
      flash: undefined, flashHex: 0xffffff,
    };
    entities.set(id, created);
    return created;
  }

  function acquireSlotOrThrow(id: EntityId, ent: InstancedEntityState, pool: InstancesPool, assetIndex: number): number {
    if (ent.slot >= 0) return ent.slot;
    const acquired = pool.acquire();
    if (acquired < 0) {
      dropEntity(id, ent);
      const cfg = cfgByAsset.get(assetIndex);
      throw new RangeError(`Stage instanced asset "${cfg?.assetId ?? String(assetIndex)}" exceeded capacity (${String(cfg?.capacity ?? pool.capacity)})`);
    }
    ent.slot = acquired;
    return acquired;
  }

  return {
    isInstanced: (assetIndex) => cfgByAsset.has(assetIndex),
    bindAssetModel(assetIndex, model, clips): void {
      const cfg = cfgByAsset.get(assetIndex);
      if (cfg === undefined || pools.has(assetIndex)) return;
      const pool = makeInstances({
        model,
        parent: scene,
        capacity: cfg.capacity,
        ...(clips === undefined ? {} : { clips }),
        castShadow: cfg.shadows,
        receiveShadow: cfg.shadows,
      });
      pools.set(assetIndex, pool);
    },
    setLoadError(assetIndex, error): void {
      loadErrors.set(assetIndex, error);
    },
    capture(world, cols): void {
      for (const [id, ent] of entities) {
        const s = world.slotOf(id);
        if (s === undefined) continue;
        ent.prev.x = cols.x.get(s);
        ent.prev.y = cols.y.get(s);
        ent.prev.z = cols.z.get(s);
        ent.prev.yaw = cols.yaw.get(s);
      }
    },
    captureLast(): void {
      for (const ent of entities.values()) {
        ent.prev.x = ent.curr.x;
        ent.prev.y = ent.curr.y;
        ent.prev.z = ent.curr.z;
        ent.prev.yaw = ent.curr.yaw;
      }
    },
    syncEntity({ id, assetIndex, pose, alpha, dt, clipSpec, origin, tint }): void {
      const err = loadErrors.get(assetIndex);
      if (err !== undefined) { loadErrors.delete(assetIndex); throw err; }
      const ent = ensureEntityState(id, assetIndex, pose);
      ent.curr.x = pose.x; ent.curr.y = pose.y; ent.curr.z = pose.z; ent.curr.yaw = pose.yaw;
      applyClipProgress(ent, clipSpec, dt);
      const pool = pools.get(assetIndex);
      if (pool === undefined) return;
      const slot = acquireSlotOrThrow(id, ent, pool, assetIndex);
      const ix = ent.prev.x + (pose.x - ent.prev.x) * alpha - (origin?.x ?? 0);
      const iy = ent.prev.y + (pose.y - ent.prev.y) * alpha - (origin?.y ?? 0);
      const iz = ent.prev.z + (pose.z - ent.prev.z) * alpha - (origin?.z ?? 0);
      tmpMat.compose(tmpPos.set(ix, iy, iz), tmpQuat.setFromAxisAngle(Y_AXIS, lerpYaw(ent.prev.yaw, pose.yaw, alpha)), UNIT_SCALE);
      pool.set(slot, {
        matrix: tmpMat,
        tint: tint ?? 0xffffff,
        ...(ent.clip === undefined ? {} : { clip: ent.clip, time: ent.clipTime, loop: ent.clipLoop }),
        ...(ent.flash === undefined ? {} : { flash: { color: ent.flashHex, intensity: ent.flash.intensity } }),
      });
    },
    pruneOrChanged(desiredAssets): void {
      for (const [id, ent] of Array.from(entities)) {
        const nextAsset = desiredAssets.get(id);
        if (nextAsset === undefined || nextAsset !== ent.assetIndex || !cfgByAsset.has(nextAsset)) {
          dropEntity(id, ent);
        }
      }
    },
    drop(id): void {
      const ent = entities.get(id);
      if (ent !== undefined) dropEntity(id, ent);
    },
    flushAll(): void {
      for (const pool of pools.values()) pool.flush();
    },
    triggerFlash(entity, spec): boolean {
      const ent = entities.get(entity);
      if (ent === undefined) return false;
      ent.flash = makeFlashState(spec);
      ent.flashHex = spec.color;
      if (ent.slot >= 0) {
        pools.get(ent.assetIndex)?.set(ent.slot, { flash: { color: spec.color, intensity: ent.flash.intensity } });
      }
      return true;
    },
    stepPresentation(fxClock): void {
      let dirty = false;
      for (const ent of entities.values()) {
        if (ent.flash === undefined) continue;
        const dt = fxClock.entityDt(ent.entity);
        if (dt <= 0) continue;
        ent.flash.intensity *= Math.exp(-ent.flash.decay * dt);
        const done = ent.flash.intensity < 1e-3;
        if (done) ent.flash = undefined;
        if (ent.slot >= 0) {
          pools.get(ent.assetIndex)?.set(ent.slot, { flash: { color: ent.flashHex, intensity: done ? 0 : (ent.flash?.intensity ?? 0) } });
          dirty = true;
        }
      }
      if (dirty) {
        for (const pool of pools.values()) pool.flush();
      }
    },
    get size(): number { return entities.size; },
    clear(): void {
      for (const [id, ent] of Array.from(entities)) dropEntity(id, ent);
      for (const pool of pools.values()) pool.flush();
    },
    dispose(): void {
      entities.clear();
      for (const pool of pools.values()) pool.dispose();
      pools.clear();
    },
  };
}
