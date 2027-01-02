// kairos/client-2d/stage — PixiJS v8 2D Stage (`makeStage`: `isRenderGroup: true` world + parallax layers, sprite/sheet projection,
// pooled overlay flash, pooled BitmapText floaters, Culler, `.cues` for `makePresenter`), `makeCamera` (+ `.cues`), and `makeRgbaTexture`.

import { BitmapText, BufferImageSource, Container, Culler, Sprite, Texture } from "pixi.js";
import type { CueContext } from "../client/cues.ts";
import { entityId, type EntityId } from "../protocol/ids.ts";
import { Transform, Visual } from "../protocol/columns.ts";
import type { World } from "../sim/world.ts";
import { createStageAssetRegistry, type SpriteSource } from "./_stage_assets.ts";
import type { PixiRenderer } from "./renderer.ts";

export type { SpriteSource };

/** Creates a PixiJS v8 Texture from raw straight-alpha RGBA8 bytes (CPU-premultiplied by default so WebGPU Dawn & WebGL match 1:1!). */
export function makeRgbaTexture(
  rgba: Uint8Array,
  width: number,
  height: number,
  opts?: { readonly scaleMode?: "nearest" | "linear"; readonly premultiply?: boolean },
): Texture {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`Invalid 2D texture dimensions: ${String(width)}x${String(height)}`);
  }
  const expected = width * height * 4;
  if (rgba.byteLength !== expected) {
    throw new RangeError(`RGBA buffer byteLength (${String(rgba.byteLength)}) must equal width*height*4 (${String(expected)})`);
  }
  const premul = opts?.premultiply !== false;
  const resource = premul ? (() => {
    const out = new Uint8Array(expected);
    for (let i = 0; i < expected; i += 4) {
      const a = rgba[i + 3] ?? 0;
      const f = a / 255;
      out[i] = Math.round((rgba[i] ?? 0) * f);
      out[i + 1] = Math.round((rgba[i + 1] ?? 0) * f);
      out[i + 2] = Math.round((rgba[i + 2] ?? 0) * f);
      out[i + 3] = a;
    }
    return out;
  })() : rgba;
  const source = new BufferImageSource({
    resource,
    width,
    height,
    format: "rgba8unorm",
    alphaMode: premul ? "premultiplied-alpha" : "no-premultiply-alpha",
    scaleMode: opts?.scaleMode ?? "linear",
    autoGenerateMipmaps: false,
  });
  return new Texture({ source });
}

export interface Vec2Like {
  readonly x: number;
  readonly y: number;
}

export interface RoomBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export interface CameraOptions {
  readonly deadzone?: readonly [w: number, h: number];
  readonly lookAhead?: number;
  readonly zoom?: readonly [min: number, max: number];
  readonly initialZoom?: number;
  readonly smoothing?: number;
  readonly bounds?: RoomBounds;
}

export interface CameraPose2d {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  readonly shakeX: number;
  readonly shakeY: number;
}

export interface CameraShakeSpec {
  readonly dirX: number;
  readonly dirY: number;
  readonly amplitude: number;
  readonly decay?: number;
}

export interface CameraShakeCueSpec extends CameraShakeSpec {
  readonly onlyFocus?: boolean;
}

export interface Camera2dCues {
  readonly cameraShake: (spec: CameraShakeCueSpec, ctx: CueContext) => void;
}

export interface Camera2d {
  readonly pose: CameraPose2d;
  readonly cues: Camera2dCues;
  setBounds(bounds: RoomBounds | undefined): void;
  setZoom(zoom: number): void;
  pan(dxWorld: number, dyWorld: number, viewport?: readonly [w: number, h: number]): CameraPose2d;
  zoomAt(nextZoom: number, screenPos: Vec2Like, viewport: readonly [w: number, h: number]): CameraPose2d;
  shake(spec: CameraShakeSpec): void;
  step(target: Vec2Like, viewport: readonly [w: number, h: number], dtSec: number, velocity?: Vec2Like): CameraPose2d;
}

