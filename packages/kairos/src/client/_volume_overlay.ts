// Internal single-mesh VolumeOverlay (re-exported via kairos/client/scene) with local-space 0..1 progress fill & bounded geometry cache.

import { DoubleSide, Mesh, MeshBasicNodeMaterial, type BufferGeometry, type Scene } from "three/webgpu";
import { float, select, step, uniform } from "three/tsl";
import { isValidVolumeShape, type VolumeShape } from "../protocol/volume.ts";
import { geometryForShape, shapeCacheKey, shapeFillMetric } from "./_scene_anim.ts";

export interface OverlayPose { readonly x: number; readonly y: number; readonly z: number; readonly yaw: number }
export interface OverlayStyle { readonly color: number; readonly opacity: number; readonly fill?: number; readonly elevationY?: number }
export interface VolumeOverlaySpec { readonly id: string; readonly shape: VolumeShape; readonly pose: OverlayPose; readonly style: OverlayStyle }
export type OverlayScale = number | { readonly x: number; readonly y: number; readonly z: number };

export interface VolumeOverlay {
  show(spec: VolumeOverlaySpec): void;
  setPose(id: string, pose: OverlayPose, scale?: OverlayScale): void;
  setOpacity(id: string, opacity: number): void;
  setFill(id: string, fill: number): void;
  setVisible(id: string, visible: boolean): void;
  hide(id: string): void;
  clear(): void;
  dispose(): void;
  readonly activeCount: number;
}

const assertUnit = (v: number, label: string): void => {
  if (!Number.isFinite(v) || v < 0 || v > 1) throw new RangeError(`Invalid overlay ${label}: ${String(v)}`);
};

function validateOverlayScale(scale: OverlayScale | undefined): void {
  if (scale === undefined) return;
  if (typeof scale === "number") {
    if (!Number.isFinite(scale) || scale <= 0) throw new RangeError(`Invalid overlay scale: ${String(scale)}`);
    return;
  }
  if (!Number.isFinite(scale.x) || !Number.isFinite(scale.y) || !Number.isFinite(scale.z) || scale.x <= 0 || scale.y <= 0 || scale.z <= 0) {
    throw new RangeError("Invalid overlay scale vector");
  }
}

const MAX_OVERLAY_GEOM_CACHE = 64;

function evictUnusedGeoms(geomCache: Map<string, { readonly geom: BufferGeometry; refs: number }>): void {
  for (const [k, entry] of geomCache) {
    if (entry.refs !== 0) continue;
    entry.geom.dispose();
    geomCache.delete(k);
    if (geomCache.size < MAX_OVERLAY_GEOM_CACHE) return;
  }
}

export function makeVolumeOverlay(scene: Scene): VolumeOverlay {
  const overlays = new Map<string, { readonly mesh: Mesh; readonly material: MeshBasicNodeMaterial; readonly uOpacity: { value: number }; readonly uFill: { value: number }; readonly key: string; readonly elevationY: number }>();
  const geomCache = new Map<string, { readonly geom: BufferGeometry; refs: number }>();

  function acquireGeometry(shape: VolumeShape): { readonly key: string; readonly geom: BufferGeometry } {
    const key = shapeCacheKey(shape);
    const existing = geomCache.get(key);
    if (existing !== undefined) { existing.refs += 1; return { key, geom: existing.geom }; }
    if (geomCache.size >= MAX_OVERLAY_GEOM_CACHE) evictUnusedGeoms(geomCache);
    const created = geometryForShape(shape);
    geomCache.set(key, { geom: created, refs: 1 });
    return { key, geom: created };
  }

  return {
    show(spec): void {
      if (!isValidVolumeShape(spec.shape)) throw new RangeError(`Invalid overlay VolumeShape "${spec.shape.shape}"`);
      if (!Number.isFinite(spec.pose.x) || !Number.isFinite(spec.pose.y) || !Number.isFinite(spec.pose.z) || !Number.isFinite(spec.pose.yaw)) {
        throw new RangeError("Overlay pose coordinates must be finite");
      }
      assertUnit(spec.style.opacity, "opacity");
      const fill = spec.style.fill ?? 1;
      assertUnit(fill, "fill");
      if (!Number.isInteger(spec.style.color) || spec.style.color < 0 || spec.style.color > 0xffffff) {
        throw new RangeError(`Invalid overlay color: ${String(spec.style.color)}`);
      }
      const elevationY = spec.style.elevationY ?? 0.04;
      if (!Number.isFinite(elevationY)) throw new RangeError(`Invalid overlay elevationY: ${String(elevationY)}`);
      this.hide(spec.id);
      const uOpacity = uniform(spec.style.opacity);
      const uFill = uniform(fill);
      const mat = new MeshBasicNodeMaterial({
        color: spec.style.color,
        transparent: true,
        opacity: spec.style.opacity,
        depthWrite: false,
        side: DoubleSide,
        fog: false,
      });
      const metric = shapeFillMetric(spec.shape);
      const insideFill = step(metric, uFill);
      const rim = step(float(0.92), metric);
      mat.opacityNode = select(uFill.greaterThanEqual(0.999), uOpacity, uOpacity.mul(insideFill.mul(0.85).add(rim.mul(0.9)).add(0.15).clamp(0, 1)));
      const { key, geom } = acquireGeometry(spec.shape);
      const mesh = new Mesh(geom, mat);
      mesh.position.set(spec.pose.x, spec.pose.y + elevationY, spec.pose.z);
      mesh.rotation.y = spec.pose.yaw;
      mesh.renderOrder = 10;
      scene.add(mesh);
      overlays.set(spec.id, { mesh, material: mat, uOpacity, uFill, key, elevationY });
    },
    setPose(id, pose, scale): void {
      if (!Number.isFinite(pose.x) || !Number.isFinite(pose.y) || !Number.isFinite(pose.z) || !Number.isFinite(pose.yaw)) {
        throw new RangeError("Overlay pose coordinates must be finite");
      }
      validateOverlayScale(scale);
      const existing = overlays.get(id);
      if (existing === undefined) return;
      existing.mesh.position.set(pose.x, pose.y + existing.elevationY, pose.z);
      existing.mesh.rotation.y = pose.yaw;
      if (scale === undefined) return;
      if (typeof scale === "number") existing.mesh.scale.set(scale, scale, scale);
      else existing.mesh.scale.set(scale.x, scale.y, scale.z);
    },
    setOpacity(id, opacity): void {
      assertUnit(opacity, "opacity");
      const existing = overlays.get(id);
      if (existing !== undefined) { existing.material.opacity = opacity; existing.uOpacity.value = opacity; }
    },
    setFill(id, fill): void {
      assertUnit(fill, "fill");
      const existing = overlays.get(id);
      if (existing !== undefined) existing.uFill.value = fill;
    },
    setVisible(id, visible): void {
      const existing = overlays.get(id);
      if (existing !== undefined) existing.mesh.visible = visible;
    },
    hide(id): void {
      const existing = overlays.get(id);
      if (existing === undefined) return;
      scene.remove(existing.mesh);
      existing.material.dispose();
      const cached = geomCache.get(existing.key);
      if (cached !== undefined && cached.refs > 0) cached.refs -= 1;
      overlays.delete(id);
    },
    clear(): void { for (const id of Array.from(overlays.keys())) this.hide(id); },
    dispose(): void {
      this.clear();
      for (const entry of geomCache.values()) entry.geom.dispose();
      geomCache.clear();
    },
    get activeCount(): number { return overlays.size; },
  };
}
