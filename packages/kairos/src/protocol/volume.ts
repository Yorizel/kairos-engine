// SpatialVolume — Single canonical geometry union shared by simulation queries and overlays.
// Right-handed Y-up convention across ALL shapes: local +Z rotates to (sin(yaw), 0, cos(yaw)).

import type { EntityId, SocketId } from "./ids.ts";

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type VolumeAnchor =
  | { readonly kind: "world"; readonly x: number; readonly y: number; readonly z: number }
  | {
      readonly kind: "entity";
      readonly entity: EntityId;
      readonly offsetX: number;
      readonly offsetY: number;
      readonly offsetZ: number;
    }
  | { readonly kind: "socket"; readonly entity: EntityId; readonly socket: SocketId };

export type SpatialVolume =
  | { readonly shape: "sphere"; readonly anchor: VolumeAnchor; readonly radius: number }
  | {
      readonly shape: "capsule";
      readonly anchor: VolumeAnchor;
      readonly halfHeight: number;
      readonly radius: number;
      readonly yaw: number;
      readonly pitch: number;
    }
  | {
      readonly shape: "obb";
      readonly anchor: VolumeAnchor;
      readonly halfX: number;
      readonly halfY: number;
      readonly halfZ: number;
      readonly yaw: number;
    }
  | {
      readonly shape: "cylinder";
      readonly anchor: VolumeAnchor;
      readonly radius: number;
      readonly halfHeight: number;
    }
  | {
      readonly shape: "annulus";
      readonly anchor: VolumeAnchor;
      readonly innerRadius: number;
      readonly outerRadius: number;
      readonly halfHeight: number;
    }
  | {
      readonly shape: "cone";
      readonly anchor: VolumeAnchor;
      readonly radius: number;
      readonly halfAngleRad: number;
      readonly yaw: number;
      readonly halfHeight: number;
    }
  | {
      readonly shape: "corridor";
      readonly anchor: VolumeAnchor;
      readonly length: number;
      readonly halfWidth: number;
      readonly halfHeight: number;
      readonly yaw: number;
    };

function isNonNegativeFinite(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

export function isValidVolume(volume: SpatialVolume): boolean {
  switch (volume.shape) {
    case "sphere":
      return isNonNegativeFinite(volume.radius);
    case "capsule":
      return (
        isNonNegativeFinite(volume.halfHeight) &&
        isNonNegativeFinite(volume.radius) &&
        Number.isFinite(volume.yaw) &&
        Number.isFinite(volume.pitch)
      );
    case "obb":
      return (
        isNonNegativeFinite(volume.halfX) &&
        isNonNegativeFinite(volume.halfY) &&
        isNonNegativeFinite(volume.halfZ) &&
        Number.isFinite(volume.yaw)
      );
    case "cylinder":
      return isNonNegativeFinite(volume.radius) && isNonNegativeFinite(volume.halfHeight);
    case "annulus":
      return (
        isNonNegativeFinite(volume.innerRadius) &&
        isNonNegativeFinite(volume.outerRadius) &&
        volume.innerRadius <= volume.outerRadius &&
        isNonNegativeFinite(volume.halfHeight)
      );
    case "cone":
      return (
        isNonNegativeFinite(volume.radius) &&
        isNonNegativeFinite(volume.halfHeight) &&
        Number.isFinite(volume.halfAngleRad) &&
        volume.halfAngleRad >= 0 &&
        volume.halfAngleRad <= Math.PI &&
        Number.isFinite(volume.yaw)
      );
    case "corridor":
      return (
        isNonNegativeFinite(volume.length) &&
        isNonNegativeFinite(volume.halfWidth) &&
        isNonNegativeFinite(volume.halfHeight) &&
        Number.isFinite(volume.yaw)
      );
  }
}

export function volumeBoundingRadius(volume: SpatialVolume): number {
  if (!isValidVolume(volume)) {
    throw new RangeError(`Invalid SpatialVolume dimensions for shape "${volume.shape}"`);
  }
  switch (volume.shape) {
    case "sphere":
      return volume.radius;
    case "capsule":
      return volume.halfHeight + volume.radius;
    case "obb":
      return Math.hypot(volume.halfX, volume.halfY, volume.halfZ);
    case "cylinder":
      return Math.hypot(volume.radius, volume.halfHeight);
    case "annulus":
      return Math.hypot(volume.outerRadius, volume.halfHeight);
    case "cone":
      return Math.hypot(volume.radius, volume.halfHeight);
    case "corridor":
      return Math.hypot(volume.length, volume.halfWidth, volume.halfHeight);
  }
}

export function volumeContainsPoint(
  volume: SpatialVolume,
  originX: number,
  originY: number,
  originZ: number,
  px: number,
  py: number,
  pz: number,
): boolean {
  if (!isValidVolume(volume)) {
    return false;
  }
  const dx = px - originX;
  const dy = py - originY;
  const dz = pz - originZ;

  switch (volume.shape) {
    case "sphere":
      return dx * dx + dy * dy + dz * dz <= volume.radius * volume.radius;

    case "cylinder":
      return Math.abs(dy) <= volume.halfHeight && dx * dx + dz * dz <= volume.radius * volume.radius;

    case "annulus": {
      if (Math.abs(dy) > volume.halfHeight) {
        return false;
      }
      const distSq = dx * dx + dz * dz;
      return distSq >= volume.innerRadius * volume.innerRadius && distSq <= volume.outerRadius * volume.outerRadius;
    }

    case "obb": {
      if (Math.abs(dy) > volume.halfY) {
        return false;
      }
      const c = Math.cos(volume.yaw);
      const s = Math.sin(volume.yaw);
      // Local +Z = (sin(yaw), 0, cos(yaw)), local +X = (cos(yaw), 0, -sin(yaw))
      const lx = dx * c - dz * s;
      const lz = dx * s + dz * c;
      return Math.abs(lx) <= volume.halfX && Math.abs(lz) <= volume.halfZ;
    }

    case "corridor": {
      if (Math.abs(dy) > volume.halfHeight) {
        return false;
      }
      const c = Math.cos(volume.yaw);
      const s = Math.sin(volume.yaw);
      const forward = dx * s + dz * c;
      const lateral = dx * c - dz * s;
      return forward >= 0 && forward <= volume.length && Math.abs(lateral) <= volume.halfWidth;
    }

    case "cone": {
      if (Math.abs(dy) > volume.halfHeight) {
        return false;
      }
      const distSq = dx * dx + dz * dz;
      if (distSq > volume.radius * volume.radius) {
        return false;
      }
      if (distSq === 0 || volume.halfAngleRad >= Math.PI) {
        return true;
      }
      const dist = Math.sqrt(distSq);
      const fx = Math.sin(volume.yaw);
      const fz = Math.cos(volume.yaw);
      const cosAngle = (dx * fx + dz * fz) / dist;
      return cosAngle >= Math.cos(volume.halfAngleRad);
    }

    case "capsule": {
      const cosPitch = Math.cos(volume.pitch);
      const ax = Math.sin(volume.yaw) * Math.sin(volume.pitch);
      const ay = cosPitch;
      const az = Math.cos(volume.yaw) * Math.sin(volume.pitch);
      const proj = dx * ax + dy * ay + dz * az;
      const clamped = Math.max(-volume.halfHeight, Math.min(volume.halfHeight, proj));
      const rx = dx - ax * clamped;
      const ry = dy - ay * clamped;
      const rz = dz - az * clamped;
      return rx * rx + ry * ry + rz * rz <= volume.radius * volume.radius;
    }
  }
}
