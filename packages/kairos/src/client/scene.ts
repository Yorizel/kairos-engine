// kairos/client/scene — Genre-agnostic VisualPool (EntityId->Object3D, Sockets, u32 VisibilityMask, cosmetic scale/emissive springs) & VolumeOverlay (+Z aligned 1:1).

import {
  BoxGeometry,
  CapsuleGeometry,
  CircleGeometry,
  CylinderGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  RingGeometry,
  SphereGeometry,
  type BufferGeometry,
  type Object3D,
  type Scene,
} from "three";
import type { EntityId, SocketId } from "../protocol/ids.ts";
import type { VolumeShape } from "../protocol/volume.ts";
import type { FxClock } from "./fx-clock.ts";
import type { CameraOrigin } from "./renderer.ts";

interface ScaleSpring {
  sx: number;
  sy: number;
  sz: number;
  decay: number;
}

interface EmissivePulse {
  intensity: number;
  decay: number;
  readonly targets: ReadonlyArray<{ readonly material: MeshStandardMaterial; readonly baseIntensity: number }>;
}

interface VisualEntry {
  readonly entity: EntityId;
  readonly root: Object3D;
  readonly sockets: Map<string, Object3D>;
  readonly subMeshes: Array<{ readonly obj: Object3D; readonly bit: number }>;
  scaleSpring: ScaleSpring | undefined;
  emissive: EmissivePulse | undefined;
}

export interface VisualPool {
  attach(entity: EntityId, root: Object3D): void;
  detach(entity: EntityId): void;
  get(entity: EntityId): Object3D | undefined;
  setTransform(entity: EntityId, x: number, y: number, z: number, yaw: number, origin: CameraOrigin): void;
  registerSocket(entity: EntityId, socket: SocketId, anchor: Object3D): void;
  attachToSocket(entity: EntityId, socket: SocketId, child: Object3D): void;
  registerSubMesh(entity: EntityId, subMesh: Object3D, zoneBit: number): void;
  setVisibilityMask(entity: EntityId, maskU32: number): void;
  triggerScaleSpring(entity: EntityId, sx: number, sy: number, sz: number, decay?: number): void;
  triggerEmissivePulse(entity: EntityId, intensity: number, decay?: number): void;
  stepPresentation(fxClock: FxClock, frameDtSec: number): void;
  dispose(): void;
}

function collectUniqueStandardMaterials(root: Object3D): MeshStandardMaterial[] {
  const seen = new Set<MeshStandardMaterial>();
  root.traverse((node) => {
    if (node instanceof Mesh && node.material instanceof MeshStandardMaterial) seen.add(node.material);
  });
  return Array.from(seen);
}

function stepEntryPresentation(entry: VisualEntry, dt: number): void {
  if (entry.scaleSpring !== undefined) {
    const sp = entry.scaleSpring;
    const f = Math.exp(-sp.decay * dt);
    sp.sx = 1 + (sp.sx - 1) * f;
    sp.sy = 1 + (sp.sy - 1) * f;
    sp.sz = 1 + (sp.sz - 1) * f;
    entry.root.scale.set(sp.sx, sp.sy, sp.sz);
    if (Math.abs(sp.sx - 1) + Math.abs(sp.sy - 1) + Math.abs(sp.sz - 1) < 1e-3) {
      entry.root.scale.set(1, 1, 1);
      entry.scaleSpring = undefined;
    }
  }
  if (entry.emissive !== undefined) {
    const em = entry.emissive;
    em.intensity *= Math.exp(-em.decay * dt);
    for (const item of em.targets) item.material.emissiveIntensity = item.baseIntensity + em.intensity;
    if (em.intensity < 1e-3) {
      for (const item of em.targets) item.material.emissiveIntensity = item.baseIntensity;
      entry.emissive = undefined;
    }
  }
}