const assertFinite2d = (v: number, label: string): void => {
  if (!Number.isFinite(v)) throw new RangeError(`Non-finite 2D ${label}: ${String(v)}`);
};

function clampToBounds(x: number, y: number, zoom: number, viewport: readonly [number, number], b: RoomBounds | undefined): { readonly x: number; readonly y: number } {
  if (b === undefined) return { x, y };
  const halfW = viewport[0] / (2 * Math.max(0.01, zoom));
  const halfH = viewport[1] / (2 * Math.max(0.01, zoom));
  const cx = b.maxX - b.minX <= halfW * 2 ? (b.minX + b.maxX) * 0.5 : Math.max(b.minX + halfW, Math.min(b.maxX - halfW, x));
  const cy = b.maxY - b.minY <= halfH * 2 ? (b.minY + b.maxY) * 0.5 : Math.max(b.minY + halfH, Math.min(b.maxY - halfH, y));
  return { x: cx, y: cy };
}

/** Pure 2D camera (zero Pixi runtime calls): deadzone, look-ahead, dynamic zoom, room bounds, directional shake & `.cues`. */
export function makeCamera(options: CameraOptions = {}): Camera2d {
  const dzW = Math.max(0, options.deadzone?.[0] ?? 0);
  const dzH = Math.max(0, options.deadzone?.[1] ?? 0);
  const lookAhead = options.lookAhead ?? 0;
  const minZoom = Math.max(0.05, options.zoom?.[0] ?? 0.5);
  const maxZoom = Math.max(minZoom, options.zoom?.[1] ?? 3);
  const smooth = Math.max(0.1, options.smoothing ?? 10);

  let x = 0;
  let y = 0;
  let zoom = Math.max(minZoom, Math.min(maxZoom, options.initialZoom ?? 1));
  let targetZoom = zoom;
  let shakeX = 0;
  let shakeY = 0;
  let shakeAmp = 0;
  let shakeDx = 1;
  let shakeDy = 0;
  let shakeDecay = 14;
  let shakePhase = 0;
  let bounds: RoomBounds | undefined = options.bounds;
  let seeded = false;

  function shake(spec: CameraShakeSpec): void {
    assertFinite2d(spec.amplitude, "shake amplitude");
    const len = Math.hypot(spec.dirX, spec.dirY);
    shakeDx = len > 1e-6 ? spec.dirX / len : 1;
    shakeDy = len > 1e-6 ? spec.dirY / len : 0;
    shakeAmp = Math.max(shakeAmp, Math.abs(spec.amplitude));
    shakeDecay = Math.max(1, spec.decay ?? 14);
    shakePhase = 0;
  }

  return {
    get pose(): CameraPose2d { return { x, y, zoom, shakeX, shakeY }; },
    cues: {
      cameraShake(spec, ctx): void {
        if (spec.onlyFocus === true && !ctx.focused) return;
        shake(spec);
      },
    },
    setBounds(next): void { bounds = next; },
    setZoom(next): void {
      assertFinite2d(next, "camera zoom");
      targetZoom = Math.max(minZoom, Math.min(maxZoom, next));
    },
    pan(dxWorld, dyWorld, viewport): CameraPose2d {
      assertFinite2d(dxWorld, "pan.dx");
      assertFinite2d(dyWorld, "pan.dy");
      seeded = true;
      const nx = x + dxWorld;
      const ny = y + dyWorld;
      const c = viewport !== undefined ? clampToBounds(nx, ny, zoom, viewport, bounds) : { x: nx, y: ny };
      x = c.x; y = c.y;
      return this.pose;
    },
    zoomAt(nextZoom, screenPos, viewport): CameraPose2d {
      assertFinite2d(nextZoom, "zoomAt.zoom");
      assertFinite2d(screenPos.x, "zoomAt.x");
      assertFinite2d(screenPos.y, "zoomAt.y");
      seeded = true;
      const clampedZ = Math.max(minZoom, Math.min(maxZoom, nextZoom));
      const dxScreen = screenPos.x - viewport[0] * 0.5;
      const dyScreen = screenPos.y - viewport[1] * 0.5;
      const worldX = x + dxScreen / zoom;
      const worldY = y + dyScreen / zoom;
      zoom = clampedZ;
      targetZoom = clampedZ;
      const c = clampToBounds(worldX - dxScreen / clampedZ, worldY - dyScreen / clampedZ, clampedZ, viewport, bounds);
      x = c.x; y = c.y;
      return this.pose;
    },
    shake,
    step(target, viewport, dtSec, velocity): CameraPose2d {
      const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
      const aimX = target.x + (velocity?.x ?? 0) * lookAhead;
      const aimY = target.y + (velocity?.y ?? 0) * lookAhead;
      if (!seeded) {
        seeded = true;
        const c = clampToBounds(aimX, aimY, zoom, viewport, bounds);
        x = c.x; y = c.y;
      } else {
        const dx = aimX - x;
        const dy = aimY - y;
        const desiredX = Math.abs(dx) > dzW * 0.5 ? aimX - Math.sign(dx) * dzW * 0.5 : x;
        const desiredY = Math.abs(dy) > dzH * 0.5 ? aimY - Math.sign(dy) * dzH * 0.5 : y;
        const k = 1 - Math.exp(-smooth * dt);
        zoom += (targetZoom - zoom) * k;
        const c = clampToBounds(x + (desiredX - x) * k, y + (desiredY - y) * k, zoom, viewport, bounds);
        x = c.x; y = c.y;
      }
      if (shakeAmp > 0.05) {
        shakePhase += dt * 52;
        const osc = Math.cos(shakePhase);
        shakeX = shakeDx * shakeAmp * osc;
        shakeY = shakeDy * shakeAmp * osc;
        shakeAmp *= Math.exp(-shakeDecay * dt);
      } else {
        shakeAmp = 0; shakeX = 0; shakeY = 0;
      }
      return this.pose;
    },
  };
}

