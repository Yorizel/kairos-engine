// Internal built-in procedural 64x64 VFX DataTextures (`soft`, `spark`, `puff`) shared across makeVfx instances (eliminates boilerplate in 13+ games!).

import { DataTexture, LinearFilter, RGBAFormat, UnsignedByteType } from "three/webgpu";

const SIZE = 64;

function buildRadialTex(evalAlpha: (nx: number, ny: number, r: number) => number): DataTexture {
  const data = new Uint8Array(SIZE * SIZE * 4);
  const half = (SIZE - 1) * 0.5;
  for (let y = 0; y < SIZE; y += 1) {
    const ny = (y - half) / half;
    for (let x = 0; x < SIZE; x += 1) {
      const nx = (x - half) / half;
      const r = Math.hypot(nx, ny);
      const a = Math.max(0, Math.min(255, Math.round(evalAlpha(nx, ny, r) * 255)));
      const o = (y * SIZE + x) * 4;
      data[o] = 255; data[o + 1] = 255; data[o + 2] = 255; data[o + 3] = a;
    }
  }
  const tex = new DataTexture(data, SIZE, SIZE, RGBAFormat, UnsignedByteType);
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.needsUpdate = true;
  tex.userData.shared = true;
  return tex;
}

const cache: { soft?: DataTexture; spark?: DataTexture; puff?: DataTexture } = {};

export function getBuiltinVfxTextures(): Readonly<Record<"soft" | "spark" | "puff", DataTexture>> {
  cache.soft ??= buildRadialTex((_x, _y, r) => (r >= 1 ? 0 : (1 - r * r) ** 2));
  cache.spark ??= buildRadialTex((x, y, r) => {
    if (r >= 1) return 0;
    const core = Math.exp(-(x * x * 18 + y * y * 3.2));
    return Math.min(1, core * (1 - r));
  });
  cache.puff ??= buildRadialTex((x, y, r) => {
    if (r >= 1) return 0;
    const lobe = 0.85 + 0.15 * Math.sin(x * 7 + y * 5) * Math.cos(y * 6 - x * 4);
    return Math.max(0, (1 - r) ** 1.35 * lobe);
  });
  return { soft: cache.soft, spark: cache.spark, puff: cache.puff };
}