export function makeVisualPool(scene: Scene): VisualPool {
  const entries = new Map<number, VisualEntry>();

  return {
    attach(entity: EntityId, root: Object3D): void {
      this.detach(entity);
      scene.add(root);
      entries.set(entity, { entity, root, sockets: new Map(), subMeshes: [], scaleSpring: undefined, emissive: undefined });
    },
    detach(entity: EntityId): void {
      const existing = entries.get(entity);
      if (existing === undefined) return;
      scene.remove(existing.root);
      entries.delete(entity);
    },
    get: (entity) => entries.get(entity)?.root,
    setTransform(entity, x, y, z, yaw, origin): void {
      const entry = entries.get(entity);
      if (entry === undefined) return;
      entry.root.position.set(origin.toLocalX(x), origin.toLocalY(y), origin.toLocalZ(z));
      entry.root.rotation.y = yaw;
    },
    registerSocket(entity, socket, anchor): void {
      const entry = entries.get(entity);
      if (entry === undefined) throw new RangeError(`Unknown visual entity: ${String(entity)}`);
      entry.sockets.set(socket, anchor);
    },
    attachToSocket(entity, socket, child): void {
      const anchor = entries.get(entity)?.sockets.get(socket);
      if (anchor === undefined) throw new RangeError(`Unknown socket "${socket}" on visual entity ${String(entity)}`);
      anchor.add(child);
    },
    registerSubMesh(entity, subMesh, zoneBit): void {
      const entry = entries.get(entity);
      if (entry === undefined) throw new RangeError(`Unknown visual entity: ${String(entity)}`);
      if (!Number.isInteger(zoneBit) || zoneBit < 0 || zoneBit > 31) {
        throw new RangeError(`Invalid visibility zoneBit: ${String(zoneBit)}`);
      }
      entry.subMeshes.push({ obj: subMesh, bit: zoneBit });
    },
    setVisibilityMask(entity, maskU32): void {
      const entry = entries.get(entity);
      if (entry === undefined) return;
      for (const sub of entry.subMeshes) sub.obj.visible = ((maskU32 >>> sub.bit) & 1) === 1;
    },
    triggerScaleSpring(entity, sx, sy, sz, decay = 18): void {
      if (!Number.isFinite(decay) || decay < 0) throw new RangeError(`Invalid spring decay: ${String(decay)}`);
      const entry = entries.get(entity);
      if (entry === undefined) return;
      entry.scaleSpring = { sx, sy, sz, decay };
      entry.root.scale.set(sx, sy, sz);
    },
    triggerEmissivePulse(entity, intensity, decay = 16): void {
      if (!Number.isFinite(intensity) || !Number.isFinite(decay) || decay < 0) {
        throw new RangeError("Invalid emissive pulse parameters");
      }
      const entry = entries.get(entity);
      if (entry === undefined) return;
      const targets =
        entry.emissive?.targets ??
        collectUniqueStandardMaterials(entry.root).map((material) => ({
          material,
          baseIntensity: material.emissiveIntensity,
        }));
      for (const item of targets) item.material.emissiveIntensity = item.baseIntensity + intensity;
      entry.emissive = { intensity, decay, targets };
    },
    stepPresentation(fxClock: FxClock, frameDtSec: number): void {
      for (const entry of entries.values()) stepEntryPresentation(entry, fxClock.entityDt(entry.entity, frameDtSec));
    },
    dispose(): void {
      for (const entry of entries.values()) scene.remove(entry.root);
      entries.clear();
    },
  };
}

export interface OverlayStyle {
  readonly color: number;
  readonly opacity: number;
  readonly elevationY?: number;
}

export interface VolumeOverlay {
  show(id: string, shape: VolumeShape, x: number, y: number, z: number, yaw: number, style: OverlayStyle, origin: CameraOrigin): void;
  hide(id: string): void;
  clear(): void;
  readonly activeCount: number;
}

// 1:1 right-handed Y-up geometry matching kairos/protocol/volume.ts (+Z = (sin(yaw), 0, cos(yaw)))
function geometryForShape(shape: VolumeShape): BufferGeometry {
  switch (shape.shape) {
    case "sphere":
      return new SphereGeometry(shape.radius, 24, 16);
    case "cylinder":
      return new CylinderGeometry(shape.radius, shape.radius, shape.halfHeight * 2, 24);
    case "annulus": {
      const g = new RingGeometry(shape.innerRadius, shape.outerRadius, 32);
      g.rotateX(-Math.PI / 2);
      return g;
    }
    case "obb":
      return new BoxGeometry(shape.halfX * 2, shape.halfY * 2, shape.halfZ * 2);
    case "corridor": {
      const g = new BoxGeometry(shape.halfWidth * 2, shape.halfHeight * 2, shape.length);
      g.translate(0, 0, shape.length / 2);
      return g;
    }
    case "cone": {
      // CircleGeometry in XY rotated -pi/2 around X maps -Y -> +Z; center arc at -pi/2 so cone points +Z!
      const g = new CircleGeometry(shape.radius, 24, -Math.PI / 2 - shape.halfAngleRad, shape.halfAngleRad * 2);
      g.rotateX(-Math.PI / 2);
      return g;
    }
    case "capsule": {
      const g = new CapsuleGeometry(shape.radius, shape.halfHeight * 2, 8, 16);
      g.rotateX(shape.pitch);
      return g;
    }
  }
}

export function makeVolumeOverlay(scene: Scene): VolumeOverlay {
  const meshes = new Map<string, Mesh>();

  return {
    show(id, shape, x, y, z, yaw, style, origin): void {
      this.hide(id);
      const geom = geometryForShape(shape);
      const mat = new MeshStandardMaterial({
        color: style.color,
        opacity: style.opacity,
        transparent: true,
        depthWrite: false,
        side: DoubleSide,
      });
      const mesh = new Mesh(geom, mat);
      mesh.position.set(origin.toLocalX(x), origin.toLocalY(y) + (style.elevationY ?? 0.04), origin.toLocalZ(z));
      mesh.rotation.y = yaw;
      scene.add(mesh);
      meshes.set(id, mesh);
    },
    hide(id: string): void {
      const existing = meshes.get(id);
      if (existing === undefined) return;
      scene.remove(existing);
      existing.geometry.dispose();
      if (existing.material instanceof MeshStandardMaterial) existing.material.dispose();
      meshes.delete(id);
    },
    clear(): void {
      for (const id of Array.from(meshes.keys())) this.hide(id);
    },
    get activeCount(): number {
      return meshes.size;
    },
  };
}

export { BoxGeometry, CapsuleGeometry, CylinderGeometry, Group, Mesh, MeshStandardMaterial, PlaneGeometry, SphereGeometry };
