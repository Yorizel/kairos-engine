// kairos/protocol/volume — Unified VolumeShape + SpatialVolume ({ shape, anchor, yaw }) using deterministic IEEE-754 math.
// Right-handed Y-up convention: local +Z maps to (sin(yaw), 0, cos(yaw)).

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

export interface SpatialVolume {
  readonly shape: VolumeShape;
  readonly anchor: VolumeAnchor;
  readonly yaw: number;
}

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
  return Number.isFinite(volume.yaw) && isValidAnchor(volume.anchor) && isValidVolumeShape(volume.shape);
}

export function volumeBoundingRadius(shape: VolumeShape): number {
  if (!isValidVolumeShape(shape)) {
    throw new RangeError(`Invalid VolumeShape dimensions for "${shape.shape}"`);
  }
  switch (shape.shape) {
    case "sphere":
      return shape.radius;
    case "capsule":
      return shape.halfHeight + shape.radius;
    case "obb":
      return detHypot3(shape.halfX, shape.halfY, shape.halfZ);
    case "cylinder":
      return detHypot2(shape.radius, shape.halfHeight);
    case "annulus":
      return detHypot2(shape.outerRadius, shape.halfHeight);
    case "cone":
      return detHypot2(shape.radius, shape.halfHeight);
    case "corridor":
      return detHypot3(shape.length, shape.halfWidth, shape.halfHeight);
  }
}

export interface VolumeTestContext {
  readonly ox: number;
  readonly oy: number;
  readonly oz: number;
  readonly cosYaw: number;
  readonly sinYaw: number;
  readonly cosHalfAngle: number;
  readonly sinPitch: number;
  readonly cosPitch: number;
}

export function prepareVolumeContext(shape: VolumeShape, origin: Vec3, yaw: number): VolumeTestContext {
  return {
    ox: origin.x,
    oy: origin.y,
    oz: origin.z,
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
  ctx: VolumeTestContext,
): boolean {
  if (Math.abs(dy) > shape.halfHeight) return false;
  const distSq = dx * dx + dz * dz;
  if (distSq > shape.radius * shape.radius) return false;
  if (distSq === 0 || shape.halfAngleRad >= Math.PI) return true;
  return (dx * ctx.sinYaw + dz * ctx.cosYaw) / Math.sqrt(distSq) >= ctx.cosHalfAngle;
}

function capsuleContains(
  shape: Extract<VolumeShape, { readonly shape: "capsule" }>,
  dx: number,
  dy: number,
  dz: number,
  ctx: VolumeTestContext,
): boolean {
  const ax = ctx.sinYaw * ctx.sinPitch;
  const ay = ctx.cosPitch;
  const az = ctx.cosYaw * ctx.sinPitch;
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
  ctx: VolumeTestContext,
): boolean {
  if (Math.abs(dy) > shape.halfY) return false;
  const lx = dx * ctx.cosYaw - dz * ctx.sinYaw;
  const lz = dx * ctx.sinYaw + dz * ctx.cosYaw;
  return Math.abs(lx) <= shape.halfX && Math.abs(lz) <= shape.halfZ;
}

function corridorContains(
  shape: Extract<VolumeShape, { readonly shape: "corridor" }>,
  dx: number,
  dy: number,
  dz: number,
  ctx: VolumeTestContext,
): boolean {
  if (Math.abs(dy) > shape.halfHeight) return false;
  const forward = dx * ctx.sinYaw + dz * ctx.cosYaw;
  const lateral = dx * ctx.cosYaw - dz * ctx.sinYaw;
  return forward >= 0 && forward <= shape.length && Math.abs(lateral) <= shape.halfWidth;
}

export function shapeContainsPoint(shape: VolumeShape, ctx: VolumeTestContext, px: number, py: number, pz: number): boolean {
  const dx = px - ctx.ox;
  const dy = py - ctx.oy;
  const dz = pz - ctx.oz;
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
      return obbContains(shape, dx, dy, dz, ctx);
    case "corridor":
      return corridorContains(shape, dx, dy, dz, ctx);
    case "cone":
      return coneContains(shape, dx, dy, dz, ctx);
    case "capsule":
      return capsuleContains(shape, dx, dy, dz, ctx);
  }
}

export function volumeContainsPoint(volume: SpatialVolume, origin: Vec3, point: Vec3): boolean {
  if (!isValidVolume(volume)) return false;
  return shapeContainsPoint(volume.shape, prepareVolumeContext(volume.shape, origin, volume.yaw), point.x, point.y, point.z);
}
