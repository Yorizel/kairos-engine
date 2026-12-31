// PhaseMask — Deterministic multi-layer phase isolation (64-bit fast path + overflow words).

export interface PhaseMask {
  readonly lo: number;
  readonly hi: number;
  readonly overflow?: ReadonlyArray<number>;
}

export const PHASE_NONE: PhaseMask = { lo: 0, hi: 0 };
export const PHASE_ALL_64: PhaseMask = { lo: 0xffff_ffff, hi: 0xffff_ffff };
export const MAX_PHASE_BIT = 4096;

export function phaseMask(bit: number): PhaseMask {
  if (!Number.isSafeInteger(bit) || bit < 0 || bit > MAX_PHASE_BIT) {
    throw new RangeError(`Invalid PhaseMask bit: ${String(bit)}`);
  }
  if (bit < 32) {
    return { lo: (1 << bit) >>> 0, hi: 0 };
  }
  if (bit < 64) {
    return { lo: 0, hi: (1 << (bit - 32)) >>> 0 };
  }
  const wordIndex = Math.floor((bit - 64) / 32);
  const overflow = new Array<number>(wordIndex + 1).fill(0);
  overflow[wordIndex] = (1 << ((bit - 64) % 32)) >>> 0;
  return { lo: 0, hi: 0, overflow };
}

export function phaseMaskContains(mask: PhaseMask, bit: number): boolean {
  if (!Number.isSafeInteger(bit) || bit < 0 || bit > MAX_PHASE_BIT) {
    return false;
  }
  if (bit < 32) {
    return ((mask.lo >>> bit) & 1) === 1;
  }
  if (bit < 64) {
    return ((mask.hi >>> (bit - 32)) & 1) === 1;
  }
  const wordIndex = Math.floor((bit - 64) / 32);
  const word = mask.overflow?.[wordIndex] ?? 0;
  return ((word >>> ((bit - 64) % 32)) & 1) === 1;
}

export function phaseMaskIntersects(a: PhaseMask, b: PhaseMask): boolean {
  if (((a.lo & b.lo) | (a.hi & b.hi)) !== 0) {
    return true;
  }
  const ao = a.overflow;
  const bo = b.overflow;
  if (ao === undefined || bo === undefined) {
    return false;
  }
  const len = Math.min(ao.length, bo.length);
  for (let i = 0; i < len; i += 1) {
    const aw = ao[i] ?? 0;
    const bw = bo[i] ?? 0;
    if ((aw & bw) !== 0) {
      return true;
    }
  }
  return false;
}

const wordAt = (arr: ReadonlyArray<number> | undefined, i: number): number => arr?.[i] ?? 0;

function unionOverflow(
  ao: ReadonlyArray<number> | undefined,
  bo: ReadonlyArray<number> | undefined,
): number[] | undefined {
  let trimmedLen = Math.max(ao?.length ?? 0, bo?.length ?? 0);
  while (trimmedLen > 0 && ((wordAt(ao, trimmedLen - 1) | wordAt(bo, trimmedLen - 1)) >>> 0) === 0) {
    trimmedLen -= 1;
  }
  if (trimmedLen === 0) return undefined;
  const overflow = new Array<number>(trimmedLen).fill(0);
  for (let i = 0; i < trimmedLen; i += 1) {
    overflow[i] = (wordAt(ao, i) | wordAt(bo, i)) >>> 0;
  }
  return overflow;
}

export function phaseMaskUnion(a: PhaseMask, b: PhaseMask): PhaseMask {
  const lo = (a.lo | b.lo) >>> 0;
  const hi = (a.hi | b.hi) >>> 0;
  const overflow = unionOverflow(a.overflow, b.overflow);
  return overflow === undefined ? { lo, hi } : { lo, hi, overflow };
}

export function phaseMaskEquals(a: PhaseMask, b: PhaseMask): boolean {
  if ((a.lo >>> 0) !== (b.lo >>> 0) || (a.hi >>> 0) !== (b.hi >>> 0)) {
    return false;
  }
  const ao = a.overflow;
  const bo = b.overflow;
  const len = Math.max(ao?.length ?? 0, bo?.length ?? 0);
  for (let i = 0; i < len; i += 1) {
    if (((ao?.[i] ?? 0) >>> 0) !== ((bo?.[i] ?? 0) >>> 0)) {
      return false;
    }
  }
  return true;
}
