// kairos/protocol/phase — Pure u32 LayerMask (zero heap allocation, 32 deterministic spatial layers).

export type LayerMask = number;

export const ALL_LAYERS: LayerMask = 0xffff_ffff;
const MAX_LAYER_BIT = 31;

export function layer(bit: number): LayerMask {
  if (!Number.isInteger(bit) || bit < 0 || bit > MAX_LAYER_BIT) {
    throw new RangeError(`Invalid LayerMask bit: ${String(bit)} (expected 0..31)`);
  }
  return (1 << bit) >>> 0;
}

export function layersIntersect(a: LayerMask, b: LayerMask): boolean {
  return ((a & b) >>> 0) !== 0;
}
