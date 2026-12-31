// Internal deterministic LCG RNG shared across client presentation modules (vfx, client-2d/vfx, model, sound).
// Divides by 2^32 (0x1_0000_0000) so outputs stay strictly in [0, 1) and never return 1.0!

export interface ClientRng {
  next(): number;
}

export function makeClientRng(seed = 1): ClientRng {
  const st = { s: (seed || 1) >>> 0 };
  return {
    next(): number {
      st.s = (Math.imul(st.s, 1664525) + 1013904223) >>> 0;
      return st.s / 0x1_0000_0000;
    },
  };
}

/** Deterministic FNV-1a seed hash mixing a base seed with an arbitrary string key (ensures per-cue RNG isolation). */
export function hashClientSeed(baseSeed: number, key: string): number {
  const acc = { h: (2166136261 ^ (baseSeed >>> 0)) >>> 0 };
  for (let i = 0; i < key.length; i += 1) {
    acc.h = Math.imul(acc.h ^ key.charCodeAt(i), 16777619) >>> 0;
  }
  return acc.h === 0 ? 1 : acc.h;
}
