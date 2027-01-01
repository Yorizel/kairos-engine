// kairos/cli/preview — Three-free dispatcher for Chrome-free Dawn previews (3D, 2D PixiJS v8, audio spectrogram, and `--compare <before.png>` side-by-side!).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate } from "effect";
import { decodeImageToRgba, encodePng, openDawnHost } from "./_dawn.ts";
import { installPeerDedupe } from "./_dedupe.ts";

export interface PreviewOptions {
  readonly file: string;
  readonly out: string;
  readonly clip?: string;
  readonly cue?: string;
  readonly sound?: string;
  readonly publicDir?: string;
  /** Optional path to a prior PNG; composites BEFORE | AFTER side-by-side into `--out` (safe even when `--compare === --out`!). */
  readonly compare?: string;
  readonly frames?: number;
}

export interface PreviewResult {
  readonly ok: true;
  readonly mode: "3d" | "2d" | "sound";
  readonly out: string;
  readonly compare?: string;
  readonly summary: string;
}

const BG_R = 11;
const BG_G = 13;
const BG_B = 18;
const DIVIDER_W = 4;

function blitOverDarkBg(
  dst: Uint8Array,
  dstW: number,
  src: { readonly data: Uint8Array; readonly width: number; readonly height: number },
  offsetX: number,
  offsetY: number,
): void {
  for (let y = 0; y < src.height; y += 1) {
    for (let x = 0; x < src.width; x += 1) {
      const so = (y * src.width + x) * 4;
      const a = (src.data[so + 3] ?? 255) / 255;
      const doff = ((offsetY + y) * dstW + (offsetX + x)) * 4;
      dst[doff] = Math.round((src.data[so] ?? 0) * a + BG_R * (1 - a));
      dst[doff + 1] = Math.round((src.data[so + 1] ?? 0) * a + BG_G * (1 - a));
      dst[doff + 2] = Math.round((src.data[so + 2] ?? 0) * a + BG_B * (1 - a));
      dst[doff + 3] = 255;
    }
  }
}

function composeSideBySideDecoded(
  before: { readonly data: Uint8Array; readonly width: number; readonly height: number },
  after: { readonly data: Uint8Array; readonly width: number; readonly height: number },
): Uint8Array {
  const outW = before.width + DIVIDER_W + after.width;
  const outH = Math.max(before.height, after.height);
  const out = new Uint8Array(outW * outH * 4);
  for (let i = 0; i < outW * outH; i += 1) {
    out[i * 4] = BG_R; out[i * 4 + 1] = BG_G; out[i * 4 + 2] = BG_B; out[i * 4 + 3] = 255;
  }
  blitOverDarkBg(out, outW, before, 0, Math.floor((outH - before.height) * 0.5));
  for (let y = 0; y < outH; y += 1) {
    for (let dx = 0; dx < DIVIDER_W; dx += 1) {
      const o = (y * outW + before.width + dx) * 4;
      out[o] = 235; out[o + 1] = 180; out[o + 2] = 68; out[o + 3] = 255;
    }
  }
  blitOverDarkBg(out, outW, after, before.width + DIVIDER_W, Math.floor((outH - after.height) * 0.5));
  return encodePng(out, outW, outH, false, outW * 4);
}

async function runPreview2d(filePath: string, view2d: (renderer: unknown) => unknown, outPath: string): Promise<string> {
  const width = 1024;
  const height = 576;
  const host = await openDawnHost(filePath, width, height);
  const { createKairos2dRenderer } = await import("../client-2d/renderer.ts");
  const { Container } = await import("pixi.js");
  const kr = await createKairos2dRenderer({ canvas: host.canvas, gpu: { adapter: host.adapter, device: host.device }, width, height, drs: false });
  const builtRef: { container: InstanceType<typeof Container> | undefined } = { container: undefined };
  try {
    const built = await Promise.resolve(view2d(kr.renderer));
    if (!(built instanceof Container)) throw new RangeError("view2d() must return a PixiJS Container");
    builtRef.container = built;
    kr.render(built);
    const { bytes, bgra, bytesPerRow } = await host.readPixels();
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, encodePng(bytes, width, height, bgra, bytesPerRow));
    return `[kairos preview 2d] ${String(width)}x${String(height)} backend=${kr.backend} out=${outPath}`;
  } finally {
    if (builtRef.container !== undefined && !builtRef.container.destroyed) {
      builtRef.container.destroy({ children: true });
    }
    kr.dispose();
    host.close();
  }
}

async function renderTargetPreview(opts: PreviewOptions, abs: string, outPath: string): Promise<{ readonly mode: "3d" | "2d" | "sound"; readonly summary: string }> {
  if (opts.sound !== undefined || /\.(?:wav|ogg|opus|mp3|flac|m4a|aac|webm)$/iu.test(abs)) {
    const { runPreviewSound } = await import("./_preview_sound.ts");
    const summary = await runPreviewSound(opts.file, opts.sound ?? "*", outPath, opts.publicDir === undefined ? undefined : { publicDir: opts.publicDir });
    return { mode: "sound", summary };
  }
  const frames = Math.max(2, Math.min(12, Math.floor(opts.frames ?? 6)));
  if (abs.toLowerCase().endsWith(".glb")) {
    const { runPreview3d } = await import("./_preview_3d.ts");
    const summary = await runPreview3d({ file: opts.file, out: outPath, mod: undefined, frames, ...(opts.clip === undefined ? {} : { clip: opts.clip }) });
    return { mode: "3d", summary };
  }
  const mod: unknown = await import(pathToFileURL(abs).href);
  if (!Predicate.isObject(mod)) throw new RangeError(`Preview file "${opts.file}" did not export an object`);
  if (typeof mod.view2d === "function" && opts.clip === undefined && opts.cue === undefined) {
    const view2d = mod.view2d;
    const summary = await runPreview2d(opts.file, (renderer) => view2d(renderer), outPath);
    return { mode: "2d", summary };
  }
  const { runPreview3d } = await import("./_preview_3d.ts");
  const summary = await runPreview3d({
    file: opts.file,
    out: outPath,
    mod: { ...mod },
    frames,
    ...(opts.clip === undefined ? {} : { clip: opts.clip }),
    ...(opts.cue === undefined ? {} : { cue: opts.cue }),
  });
  return { mode: "3d", summary };
}

export async function runPreviewDetailed(opts: PreviewOptions): Promise<PreviewResult> {
  installPeerDedupe(opts.file);
  const abs = resolve(opts.file);
  const outPath = resolve(opts.out);
  // Read AND decode `--compare` BEFORE rendering so a missing/corrupt file fails BEFORE overwriting `--out`!
  const beforePath = opts.compare === undefined ? undefined : resolve(opts.compare);
  const beforeDecoded = beforePath === undefined ? undefined : await decodeImageToRgba(new Uint8Array(readFileSync(beforePath)));

  const { mode, summary } = await renderTargetPreview(opts, abs, outPath);
  if (beforeDecoded !== undefined && beforePath !== undefined) {
    const afterDecoded = await decodeImageToRgba(new Uint8Array(readFileSync(outPath)));
    writeFileSync(outPath, composeSideBySideDecoded(beforeDecoded, afterDecoded));
    return { ok: true, mode, out: outPath, compare: beforePath, summary: `${summary} compare=${beforePath}` };
  }
  return { ok: true, mode, out: outPath, summary };
}

export async function runPreview(opts: PreviewOptions): Promise<string> {
  return (await runPreviewDetailed(opts)).summary;
}
