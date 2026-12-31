// kairos/protocol/volume — Unified VolumeShape (6 deterministic IEEE-754 shapes) without SpatialVolume/VolumeAnchor/capsule bloat.
// Right-handed Y-up convention: local +Z maps to (sin(yaw), 0, cos(yaw)).

import { detCos, detSin } from "./math.ts";

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type VolumeShape =
  | { readonly shape: "sphere"; readonly radius: number }
  | { readonly shape: "obb"; readonly halfX: number; readonly halfY: number; readonly halfZ: number }
  | { readonly shape: "cylinder"; readonly radius: number; readonly halfHeight: number }
  | { readonly shape: "annulus"; readonly innerRadius: number; readonly outerRadius: number; readonly halfHeight: number }
  | { readonly shape: "cone"; readonly radius: number; readonly halfAngleRad: number; readonly halfHeight: number }
  | { readonly shape: "corridor"; readonly length: number; readonly halfWidth: number; readonly halfHeight: number };

// Squares of larger extents overflow a double.
const MAX_EXTENT = 1e150;

const isExtent = (value: number): boolean => value >= 0 && value <= MAX_EXTENT;

function validAnnulus(s: Extract<VolumeShape, { readonly shape: "annulus" }>): boolean {
  return isExtent(s.innerRadius) && isExtent(s.outerRadius) && s.innerRadius <= s.outerRadius && isExtent(s.halfHeight);
}

function validCone(s: Extract<VolumeShape, { readonly shape: "cone" }>): boolean {
  return isExtent(s.radius) && isExtent(s.halfHeight) && Number.isFinite(s.halfAngleRad) && s.halfAngleRad >= 0 && s.halfAngleRad <= Math.PI;
}

export function isValidVolumeShape(shape: VolumeShape): boolean {
  switch (shape.shape) {
    case "sphere":
      return isExtent(shape.radius);
    case "obb":
      return isExtent(shape.halfX) && isExtent(shape.halfY) && isExtent(shape.halfZ);
    case "cylinder":
      return isExtent(shape.radius) && isExtent(shape.halfHeight);
    case "annulus":
      return validAnnulus(shape);
    case "cone":
      return validCone(shape);
    case "corridor":
      return isExtent(shape.length) && isExtent(shape.halfWidth) && isExtent(shape.halfHeight);
  }
}

const AABB_INFLATE = 1 + 1e-6;
const AABB_FLOOR = 1e-150;

const inflateExtent = (extent: number): number => extent * AABB_INFLATE + AABB_FLOOR;

export interface VolumeTestContext {
  ox: number;
  oy: number;
  oz: number;
  dx: number;
  dy: number;
  dz: number;
  cosYaw: number;
  sinYaw: number;
  cosHalfAngle: number;
  halfX: number;
  halfY: number;
  halfZ: number;
}

export function makeVolumeContext(): VolumeTestContext {
  return {
    ox: 0,
    oy: 0,
    oz: 0,
    dx: 0,
    dy: 0,
    dz: 0,
    cosYaw: 1,
    sinYaw: 0,
    cosHalfAngle: 0,
    halfX: 0,
    halfY: 0,
    halfZ: 0,
  };
}

function setRadialBounds(out: VolumeTestContext, radius: number, halfHeight: number): void {
  const hr = inflateExtent(radius);
  out.halfX = hr;
  out.halfY = halfHeight;
  out.halfZ = hr;
}

function setRotatedBounds(out: VolumeTestContext, shape: VolumeShape, yaw: number): void {
  const cosYaw = detCos(yaw);
  const sinYaw = detSin(yaw);
  out.cosYaw = cosYaw;
  out.sinYaw = sinYaw;
  const ac = Math.abs(cosYaw);
  const as = Math.abs(sinYaw);
  switch (shape.shape) {
    case "obb":
      out.halfX = inflateExtent(shape.halfX * ac + shape.halfZ * as);
      out.halfY = shape.halfY;
      out.halfZ = inflateExtent(shape.halfX * as + shape.halfZ * ac);
      return;
    case "corridor":
      out.halfX = inflateExtent(shape.length * as + shape.halfWidth * ac);
      out.halfY = shape.halfHeight;
      out.halfZ = inflateExtent(shape.length * ac + shape.halfWidth * as);
      return;
    case "cone":
      out.cosHalfAngle = detCos(shape.halfAngleRad);
      setRadialBounds(out, shape.radius, shape.halfHeight);
      return;
    case "sphere":
    case "cylinder":
    case "annulus":
      return;
  }
}