export interface SpriteAsset {
  readonly id: string;
  /** Texture (borrowed), URL loaded via `Assets.load` / `options.load` (borrowed), or lazy builder `() => Texture` (transfers ownership of Texture & TextureSource to Stage for clean disposal!). */
  readonly texture: SpriteSource;
  /** Optional animation frames (array of `SpriteSource` or lazy builder transferring ownership to Stage). */
  readonly frames?: ReadonlyArray<SpriteSource> | (() => ReadonlyArray<Texture>);
  readonly flashTexture?: SpriteSource;
  readonly anchor?: readonly [x: number, y: number];
  readonly scale?: number;
  readonly layer?: string;
}

export interface ParallaxLayerSpec {
  readonly id: string;
  readonly parallax: number;
}

export interface FlashOptions {
  readonly color?: number;
  readonly durationSec?: number;
  readonly alpha?: number;
}

export interface FloaterOptions {
  readonly color?: number;
  readonly vy?: number;
  readonly life?: number;
  readonly fontSize?: number;
}

export interface Stage2dFlashCueSpec extends FlashOptions {
  readonly on: "source" | "target";
}

export interface Stage2dFloaterCueSpec extends FloaterOptions {
  readonly text: string;
}

export interface Stage2dCues {
  readonly flash: (spec: Stage2dFlashCueSpec, ctx: CueContext) => void;
  readonly floater: (spec: Stage2dFloaterCueSpec, ctx: CueContext) => void;
}

export interface Stage2dOptions {
  readonly root: Container;
  readonly assets: ReadonlyArray<SpriteAsset>;
  /** World-to-screen mapping: `"xz"` (top-down: x -> x, z -> y) or `"xy"` (side view: x -> x, y up -> screen -y). */
  readonly plane: "xz" | "xy";
  readonly pixelsPerMeter: number;
  readonly layers?: ReadonlyArray<ParallaxLayerSpec>;
  /** Optional pooled BitmapText floaters (preinstalled BitmapFont name — zero per-frame canvas allocations). */
  readonly floaters?: { readonly font: string; readonly capacity?: number; readonly fontSize?: number };
  readonly frameOf?: (world: World, entity: EntityId) => number | undefined;
  /** Optional custom async URL loader (defaults to PixiJS `Assets.load<Texture>`). */
  readonly load?: (url: string) => Promise<Texture>;
  readonly onLoadError?: (url: string, error: unknown) => void;
}

