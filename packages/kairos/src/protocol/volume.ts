// SpatialVolume & VolumeShape — Canonical geometry shared by simulation queries and overlays.
// Right-handed Y-up convention across ALL shapes: local +Z rotates to (sin(yaw), 0, cos(yaw)).

import type { EntityId, SocketId } from "./ids.ts";
import { detCos, detHypot2, detHypot3, detSin } from "./math.ts";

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

const isNonNeg = (value: number): boolean => Number.isFinite(value) && value >= 0;

function validAnnulus(s: Extract<VolumeShape, { readonly shape: "annulus" }>): boolean {
  return isNonNeg(s.innerRadius) && isNonNeg(s.outerRadius) && s.innerRadius <= s.outerRadius && isNonNeg(s.halfHeight);
}

function validCone(s: Extract<VolumeShape, { readonly shape: "cone" }>): boolean {
  return isNonNeg(s.radius) && isNonNeg(s.halfHeight) && Number.isFinite(s.halfAngleRad) && s.halfAngleRad >= 0 && s.halfAngleRad <= Math.PI;
}

export function isValidVolumeShape(shape: VolumeShape): boolean {
  switch (shape.shape) {
    case "sphere":
      return isNonNeg(shape.radius);
    case "capsule":
      return isNonNeg(shape.halfHeight) && isNonNeg(shape.radius) && Number.isFinite(shape.pitch);
    case "obb":
      return isNonNeg(shape.halfX) && isNonNeg(shape.halfY) && isNonNeg(shape.halfZ);
    case "cylinder":
      return isNonNeg(shape.radius) && isNonNeg(shape.halfHeight);
    case "annulus":
      return validAnnulus(shape);
    case "cone":
      return validCone(shape);
    case "corridor":
      return isNonNeg(shape.length) && isNonNeg(shape.halfWidth) && isNonNeg(shape.halfHeight);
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
  if (!isValidAnchor(volume.anchor) || !isValidVolumeShape(volume)) return false;
  switch (volume.shape) {
    case "capsule":
    case "obb":
    case "cone":
    case "corridor":
      return Number.isFinite(volume.yaw);
    case "sphere":
    case "cylinder":
    case "annulus":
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
      return detHypot3(volume.halfX, volume.halfY, volume.halfZ);
    case "cylinder":
      return detHypot2(volume.radius, volume.halfHeight);
    case "annulus":
      return detHypot2(volume.outerRadius, volume.halfHeight);
    case "cone":
      return detHypot2(volume.radius, volume.halfHeight);
    case "corridor":
      return detHypot3(volume.length, volume.halfWidth, volume.halfHeight);
  }
}

export interface VolumeTrig {
  readonly cosYaw: number;
  readonly sinYaw: number;
  readonly cosHalfAngle: number;
  readonly sinPitch: number;
  readonly cosPitch: number;
}

export function prepareVolumeTrig(shape: VolumeShape, yaw: number): VolumeTrig {
  return {
    cosYaw: detCos(yaw),
    sinYaw: detSin(yaw),
    cosHalfAngle: shape.shape === "cone" ? detCos(shape.halfAngleRad) : 0,
    sinPitch: shape.shape === "capsule" ? detSin(shape.pitch) : 0,
    cosPitch: shape.shape === "capsule" ? detCos(shape.pitch) : 1,
  };
}

function coneContains(
  shape: Extract<VolumeShape, { readonly shape: "cone" }>,
  dx: number,
  dy: number,
  dz: number,
  trig: VolumeTrig,
): boolean {
  if (Math.abs(dy) > shape.halfHeight) return false;
  const distSq = dx * dx + dz * dz;
  if (distSq > shape.radius * shape.radius) return false;
  if (distSq === 0 || shape.halfAngleRad >= Math.PI) return true;
  return (dx * trig.sinYaw + dz * trig.cosYaw) / Math.sqrt(distSq) >= trig.cosHalfAngle;
}

function capsuleContains(
  shape: Extract<VolumeShape, { readonly shape: "capsule" }>,
  dx: number,
  dy: number,
  dz: number,
  trig: VolumeTrig,
): boolean {
  const ax = trig.sinYaw * trig.sinPitch;
  const ay = trig.cosPitch;
  const az = trig.cosYaw * trig.sinPitch;
  const clamped = Math.max(-shape.halfHeight, Math.min(shape.halfHeight, dx * ax + dy * ay + dz * az));
  const rx = dx - ax * clamped;
  const ry = dy - ay * clamped;
  const rz = dz - az * clamped;
  return rx * rx + ry * ry + rz * rz <= shape.radius * shape.radius;
}

function obbContains(
  shape: Extract<VolumeShape, { readonly shape: "obb" }>,
  dx: number,
  dy: number,
  dz: number,
  trig: VolumeTrig,
): boolean {
  if (Math.abs(dy) > shape.halfY) return false;
  const lx = dx * trig.cosYaw - dz * trig.sinYaw;
  const lz = dx * trig.sinYaw + dz * trig.cosYaw;
  return Math.abs(lx) <= shape.halfX && Math.abs(lz) <= shape.halfZ;
}

function corridorContains(
  shape: Extract<VolumeShape, { readonly shape: "corridor" }>,
  dx: number,
  dy: number,
  dz: number,
  trig: VolumeTrig,
): boolean {
  if (Math.abs(dy) > shape.halfHeight) return false;
  const forward = dx * trig.sinYaw + dz * trig.cosYaw;
  const lateral = dx * trig.cosYaw - dz * trig.sinYaw;
  return forward >= 0 && forward <= shape.length && Math.abs(lateral) <= shape.halfWidth;
}

export function volumeContainsPointPrecomputed(
  shape: VolumeShape,
  ox: number,
  oy: number,
  oz: number,
  trig: VolumeTrig,
  px: number,
  py: number,
  pz: number,
): boolean {
  const dx = px - ox;
  const dy = py - oy;
  const dz = pz - oz;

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
    case "obb":
      return obbContains(shape, dx, dy, dz, trig);
    case "corridor":
      return corridorContains(shape, dx, dy, dz, trig);
    case "cone":
      return coneContains(shape, dx, dy, dz, trig);
    case "capsule":
      return capsuleContains(shape, dx, dy, dz, trig);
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
  if (!isValidVolume(volume)) return false;
  const yaw = "yaw" in volume ? volume.yaw : 0;
  return volumeContainsPointPrecomputed(volume, originX, originY, originZ, prepareVolumeTrig(volume, yaw), px, py, pz);
}
