// SpatialVolume & VolumeShape — Canonical geometry shared by simulation queries and overlays.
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

export type VolumeShape =
  | { readonly shape: "sphere"; readonly radius: number }
  | { readonly shape: "capsule"; readonly halfHeight: number; readonly radius: number; readonly pitch: number }
  | { readonly shape: "obb"; readonly halfX: number; readonly halfY: number; readonly halfZ: number }
  | { readonly shape: "cylinder"; readonly radius: number; readonly halfHeight: number }
  | { readonly shape: "annulus"; readonly innerRadius: number; readonly outerRadius: number; readonly halfHeight: number }
  | { readonly shape: "cone"; readonly radius: number; readonly halfAngleRad: number; readonly halfHeight: number }
  | { readonly shape: "corridor"; readonly length: number; readonly halfWidth: number; readonly halfHeight: number };

export type SpatialVolume =
  | ({ readonly shape: "sphere"; readonly anchor: VolumeAnchor } & Extract<VolumeShape, { readonly shape: "sphere" }>)
  | ({ readonly shape: "capsule"; readonly anchor: VolumeAnchor; readonly yaw: number } & Extract<
      VolumeShape,
      { readonly shape: "capsule" }
    >)
  | ({ readonly shape: "obb"; readonly anchor: VolumeAnchor; readonly yaw: number } & Extract<
      VolumeShape,
      { readonly shape: "obb" }
    >)
  | ({ readonly shape: "cylinder"; readonly anchor: VolumeAnchor } & Extract<
      VolumeShape,
      { readonly shape: "cylinder" }
    >)
  | ({ readonly shape: "annulus"; readonly anchor: VolumeAnchor } & Extract<VolumeShape, { readonly shape: "annulus" }>)
  | ({ readonly shape: "cone"; readonly anchor: VolumeAnchor; readonly yaw: number } & Extract<
      VolumeShape,
      { readonly shape: "cone" }
    >)
  | ({ readonly shape: "corridor"; readonly anchor: VolumeAnchor; readonly yaw: number } & Extract<
      VolumeShape,
      { readonly shape: "corridor" }
    >);

