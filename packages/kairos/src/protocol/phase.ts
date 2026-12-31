// kairos/protocol/phase — Pure u32 PhaseMask (zero heap allocation, 32 deterministic phase layers).

export type PhaseMask = number;

export const PHASE_NONE: PhaseMask = 0;
export const PHASE_ALL: PhaseMask = 0xffff_ffff;
export const MAX_PHASE_BIT = 31;

export function phaseMask(bit: number): PhaseMask {
  if (!Number.isInteger(bit) || bit < 0 || bit > MAX_PHASE_BIT) {
    throw new RangeError(`Invalid PhaseMask bit: ${String(bit)} (expected 0..31)`);
  }
  return (1 << bit) >>> 0;
}

export function phaseMaskContains(mask: PhaseMask, bit: number): boolean {
  if (!Number.isInteger(bit) || bit < 0 || bit > MAX_PHASE_BIT) return false;
  return (((mask >>> bit) & 1) === 1);
}

export function phaseMaskIntersects(a: PhaseMask, b: PhaseMask): boolean {
  return ((a & b) >>> 0) !== 0;
}

export function phaseMaskUnion(a: PhaseMask, b: PhaseMask): PhaseMask {
  return (a | b) >>> 0;
}