export interface Stage2dActor {
  readonly id: EntityId;
  /** 1-based index into `Stage2dOptions.assets` OR string `SpriteAsset.id` (`0` hides/drops; invalid index or unknown id throws `RangeError`). */
  readonly asset: number | string;
  readonly x: number;
  readonly y: number;
  /** World Z coordinate used when `plane === "xz"` (defaults to `0`). */
  readonly z?: number;
  /** Sprite rotation in radians (defaults to `0`). */
  readonly yaw?: number;
  /** Optional animation frame index when `SpriteAsset.frames` is defined. */
  readonly frame?: number;
  /** Optional per-actor tint hex color (restored after hit-flash expires; omitted resets to `0xffffff`). */
  readonly tint?: number;
  /** Optional scale multiplier composed with `SpriteAsset.scale` (`(asset.scale ?? 1) * (actor.scale ?? 1)`). */
  readonly scale?: number;
}

export interface Stage2d {
  readonly worldLayer: Container;
  readonly cues: Stage2dCues;
  readonly size: number;
  bind(world: World): void;
  /** Resolves all declarative SpriteAssets and (when `renderer` is passed) uploads their TextureSources to the GPU via `texture.initSource` (note: Pixi GC may evict textures unused for 60s). */
  warm(renderer?: PixiRenderer): Promise<void>;
  capture(): void;
  project(alpha: number): void;
  /** Projects an explicit list of 2D actors without requiring a `World` (thin-client mode; unbinds any previously bound World). */
  projectActors(actors: ReadonlyArray<Stage2dActor>, alpha?: number): void;
  applyCamera(pose: CameraPose2d, viewport: readonly [w: number, h: number]): void;
  layer(id: string): Container | undefined;
  sprite(entity: EntityId): Sprite | undefined;
  flash(entity: EntityId, opts?: FlashOptions): void;
  floater(worldX: number, worldY: number, text: string, opts?: FloaterOptions): void;
  stepPresentation(dtSec: number): void;
  cull(view: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): void;
  dispose(): void;
}

interface Stage2dEntry {
  readonly sprite: Sprite;
  readonly asset: SpriteAsset;
  readonly assetIndex: number;
  readonly prev: { x: number; y: number; rot: number; sx: number; sy: number };
  readonly curr: { x: number; y: number; rot: number; sx: number; sy: number };
  baseTint: number;
  flashOverlay: Sprite | undefined;
  flashRem: number;
  flashDur: number;
  flashAlpha: number;
}

interface FloaterSlot {
  readonly label: BitmapText;
  active: boolean;
  age: number;
  life: number;
  vy: number;
}