function isNonNegativeFinite(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

export function isValidVolumeShape(shape: VolumeShape): boolean {
  switch (shape.shape) {
    case "sphere":
      return isNonNegativeFinite(shape.radius);
    case "capsule":
      return isNonNegativeFinite(shape.halfHeight) && isNonNegativeFinite(shape.radius) && Number.isFinite(shape.pitch);
    case "obb":
      return isNonNegativeFinite(shape.halfX) && isNonNegativeFinite(shape.halfY) && isNonNegativeFinite(shape.halfZ);
    case "cylinder":
      return isNonNegativeFinite(shape.radius) && isNonNegativeFinite(shape.halfHeight);
    case "annulus":
      return (
        isNonNegativeFinite(shape.innerRadius) &&
        isNonNegativeFinite(shape.outerRadius) &&
        shape.innerRadius <= shape.outerRadius &&
        isNonNegativeFinite(shape.halfHeight)
      );
    case "cone":
      return (
        isNonNegativeFinite(shape.radius) &&
        isNonNegativeFinite(shape.halfHeight) &&
        Number.isFinite(shape.halfAngleRad) &&
        shape.halfAngleRad >= 0 &&
        shape.halfAngleRad <= Math.PI
      );
    case "corridor":
      return (
        isNonNegativeFinite(shape.length) &&
        isNonNegativeFinite(shape.halfWidth) &&
        isNonNegativeFinite(shape.halfHeight)
      );
  }
}

export function isValidAnchor(anchor: VolumeAnchor): boolean {
  switch (anchor.kind) {
    case "world":
      return Number.isFinite(anchor.x) && Number.isFinite(anchor.y) && Number.isFinite(anchor.z);
    case "entity":
      return Number.isFinite(anchor.offsetX) && Number.isFinite(anchor.offsetY) && Number.isFinite(anchor.offsetZ);
    case "socket":
      return true;
  }
}

export function isValidVolume(volume: SpatialVolume): boolean {
  if (!isValidAnchor(volume.anchor) || !isValidVolumeShape(volume)) {
    return false;
  }
  switch (volume.shape) {
    case "capsule":
    case "obb":
    case "cone":
    case "corridor":
      return Number.isFinite(volume.yaw);
    default:
      return true;
  }
}

export function volumeBoundingRadius(volume: VolumeShape): number {
  if (!isValidVolumeShape(volume)) {
    throw new RangeError(`Invalid VolumeShape dimensions for "${volume.shape}"`);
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

// Fast hot-loop containment check with ALL trig hoisted outside the entity loop — zero trig per entity across all 7 shapes!
export function volumeContainsPointPrecomputed(
  shape: VolumeShape,
  originX: number,
  originY: number,
  originZ: number,
  cosYaw: number,
  sinYaw: number,
  cosHalfAngle: number,
  sinPitch: number,
  cosPitch: number,
  px: number,
  py: number,
  pz: number,
): boolean {
  const dx = px - originX;
  const dy = py - originY;
  const dz = pz - originZ;

  switch (shape.shape) {
    case "sphere":
      return dx * dx + dy * dy + dz * dz <= shape.radius * shape.radius;

    case "cylinder":
      return Math.abs(dy) <= shape.halfHeight && dx * dx + dz * dz <= shape.radius * shape.radius;

    case "annulus": {
      if (Math.abs(dy) > shape.halfHeight) return false;
      const distSq = dx * dx + dz * dz;
      return distSq >= shape.innerRadius * shape.innerRadius && distSq <= shape.outerRadius * shape.outerRadius;
    }

    case "obb": {
      if (Math.abs(dy) > shape.halfY) return false;
      const lx = dx * cosYaw - dz * sinYaw;
      const lz = dx * sinYaw + dz * cosYaw;
      return Math.abs(lx) <= shape.halfX && Math.abs(lz) <= shape.halfZ;
    }

    case "corridor": {
      if (Math.abs(dy) > shape.halfHeight) return false;
      const forward = dx * sinYaw + dz * cosYaw;
      const lateral = dx * cosYaw - dz * sinYaw;
      return forward >= 0 && forward <= shape.length && Math.abs(lateral) <= shape.halfWidth;
    }

    case "cone": {
      if (Math.abs(dy) > shape.halfHeight) return false;
      const distSq = dx * dx + dz * dz;
      if (distSq > shape.radius * shape.radius) return false;
      if (distSq === 0 || shape.halfAngleRad >= Math.PI) return true;
      return (dx * sinYaw + dz * cosYaw) / Math.sqrt(distSq) >= cosHalfAngle;
    }

    case "capsule": {
      const ax = sinYaw * sinPitch;
      const ay = cosPitch;
      const az = cosYaw * sinPitch;
      const clamped = Math.max(-shape.halfHeight, Math.min(shape.halfHeight, dx * ax + dy * ay + dz * az));
      const rx = dx - ax * clamped;
      const ry = dy - ay * clamped;
      const rz = dz - az * clamped;
      return rx * rx + ry * ry + rz * rz <= shape.radius * shape.radius;
    }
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
  const yaw = "yaw" in volume ? volume.yaw : 0;
  const cosHalfAngle = volume.shape === "cone" ? Math.cos(volume.halfAngleRad) : 0;
  const sinPitch = volume.shape === "capsule" ? Math.sin(volume.pitch) : 0;
  const cosPitch = volume.shape === "capsule" ? Math.cos(volume.pitch) : 1;
  return volumeContainsPointPrecomputed(
    volume,
    originX,
    originY,
    originZ,
    Math.cos(yaw),
    Math.sin(yaw),
    cosHalfAngle,
    sinPitch,
    cosPitch,
    px,
    py,
    pz,
  );
}