export function fillVolumeContext(out: VolumeTestContext, shape: VolumeShape, yaw: number): void {
  switch (shape.shape) {
    case "sphere": {
      const hr = inflateExtent(shape.radius);
      out.halfX = hr;
      out.halfY = hr;
      out.halfZ = hr;
      return;
    }
    case "cylinder":
      setRadialBounds(out, shape.radius, shape.halfHeight);
      return;
    case "annulus":
      setRadialBounds(out, shape.outerRadius, shape.halfHeight);
      return;
    case "obb":
    case "corridor":
    case "cone":
      setRotatedBounds(out, shape, yaw);
      return;
  }
}

function coneContains(
  shape: Extract<VolumeShape, { readonly shape: "cone" }>,
  ctx: VolumeTestContext,
): boolean {
  const { dx, dy, dz } = ctx;
  if (Math.abs(dy) > shape.halfHeight) return false;
  const distSq = dx * dx + dz * dz;
  if (distSq > shape.radius * shape.radius) return false;
  if (distSq === 0 || shape.halfAngleRad >= Math.PI) return true;
  return (dx * ctx.sinYaw + dz * ctx.cosYaw) / Math.sqrt(distSq) >= ctx.cosHalfAngle;
}

function obbContains(
  shape: Extract<VolumeShape, { readonly shape: "obb" }>,
  ctx: VolumeTestContext,
): boolean {
  const { dx, dy, dz } = ctx;
  if (Math.abs(dy) > shape.halfY) return false;
  const lx = dx * ctx.cosYaw - dz * ctx.sinYaw;
  const lz = dx * ctx.sinYaw + dz * ctx.cosYaw;
  return Math.abs(lx) <= shape.halfX && Math.abs(lz) <= shape.halfZ;
}

function corridorContains(
  shape: Extract<VolumeShape, { readonly shape: "corridor" }>,
  ctx: VolumeTestContext,
): boolean {
  const { dx, dy, dz } = ctx;
  if (Math.abs(dy) > shape.halfHeight) return false;
  const forward = dx * ctx.sinYaw + dz * ctx.cosYaw;
  const lateral = dx * ctx.cosYaw - dz * ctx.sinYaw;
  return forward >= 0 && forward <= shape.length && Math.abs(lateral) <= shape.halfWidth;
}

/** Tests the delta held in `ctx.dx/dy/dz`: passing doubles as arguments would box them on every candidate. */
export function shapeContainsDelta(shape: VolumeShape, ctx: VolumeTestContext): boolean {
  const { dx, dy, dz } = ctx;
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
      return obbContains(shape, ctx);
    case "corridor":
      return corridorContains(shape, ctx);
    case "cone":
      return coneContains(shape, ctx);
  }
}

const isFiniteVec3 = (v: Vec3): boolean => Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);

export function shapeContainsPoint(shape: VolumeShape, origin: Vec3, yaw: number, point: Vec3): boolean {
  if (!isValidVolumeShape(shape) || !Number.isFinite(yaw) || !isFiniteVec3(origin) || !isFiniteVec3(point)) return false;
  const ctx = makeVolumeContext();
  ctx.ox = origin.x;
  ctx.oy = origin.y;
  ctx.oz = origin.z;
  fillVolumeContext(ctx, shape, yaw);
  ctx.dx = point.x - origin.x;
  ctx.dy = point.y - origin.y;
  ctx.dz = point.z - origin.z;
  return shapeContainsDelta(shape, ctx);
}
