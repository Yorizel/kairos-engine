// kairos/protocol/phase — Pure u32 PhaseMask (zero heap allocation, 32 deterministic phase layers).

export type PhaseMask = number;

export const PHASE_ALL: PhaseMask = 0xffff_ffff;
const MAX_PHASE_BIT = 31;

export function phaseMask(bit: number): PhaseMask {
  if (!Number.isInteger(bit) || bit < 0 || bit > MAX_PHASE_BIT) {
    throw new RangeError(`Invalid PhaseMask bit: ${String(bit)} (expected 0..31)`);
  }
  return (1 << bit) >>> 0;
}

export function phaseMaskIntersects(a: PhaseMask, b: PhaseMask): boolean {
  return ((a & b) >>> 0) !== 0;
}
