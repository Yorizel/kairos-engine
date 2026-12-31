// kairos/client-2d/stage — PixiJS v8 2D Stage (`isRenderGroup: true` world + parallax layers, sprite/sheet projection,
// pooled overlay flash, pooled BitmapText floaters, Culler) and pure 2D Camera (deadzone, look-ahead, zoom, room bounds, directional shake).

import { BitmapText, BufferImageSource, Container, Culler, Sprite, Texture, type Rectangle } from "pixi.js";

/** Creates a PixiJS v8 Texture from raw straight-alpha RGBA8 bytes (CPU-premultiplied by default so WebGPU Dawn & WebGL match 1:1!). */
export function makeRgbaTexture2d(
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
import { entityId, type EntityId } from "../protocol/ids.ts";
import { Transform, Visual } from "../sim/columns.ts";
import type { World } from "../sim/world.ts";

export interface Vec2Like {
  readonly x: number;
  readonly y: number;
}

export interface RoomBounds2d {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export interface Camera2dOptions {
  readonly deadzone?: readonly [w: number, h: number];
  readonly lookAhead?: number;
  readonly zoom?: readonly [min: number, max: number];
  readonly initialZoom?: number;
  readonly smoothing?: number;
  readonly bounds?: RoomBounds2d;
}

export interface Camera2dPose {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  readonly shakeX: number;
  readonly shakeY: number;
}

export interface Camera2dShake {
  readonly dirX: number;
  readonly dirY: number;
  readonly amplitude: number;
  readonly decay?: number;
}

export interface Camera2d {
  readonly pose: Camera2dPose;
  setBounds(bounds: RoomBounds2d | undefined): void;
  setZoom(zoom: number): void;
  /** Pans camera immediately in world units, clamped to room bounds when viewport is supplied. */
  pan(dxWorld: number, dyWorld: number, viewport?: readonly [w: number, h: number]): Camera2dPose;
  /** Zooms toward a screen-space cursor position keeping the world point beneath it stationary. */
  zoomAt(nextZoom: number, screenPos: Vec2Like, viewport: readonly [w: number, h: number]): Camera2dPose;
  /** Computes center & zoom to frame all given world targets with pixel/world margin inside viewport, clamped to zoom & bounds. */
  frameTargets(points: ReadonlyArray<Vec2Like>, viewport: readonly [w: number, h: number], margin?: number): { readonly target: Vec2Like; readonly zoom: number };
  shake(spec: Camera2dShake): void;
  step(target: Vec2Like, viewport: readonly [w: number, h: number], dtSec: number, velocity?: Vec2Like): Camera2dPose;
}

const assertFinite2d = (v: number, label: string): void => {
  if (!Number.isFinite(v)) throw new RangeError(`Non-finite 2D ${label}: ${String(v)}`);
};

function clampToBounds(x: number, y: number, zoom: number, viewport: readonly [number, number], b: RoomBounds2d | undefined): { readonly x: number; readonly y: number } {
  if (b === undefined) return { x, y };
  const halfW = viewport[0] / (2 * Math.max(0.01, zoom));
  const halfH = viewport[1] / (2 * Math.max(0.01, zoom));
  const cx = b.maxX - b.minX <= halfW * 2 ? (b.minX + b.maxX) * 0.5 : Math.max(b.minX + halfW, Math.min(b.maxX - halfW, x));
  const cy = b.maxY - b.minY <= halfH * 2 ? (b.minY + b.maxY) * 0.5 : Math.max(b.minY + halfH, Math.min(b.maxY - halfH, y));
  return { x: cx, y: cy };
}

/** Pure 2D camera (zero Pixi runtime calls): deadzone, look-ahead, dynamic zoom, room bounds & directional shake. */
export function makeCamera2d(options: Camera2dOptions = {}): Camera2d {
  const dzW = Math.max(0, options.deadzone?.[0] ?? 0);
  const dzH = Math.max(0, options.deadzone?.[1] ?? 0);
  const lookAhead = options.lookAhead ?? 0;
  const minZoom = Math.max(0.05, options.zoom?.[0] ?? 0.5);
  const maxZoom = Math.max(minZoom, options.zoom?.[1] ?? 3);
  const smooth = Math.max(0.1, options.smoothing ?? 10);

  const st: {
    x: number; y: number; zoom: number; targetZoom: number;
    shakeX: number; shakeY: number; shakeAmp: number; shakeDx: number; shakeDy: number; shakeDecay: number; shakePhase: number;
    bounds: RoomBounds2d | undefined; seeded: boolean;
  } = {
    x: 0, y: 0,
    zoom: Math.max(minZoom, Math.min(maxZoom, options.initialZoom ?? 1)),
    targetZoom: Math.max(minZoom, Math.min(maxZoom, options.initialZoom ?? 1)),
    shakeX: 0, shakeY: 0, shakeAmp: 0, shakeDx: 1, shakeDy: 0, shakeDecay: 14, shakePhase: 0,
    bounds: options.bounds,
    seeded: false,
  };

  return {
    get pose(): Camera2dPose { return { x: st.x, y: st.y, zoom: st.zoom, shakeX: st.shakeX, shakeY: st.shakeY }; },
    setBounds(bounds): void { st.bounds = bounds; },
    setZoom(zoom): void {
      assertFinite2d(zoom, "camera zoom");
      st.targetZoom = Math.max(minZoom, Math.min(maxZoom, zoom));
    },
    pan(dxWorld, dyWorld, viewport): Camera2dPose {
      assertFinite2d(dxWorld, "pan.dx");
      assertFinite2d(dyWorld, "pan.dy");
      st.seeded = true;
      const nx = st.x + dxWorld;
      const ny = st.y + dyWorld;
      const c = viewport !== undefined ? clampToBounds(nx, ny, st.zoom, viewport, st.bounds) : { x: nx, y: ny };
      st.x = c.x; st.y = c.y;
      return this.pose;
    },
    zoomAt(nextZoom, screenPos, viewport): Camera2dPose {
      assertFinite2d(nextZoom, "zoomAt.zoom");
      assertFinite2d(screenPos.x, "zoomAt.x");
      assertFinite2d(screenPos.y, "zoomAt.y");
      st.seeded = true;
      const clampedZ = Math.max(minZoom, Math.min(maxZoom, nextZoom));
      const dxScreen = screenPos.x - viewport[0] * 0.5;
      const dyScreen = screenPos.y - viewport[1] * 0.5;
      const worldX = st.x + dxScreen / st.zoom;
      const worldY = st.y + dyScreen / st.zoom;
      st.zoom = clampedZ;
      st.targetZoom = clampedZ;
      const c = clampToBounds(worldX - dxScreen / clampedZ, worldY - dyScreen / clampedZ, clampedZ, viewport, st.bounds);
      st.x = c.x; st.y = c.y;
      return this.pose;
    },
    frameTargets(points, viewport, margin = 96): { readonly target: Vec2Like; readonly zoom: number } {
      if (points.length === 0) return { target: { x: st.x, y: st.y }, zoom: st.targetZoom };
      const b = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
      for (const p of points) {
        if (p.x < b.minX) b.minX = p.x; if (p.x > b.maxX) b.maxX = p.x;
        if (p.y < b.minY) b.minY = p.y; if (p.y > b.maxY) b.maxY = p.y;
      }
      const spanW = Math.max(1, b.maxX - b.minX + margin * 2);
      const spanH = Math.max(1, b.maxY - b.minY + margin * 2);
      const z = Math.max(minZoom, Math.min(maxZoom, Math.min(viewport[0] / spanW, viewport[1] / spanH)));
      const center = clampToBounds((b.minX + b.maxX) * 0.5, (b.minY + b.maxY) * 0.5, z, viewport, st.bounds);
      st.targetZoom = z;
      return { target: center, zoom: z };
    },
    shake(spec): void {
      assertFinite2d(spec.amplitude, "shake amplitude");
      const len = Math.hypot(spec.dirX, spec.dirY);
      st.shakeDx = len > 1e-6 ? spec.dirX / len : 1;
      st.shakeDy = len > 1e-6 ? spec.dirY / len : 0;
      st.shakeAmp = Math.max(st.shakeAmp, Math.abs(spec.amplitude));
      st.shakeDecay = Math.max(1, spec.decay ?? 14);
      st.shakePhase = 0;
    },
    step(target, viewport, dtSec, velocity): Camera2dPose {
      const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
      const aimX = target.x + (velocity?.x ?? 0) * lookAhead;
      const aimY = target.y + (velocity?.y ?? 0) * lookAhead;
      if (!st.seeded) {
        st.seeded = true;
        const c = clampToBounds(aimX, aimY, st.zoom, viewport, st.bounds);
        st.x = c.x; st.y = c.y;
      } else {
        const dx = aimX - st.x;
        const dy = aimY - st.y;
        const desiredX = Math.abs(dx) > dzW * 0.5 ? aimX - Math.sign(dx) * dzW * 0.5 : st.x;
        const desiredY = Math.abs(dy) > dzH * 0.5 ? aimY - Math.sign(dy) * dzH * 0.5 : st.y;
        const k = 1 - Math.exp(-smooth * dt);
        st.zoom += (st.targetZoom - st.zoom) * k;
        const c = clampToBounds(st.x + (desiredX - st.x) * k, st.y + (desiredY - st.y) * k, st.zoom, viewport, st.bounds);
        st.x = c.x; st.y = c.y;
      }
      if (st.shakeAmp > 0.05) {
        st.shakePhase += dt * 52;
        const osc = Math.cos(st.shakePhase);
        st.shakeX = st.shakeDx * st.shakeAmp * osc;
        st.shakeY = st.shakeDy * st.shakeAmp * osc;
        st.shakeAmp *= Math.exp(-st.shakeDecay * dt);
      } else {
        st.shakeAmp = 0; st.shakeX = 0; st.shakeY = 0;
      }
      return this.pose;
    },
  };
}

export interface SpriteAsset2d {
  readonly id: string;
  readonly texture: Texture;
  readonly frames?: ReadonlyArray<Texture>;
  /** Optional baked white silhouette texture for pure additive/solid white flash without per-sprite filters. */
  readonly flashTexture?: Texture;
  readonly anchor?: readonly [x: number, y: number];
  readonly scale?: number;
  readonly layer?: string;
}

export interface ParallaxLayerSpec {
  readonly id: string;
  readonly parallax: number;
  readonly cullArea?: Rectangle;
}

export interface Flash2dOptions {
  readonly color?: number;
  readonly durationSec?: number;
  readonly alpha?: number;
}

export interface Floater2dOptions {
  readonly color?: number;
  readonly vy?: number;
  readonly life?: number;
  readonly fontSize?: number;
}

export interface Stage2dOptions {
  readonly root: Container;
  readonly assets: ReadonlyArray<SpriteAsset2d>;
  /** World-to-screen mapping: `"xz"` (top-down: x -> x, z -> y) or `"xy"` (side view: x -> x, y up -> screen -y). */
  readonly plane: "xz" | "xy";
  readonly pixelsPerMeter: number;
  readonly layers?: ReadonlyArray<ParallaxLayerSpec>;
  /** Optional pooled BitmapText floaters (preinstalled BitmapFont name — zero per-frame canvas allocations). */
  readonly floaters?: { readonly font: string; readonly capacity?: number; readonly fontSize?: number };
  readonly frameOf?: (world: World, entity: EntityId) => number | undefined;
}

export interface Stage2d {
  readonly worldLayer: Container;
  bind(world: World): void;
  capture(): void;
  project(alpha: number): void;
  applyCamera(pose: Camera2dPose, viewport: readonly [w: number, h: number]): void;
  layer(id: string): Container | undefined;
  sprite(entity: EntityId): Sprite | undefined;
  flash(entity: EntityId, opts?: Flash2dOptions): void;
  floater(worldX: number, worldY: number, text: string, opts?: Floater2dOptions): void;
  stepPresentation(dtSec: number): void;
  cull(view: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): void;
  dispose(): void;
}

interface Stage2dEntry {
  readonly sprite: Sprite;
  readonly asset: SpriteAsset2d;
  readonly assetIndex: number;
  readonly prev: { x: number; y: number; rot: number; sx: number; sy: number };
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
    if (l.cullArea !== undefined) { c.cullable = true; c.cullArea = l.cullArea; }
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

export function makeStage2d(options: Stage2dOptions): Stage2d {
  if (!Number.isFinite(options.pixelsPerMeter) || options.pixelsPerMeter <= 0) {
    throw new RangeError(`Invalid pixelsPerMeter: ${String(options.pixelsPerMeter)}`);
  }
  const ppm = options.pixelsPerMeter;
  const { map: layers, worldLayer } = makeLayerGroups(options.root, options.layers);
  const floaters = makeFloaterPool(worldLayer, options.floaters);
  const floaterCursor = { next: 0 };
  const overlayPool: Sprite[] = [];
  const entries = new Map<EntityId, Stage2dEntry>();
  const worldRef: { w: World | undefined } = { w: undefined };

  const toScreen = (wx: number, wy: number, wz: number): { readonly x: number; readonly y: number } =>
    options.plane === "xz" ? { x: wx * ppm, y: wz * ppm } : { x: wx * ppm, y: -wy * ppm };

  function recycleOverlay(entry: Stage2dEntry): void {
    if (entry.flashOverlay === undefined) return;
    entry.flashOverlay.visible = false;
    entry.flashOverlay.removeFromParent();
    overlayPool.push(entry.flashOverlay);
    entry.flashOverlay = undefined;
  }

  function removeEntry(id: EntityId, entry: Stage2dEntry): void {
    recycleOverlay(entry);
    entry.sprite.removeFromParent();
    entry.sprite.destroy();
    entries.delete(id);
  }

  function spawnEntry(id: EntityId, assetIdx: number): Stage2dEntry | undefined {
    const asset = options.assets[assetIdx - 1];
    if (asset === undefined) return undefined;
    const sprite = new Sprite(asset.texture);
    sprite.anchor.set(asset.anchor?.[0] ?? 0.5, asset.anchor?.[1] ?? 0.5);
    const parent = (asset.layer !== undefined ? layers.get(asset.layer)?.container : undefined) ?? worldLayer;
    parent.addChild(sprite);
    const entry: Stage2dEntry = {
      sprite, asset, assetIndex: assetIdx,
      prev: { x: 0, y: 0, rot: 0, sx: asset.scale ?? 1, sy: asset.scale ?? 1 },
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

  function syncSpritePose(w: World, id: EntityId, entry: Stage2dEntry, pose: { readonly x: number; readonly y: number; readonly yaw: number; readonly isNew: boolean; readonly alpha: number }): void {
    const sc = entry.asset.scale ?? 1;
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
    if (options.frameOf !== undefined && entry.asset.frames !== undefined) {
      const fIdx = options.frameOf(w, id);
      const tex = fIdx !== undefined ? entry.asset.frames[fIdx] : undefined;
      if (tex !== undefined && entry.sprite.texture !== tex) entry.sprite.texture = tex;
    }
    syncOverlayTransform(entry);
  }

  return {
    worldLayer,
    bind(world: World): void { worldRef.w = world; },
    capture(): void {
      const w = worldRef.w;
      if (w === undefined) return;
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
      const w = worldRef.w;
      if (w === undefined) return;
      const a = Math.max(0, Math.min(1, alpha));
      const cx = w.read(Transform.fields.x); const cy = w.read(Transform.fields.y); const cz = w.read(Transform.fields.z);
      const cyaw = w.read(Transform.fields.yaw); const ca = w.read(Visual.fields.asset);
      const seen = new Set<EntityId>();
      const q = w.query({ all: [Transform, Visual] });

      for (let i = 0; i < q.count; i += 1) {
        const id = entityId(q.entityAt(i));
        const s = q.slotAt(i);
        const assetIdx = ca.get(s);
        if (assetIdx === 0) continue;
        seen.add(id);
        const existing = entries.get(id);
        if (existing !== undefined && existing.assetIndex !== assetIdx) removeEntry(id, existing);
        const entry = entries.get(id) ?? spawnEntry(id, assetIdx);
        if (entry === undefined) continue;
        const p = toScreen(cx.get(s), cy.get(s), cz.get(s));
        syncSpritePose(w, id, entry, { x: p.x, y: p.y, yaw: cyaw.get(s), isNew: existing === undefined, alpha: a });
      }
      for (const [id, entry] of entries) {
        if (!seen.has(id)) removeEntry(id, entry);
      }
    },
    applyCamera(pose: Camera2dPose, viewport: readonly [w: number, h: number]): void {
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
    flash(entity, opts): void {
      const entry = entries.get(entity);
      if (entry === undefined) return;
      entry.flashDur = Math.max(0.01, opts?.durationSec ?? 0.08);
      entry.flashRem = entry.flashDur;
      entry.flashAlpha = Math.max(0, Math.min(1, opts?.alpha ?? 0.95));
      const col = opts?.color ?? 0xffffff;
      if (entry.asset.flashTexture !== undefined && entry.sprite.parent !== null) {
        const ov = entry.flashOverlay ?? overlayPool.pop() ?? new Sprite(entry.asset.flashTexture);
        ov.texture = entry.asset.flashTexture;
        ov.tint = col;
        ov.alpha = entry.flashAlpha;
        entry.flashOverlay = ov;
        syncOverlayTransform(entry);
        // Attach as sibling on the layer Container (PixiJS v8 forbids Sprite.addChild!)
        if (ov.parent !== entry.sprite.parent) entry.sprite.parent.addChild(ov);
      } else {
        entry.sprite.tint = col;
      }
    },
    floater(worldX, worldY, text, opts): void {
      if (floaters.length === 0) return;
      const slot = floaters[floaterCursor.next % floaters.length];
      floaterCursor.next = (floaterCursor.next + 1) % floaters.length;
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
    },
    stepPresentation(dtSec: number): void {
      const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
      for (const entry of entries.values()) {
        if (entry.flashRem <= 0) continue;
        entry.flashRem = Math.max(0, entry.flashRem - dt);
        if (entry.flashRem === 0) {
          recycleOverlay(entry);
          entry.sprite.tint = 0xffffff;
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
      for (const ov of overlayPool) ov.destroy();
      overlayPool.length = 0;
      for (const { container } of layers.values()) container.destroy({ children: true });
      layers.clear();
    },
  };
}
