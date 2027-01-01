// Test-only oracle for point-in-volume assertions (built directly on kairos/protocol/volume's shapeContainsDelta).

import { fillVolumeContext, isValidVolumeShape, makeVolumeContext, shapeContainsDelta, type Vec3, type VolumeShape } from "../src/protocol/volume.ts";

const isFiniteVec3 = (v: Vec3): boolean => Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);

export function shapeContainsPoint(shape: VolumeShape, origin: Vec3, yaw: number, point: Vec3): boolean {
  if (!isValidVolumeShape(shape) || !Number.isFinite(yaw) || !isFiniteVec3(origin) || !isFiniteVec3(point)) return false;
  const ctx = makeVolumeContext();
  ctx.ox = origin.x; ctx.oy = origin.y; ctx.oz = origin.z;
  fillVolumeContext(ctx, shape, yaw);
  ctx.dx = point.x - origin.x; ctx.dy = point.y - origin.y; ctx.dz = point.z - origin.z;
  return shapeContainsDelta(shape, ctx);
}