function lerpAngle(a: number, b: number, t: number): number {
  const diff = ((((b - a) + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
  return a + diff * t;
}

function makeLayerGroups(root: Container, specs: ReadonlyArray<ParallaxLayerSpec> | undefined) {
  const map = new Map<string, { readonly container: Container; readonly parallax: number }>();
  for (const l of specs ?? []) {
    const c = new Container({ isRenderGroup: true });
    c.label = l.id;
    root.addChild(c);
    map.set(l.id, { container: c, parallax: l.parallax });
  }
  const worldLayer = map.get("world")?.container ?? (() => {
    const c = new Container({ isRenderGroup: true });
    c.label = "world";
    root.addChild(c);
    map.set("world", { container: c, parallax: 1 });
    return c;
  })();
  return { map, worldLayer };
}

function makeFloaterPool(worldLayer: Container, cfg: Stage2dOptions["floaters"]): ReadonlyArray<FloaterSlot> {
  if (cfg === undefined) return [];
  const cap = Math.max(1, Math.floor(cfg.capacity ?? 32));
  const layer = new Container({ isRenderGroup: true });
  layer.label = "floaters";
  worldLayer.addChild(layer);
  return Array.from({ length: cap }, () => {
    const label = new BitmapText({ text: "", style: { fontFamily: cfg.font, fontSize: cfg.fontSize ?? 18 } });
    label.anchor.set(0.5);
    label.visible = false;
    layer.addChild(label);
    return { label, active: false, age: 0, life: 0.6, vy: -48 };
  });
}

export function makeStage(options: Stage2dOptions): Stage2d {
  if (!Number.isFinite(options.pixelsPerMeter) || options.pixelsPerMeter <= 0) {
    throw new RangeError(`Invalid pixelsPerMeter: ${String(options.pixelsPerMeter)}`);
  }
  const ppm = options.pixelsPerMeter;
  const registry = createStageAssetRegistry(options.assets, {
    ...(options.load === undefined ? {} : { load: options.load }),
    ...(options.onLoadError === undefined ? {} : { onLoadError: options.onLoadError }),
  });
  const assetIndexById = new Map<string, number>();
  for (let i = 0; i < options.assets.length; i += 1) {
    const a = options.assets[i];
    if (a !== undefined) assetIndexById.set(a.id, i + 1);
  }
  const { map: layers, worldLayer } = makeLayerGroups(options.root, options.layers);
  const floaters = makeFloaterPool(worldLayer, options.floaters);
  let floaterCursor = 0;
  const overlayPool: Sprite[] = [];
  const entries = new Map<EntityId, Stage2dEntry>();
  let worldRef: World | undefined;

  const toScreen = (wx: number, wy: number, wz: number): { readonly x: number; readonly y: number } =>
    options.plane === "xz" ? { x: wx * ppm, y: wz * ppm } : { x: wx * ppm, y: -wy * ppm };

  function recycleOverlay(entry: Stage2dEntry): void {
    if (entry.flashOverlay === undefined) return;
    entry.flashOverlay.visible = false;
    entry.flashOverlay.filters = null;
    entry.flashOverlay.texture = Texture.EMPTY;
    entry.flashOverlay.removeFromParent();
    overlayPool.push(entry.flashOverlay);
    entry.flashOverlay = undefined;
  }

  function removeEntry(id: EntityId, entry: Stage2dEntry): void {
    recycleOverlay(entry);
    entry.sprite.filters = null;
    entry.sprite.texture = Texture.EMPTY;
    entry.sprite.removeFromParent();
    entry.sprite.destroy();
    entries.delete(id);
  }

  function spawnEntry(id: EntityId, assetIdx: number): Stage2dEntry | undefined {
    const asset = options.assets[assetIdx - 1];
    if (asset === undefined) return undefined;
    const tex = registry.resolveMain(assetIdx) ?? Texture.EMPTY;
    const sprite = new Sprite(tex);
    sprite.anchor.set(asset.anchor?.[0] ?? 0.5, asset.anchor?.[1] ?? 0.5);
    const parent = (asset.layer !== undefined ? layers.get(asset.layer)?.container : undefined) ?? worldLayer;
    parent.addChild(sprite);
    const baseScale = asset.scale ?? 1;
    const entry: Stage2dEntry = {
      sprite, asset, assetIndex: assetIdx,
      prev: { x: 0, y: 0, rot: 0, sx: baseScale, sy: baseScale },
      curr: { x: 0, y: 0, rot: 0, sx: baseScale, sy: baseScale },
      baseTint: 0xffffff,
      flashOverlay: undefined, flashRem: 0, flashDur: 0.1, flashAlpha: 1,
    };
    entries.set(id, entry);
    return entry;
  }

  function syncOverlayTransform(entry: Stage2dEntry): void {
    const ov = entry.flashOverlay;
    if (ov === undefined) return;
    ov.position.copyFrom(entry.sprite.position);
    ov.rotation = entry.sprite.rotation;
    ov.scale.copyFrom(entry.sprite.scale);
    ov.anchor.set(entry.sprite.anchor.x, entry.sprite.anchor.y);
    ov.visible = entry.sprite.visible;
  }

  function syncSpriteTexture(entry: Stage2dEntry, frameIdx: number | undefined): void {
    if (frameIdx !== undefined && entry.asset.frames !== undefined) {
      const frameTex = registry.resolveFrame(entry.assetIndex, frameIdx);
      if (frameTex !== undefined) {
        if (entry.sprite.texture !== frameTex) entry.sprite.texture = frameTex;
        return;
      }
    }
    const mainTex = registry.resolveMain(entry.assetIndex);
    if (mainTex !== undefined && entry.sprite.texture !== mainTex) entry.sprite.texture = mainTex;
  }

  function syncSpritePose(
    entry: Stage2dEntry,
    pose: { readonly x: number; readonly y: number; readonly yaw: number; readonly scale: number; readonly frame: number | undefined; readonly tint: number; readonly isNew: boolean; readonly alpha: number },
  ): void {
    const sc = pose.scale;
    entry.curr.x = pose.x; entry.curr.y = pose.y; entry.curr.rot = pose.yaw; entry.curr.sx = sc; entry.curr.sy = sc;
    entry.baseTint = pose.tint;
    if (entry.flashRem <= 0 || entry.flashOverlay !== undefined) entry.sprite.tint = pose.tint;
    if (pose.isNew) {
      entry.prev.x = pose.x; entry.prev.y = pose.y; entry.prev.rot = pose.yaw; entry.prev.sx = sc; entry.prev.sy = sc;
      entry.sprite.position.set(pose.x, pose.y);
      entry.sprite.rotation = pose.yaw;
      entry.sprite.scale.set(sc);
    } else {
      entry.sprite.position.set(entry.prev.x + (pose.x - entry.prev.x) * pose.alpha, entry.prev.y + (pose.y - entry.prev.y) * pose.alpha);
      entry.sprite.rotation = lerpAngle(entry.prev.rot, pose.yaw, pose.alpha);
      entry.sprite.scale.set(entry.prev.sx + (sc - entry.prev.sx) * pose.alpha);
    }
    syncSpriteTexture(entry, pose.frame);
    syncOverlayTransform(entry);
  }

  function resolveAssetIndex2d(ref: number | string): number {
    if (typeof ref === "string") {
      const idx = assetIndexById.get(ref);
      if (idx === undefined) throw new RangeError(`Unknown SpriteAsset id "${ref}". Available assets: [${Array.from(assetIndexById.keys()).join(", ")}]`);
      return idx;
    }
    if (ref === 0) return 0;
    if (!Number.isInteger(ref) || ref < 0 || ref > options.assets.length) {
      throw new RangeError(`Invalid SpriteAsset index ${String(ref)} (expected 0..${String(options.assets.length)})`);
    }
    return ref;
  }

  function resolveActorBatch(actors: ReadonlyArray<Stage2dActor>): {
    readonly resolved: ReadonlyArray<{ readonly actor: Stage2dActor; readonly assetIdx: number }>;
    readonly desiredAssets: ReadonlyMap<EntityId, number>;
  } {
    const resolved: Array<{ readonly actor: Stage2dActor; readonly assetIdx: number }> = [];
    const desiredAssets = new Map<EntityId, number>();
    const seenIds = new Set<EntityId>();
    for (const actor of actors) {
      if (seenIds.has(actor.id)) throw new RangeError(`Duplicate actor id ${String(actor.id)} in Stage2d.projectActors()`);
      seenIds.add(actor.id);
      const assetIdx = resolveAssetIndex2d(actor.asset);
      if (assetIdx !== 0) {
        resolved.push({ actor, assetIdx });
        desiredAssets.set(actor.id, assetIdx);
      }
    }
    return { resolved, desiredAssets };
  }

  function clearAllEntries(): void {
    for (const [id, entry] of Array.from(entries)) removeEntry(id, entry);
    for (const slot of floaters) { slot.active = false; slot.label.visible = false; }
  }

  function flash(entity: EntityId, opts?: FlashOptions): void {
    const entry = entries.get(entity);
    if (entry === undefined) return;
    entry.flashDur = Math.max(0.01, opts?.durationSec ?? 0.08);
    entry.flashRem = entry.flashDur;
    entry.flashAlpha = Math.max(0, Math.min(1, opts?.alpha ?? 0.95));
    const col = opts?.color ?? 0xffffff;
    const flashTex = registry.resolveFlash(entry.assetIndex);
    if (flashTex !== undefined && entry.sprite.parent !== null) {
      const ov = entry.flashOverlay ?? overlayPool.pop() ?? new Sprite(flashTex);
      ov.texture = flashTex;
      ov.tint = col;
      ov.alpha = entry.flashAlpha;
      entry.flashOverlay = ov;
      syncOverlayTransform(entry);
      if (ov.parent !== entry.sprite.parent) entry.sprite.parent.addChild(ov);
    } else {
      entry.sprite.tint = col;
    }
  }

  function floater(worldX: number, worldY: number, text: string, opts?: FloaterOptions): void {
    if (floaters.length === 0) return;
    const slot = floaters[floaterCursor % floaters.length];
    floaterCursor = (floaterCursor + 1) % floaters.length;
    if (slot === undefined) return;
    slot.label.text = text;
    slot.label.tint = opts?.color ?? 0xffffff;
    slot.label.position.set(worldX * ppm, options.plane === "xz" ? worldY * ppm : -worldY * ppm);
    slot.label.alpha = 1;
    slot.label.visible = true;
    slot.active = true;
    slot.age = 0;
    slot.life = Math.max(0.05, opts?.life ?? 0.65);
    slot.vy = opts?.vy ?? -48;
  }

  return {
    worldLayer,
    cues: {
      flash(spec, ctx): void {
        const ent = spec.on === "source" ? ctx.source : ctx.target;
        if (ent !== 0) flash(ent, spec);
      },
      floater(spec, ctx): void {
        floater(ctx.point.x, options.plane === "xz" ? ctx.point.z : ctx.point.y, spec.text, spec);
      },
    },
    get size(): number { return entries.size; },
    bind(world: World): void {
      clearAllEntries();
      worldRef = world;
    },
    warm(renderer?: PixiRenderer): Promise<void> { return registry.warm(renderer); },
    capture(): void {
      const w = worldRef;
      if (w === undefined) {
        for (const entry of entries.values()) {
          entry.prev.x = entry.curr.x; entry.prev.y = entry.curr.y; entry.prev.rot = entry.curr.rot;
          entry.prev.sx = entry.curr.sx; entry.prev.sy = entry.curr.sy;
        }
        return;
      }
      const cx = w.read(Transform.fields.x); const cy = w.read(Transform.fields.y); const cz = w.read(Transform.fields.z);
      const cyaw = w.read(Transform.fields.yaw);
      for (const [id, entry] of entries) {
        const s = w.slotOf(id);
        if (s === undefined) continue;
        const p = toScreen(cx.get(s), cy.get(s), cz.get(s));
        const sc = entry.asset.scale ?? 1;
        entry.prev.x = p.x; entry.prev.y = p.y; entry.prev.rot = cyaw.get(s); entry.prev.sx = sc; entry.prev.sy = sc;
      }
    },
    project(alpha: number): void {
      const w = worldRef;
      if (w === undefined) return;
      const a = Math.max(0, Math.min(1, alpha));
      const cx = w.read(Transform.fields.x); const cy = w.read(Transform.fields.y); const cz = w.read(Transform.fields.z);
      const cyaw = w.read(Transform.fields.yaw); const ca = w.read(Visual.fields.asset);
      const q = w.query({ all: [Transform, Visual] });
      // Phase 1: validate ALL asset indices BEFORE mutating any existing stage entries!
      const resolved: Array<{ readonly id: EntityId; readonly slot: ReturnType<typeof q.slotAt>; readonly assetIdx: number }> = [];
      const desiredAssets = new Map<EntityId, number>();
      for (let i = 0; i < q.count; i += 1) {
        const s = q.slotAt(i);
        const assetIdx = resolveAssetIndex2d(ca.get(s));
        if (assetIdx === 0) continue;
        const id = entityId(q.entityAt(i));
        resolved.push({ id, slot: s, assetIdx });
        desiredAssets.set(id, assetIdx);
      }
      // Phase 2: prune missing or asset-changed entries cleanly!
      for (const [id, entry] of Array.from(entries)) {
        const nextIdx = desiredAssets.get(id);
        if (nextIdx === undefined || nextIdx !== entry.assetIndex) removeEntry(id, entry);
      }
      // Phase 3: spawn/sync poses!
      for (const { id, slot: s, assetIdx } of resolved) {
        const isNew = !entries.has(id);
        const entry = entries.get(id) ?? spawnEntry(id, assetIdx);
        if (entry === undefined) continue;
        const p = toScreen(cx.get(s), cy.get(s), cz.get(s));
        syncSpritePose(entry, {
          x: p.x, y: p.y, yaw: cyaw.get(s), scale: entry.asset.scale ?? 1,
          frame: options.frameOf?.(w, id), tint: 0xffffff, isNew, alpha: a,
        });
      }
    },
    projectActors(actors: ReadonlyArray<Stage2dActor>, alpha = 1): void {
      const { resolved, desiredAssets } = resolveActorBatch(actors);
      if (worldRef !== undefined) {
        worldRef = undefined;
        clearAllEntries();
      }
      const a = Math.max(0, Math.min(1, alpha));
      for (const [id, entry] of Array.from(entries)) {
        const nextIdx = desiredAssets.get(id);
        if (nextIdx === undefined || nextIdx !== entry.assetIndex) removeEntry(id, entry);
      }
      for (const { actor, assetIdx } of resolved) {
        const isNew = !entries.has(actor.id);
        const entry = entries.get(actor.id) ?? spawnEntry(actor.id, assetIdx);
        if (entry === undefined) continue;
        const p = toScreen(actor.x, actor.y, actor.z ?? 0);
        syncSpritePose(entry, {
          x: p.x, y: p.y, yaw: actor.yaw ?? 0,
          scale: (entry.asset.scale ?? 1) * (actor.scale ?? 1),
          frame: actor.frame, tint: actor.tint ?? 0xffffff, isNew, alpha: a,
        });
      }
    },
    applyCamera(pose: CameraPose2d, viewport: readonly [w: number, h: number]): void {
      const halfW = viewport[0] * 0.5;
      const halfH = viewport[1] * 0.5;
      const camX = pose.x + pose.shakeX;
      const camY = pose.y + pose.shakeY;
      for (const { container, parallax } of layers.values()) {
        container.scale.set(pose.zoom);
        container.position.set(halfW - camX * parallax * pose.zoom, halfH - camY * parallax * pose.zoom);
      }
    },
    layer: (id) => layers.get(id)?.container,
    sprite: (entity) => entries.get(entity)?.sprite,
    flash,
    floater,
    stepPresentation(dtSec: number): void {
      const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
      for (const entry of entries.values()) {
        if (entry.flashRem <= 0) continue;
        entry.flashRem = Math.max(0, entry.flashRem - dt);
        if (entry.flashRem === 0) {
          recycleOverlay(entry);
          entry.sprite.tint = entry.baseTint;
        } else if (entry.flashOverlay !== undefined) {
          entry.flashOverlay.alpha = (entry.flashRem / entry.flashDur) * entry.flashAlpha;
        }
      }
      for (const slot of floaters) {
        if (!slot.active) continue;
        slot.age += dt;
        if (slot.age >= slot.life) { slot.active = false; slot.label.visible = false; continue; }
        slot.label.y += slot.vy * dt;
        slot.label.alpha = Math.max(0, 1 - slot.age / slot.life);
      }
    },
    cull(view): void {
      Culler.shared.cull(options.root, view);
    },
    dispose(): void {
      for (const [id, entry] of Array.from(entries)) removeEntry(id, entry);
      for (const ov of overlayPool) {
        ov.filters = null;
        ov.texture = Texture.EMPTY;
        ov.removeFromParent();
        ov.destroy();
      }
      overlayPool.length = 0;
      for (const { container } of layers.values()) {
        container.filters = null;
        container.removeFromParent();
        container.destroy({ children: true });
      }
      layers.clear();
      registry.dispose();
    },
  };
}
