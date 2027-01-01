// kairos/cli/preview — Three-free dispatcher for Chrome-free Dawn previews (3D, 2D PixiJS v8, audio spectrogram, structured `--json` metrics & `--compare` numeric diff!).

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
  /** Optional path to a prior PNG; composites BEFORE | AFTER side-by-side into `--out` and returns numeric diff metrics. */
  readonly compare?: string;
  readonly frames?: number;
}

export interface PreviewCompareMetrics {
  readonly before: string;
  readonly rmsDiff: number;
  readonly maxDiff: number;
  readonly changedPct: number;
  readonly sizeMismatch: boolean;
}

export interface PreviewResult {
  readonly ok: true;
  readonly mode: "3d" | "2d" | "sound";
  readonly out: string;
  readonly compare?: PreviewCompareMetrics;
  readonly metrics: Readonly<Record<string, unknown>>;
  readonly summary: string;
}

interface DecodedImage {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
}

const BG_R = 11;
const BG_G = 13;
const BG_B = 18;
const DIVIDER_W = 4;

const blendChan = (c: number, a: number, bg: number): number => c * a + bg * (1 - a);

function computeImageDiff(before: DecodedImage, after: DecodedImage, beforePath: string): PreviewCompareMetrics {
  const maxW = Math.max(before.width, after.width);
  const maxH = Math.max(before.height, after.height);
  const overlapW = Math.min(before.width, after.width);
  const overlapH = Math.min(before.height, after.height);
  const totalPx = Math.max(1, maxW * maxH);
  const nonOverlapPx = totalPx - overlapW * overlapH;
  const st = { sumSq: nonOverlapPx * 3, maxD: nonOverlapPx > 0 ? 1 : 0, changed: nonOverlapPx };
  for (let y = 0; y < overlapH; y += 1) {
    for (let x = 0; x < overlapW; x += 1) {
      const bo = (y * before.width + x) * 4;
      const ao = (y * after.width + x) * 4;
      const ba = (before.data[bo + 3] ?? 255) / 255;
      const aa = (after.data[ao + 3] ?? 255) / 255;
      const dr = Math.abs(blendChan(after.data[ao] ?? 0, aa, BG_R) - blendChan(before.data[bo] ?? 0, ba, BG_R)) / 255;
      const dg = Math.abs(blendChan(after.data[ao + 1] ?? 0, aa, BG_G) - blendChan(before.data[bo + 1] ?? 0, ba, BG_G)) / 255;
      const db = Math.abs(blendChan(after.data[ao + 2] ?? 0, aa, BG_B) - blendChan(before.data[bo + 2] ?? 0, ba, BG_B)) / 255;
      st.sumSq += dr * dr + dg * dg + db * db;
      const pxMax = Math.max(dr, dg, db);
      if (pxMax > st.maxD) st.maxD = pxMax;
      if (pxMax > 2 / 255) st.changed += 1;
    }
  }
  return {
    before: beforePath,
    rmsDiff: Math.sqrt(st.sumSq / (totalPx * 3)),
    maxDiff: st.maxD,
    changedPct: (st.changed / totalPx) * 100,
    sizeMismatch: before.width !== after.width || before.height !== after.height,
  };
}

function blitOverDarkBg(dst: Uint8Array, dstW: number, src: DecodedImage, offsetX: number, offsetY: number): void {
  for (let y = 0; y < src.height; y += 1) {
    for (let x = 0; x < src.width; x += 1) {
      const so = (y * src.width + x) * 4;
      const a = (src.data[so + 3] ?? 255) / 255;
      const doff = ((offsetY + y) * dstW + (offsetX + x)) * 4;
      dst[doff] = Math.round(blendChan(src.data[so] ?? 0, a, BG_R));
      dst[doff + 1] = Math.round(blendChan(src.data[so + 1] ?? 0, a, BG_G));
      dst[doff + 2] = Math.round(blendChan(src.data[so + 2] ?? 0, a, BG_B));
      dst[doff + 3] = 255;
    }
  }
}

function composeSideBySideDecoded(before: DecodedImage, after: DecodedImage): Uint8Array {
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

async function runPreview2d(
  filePath: string,
  view2d: (renderer: unknown) => unknown,
  outPath: string,
): Promise<{ readonly summary: string; readonly metrics: Readonly<Record<string, unknown>> }> {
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
    return {
      summary: `[kairos preview 2d] ${String(width)}x${String(height)} backend=${kr.backend} out=${outPath}`,
      metrics: { width, height, backend: kr.backend },
    };
  } finally {
    if (builtRef.container !== undefined && !builtRef.container.destroyed) {
      builtRef.container.destroy({ children: true });
    }
    kr.dispose();
    host.close();
  }
}

async function renderPreview3dTarget(
  opts: PreviewOptions,
  outPath: string,
  frames: number,
  mod: Record<string, unknown> | undefined,
): Promise<{ readonly mode: "3d"; readonly summary: string; readonly metrics: Readonly<Record<string, unknown>> }> {
  const { runPreview3d } = await import("./_preview_3d.ts");
  const summary = await runPreview3d({
    file: opts.file,
    out: outPath,
    mod,
    frames,
    ...(opts.clip === undefined ? {} : { clip: opts.clip }),
    ...(opts.cue === undefined ? {} : { cue: opts.cue }),
  });
  return {
    mode: "3d",
    summary,
    metrics: { frames, ...(opts.clip === undefined ? {} : { clip: opts.clip }), ...(opts.cue === undefined ? {} : { cue: opts.cue }) },
  };
}

async function renderTargetPreview(
  opts: PreviewOptions,
  abs: string,
  outPath: string,
): Promise<{ readonly mode: "3d" | "2d" | "sound"; readonly summary: string; readonly metrics: Readonly<Record<string, unknown>> }> {
  if (opts.sound !== undefined || /\.(?:wav|ogg|opus|mp3|flac|m4a|aac|webm)$/iu.test(abs)) {
    const { runPreviewSoundDetailed } = await import("./_preview_sound.ts");
    const res = await runPreviewSoundDetailed(opts.file, opts.sound ?? "*", outPath, opts.publicDir === undefined ? undefined : { publicDir: opts.publicDir });
    return { mode: "sound", summary: res.summary, metrics: res.metrics };
  }
  const frames = Math.max(2, Math.min(12, Math.floor(opts.frames ?? 6)));
  if (abs.toLowerCase().endsWith(".glb")) return renderPreview3dTarget(opts, outPath, frames, undefined);
  const mod: unknown = await import(pathToFileURL(abs).href);
  if (!Predicate.isObject(mod)) throw new RangeError(`Preview file "${opts.file}" did not export an object`);
  if (typeof mod.view2d === "function" && opts.clip === undefined && opts.cue === undefined) {
    const view2d = mod.view2d;
    const res = await runPreview2d(opts.file, (renderer) => view2d(renderer), outPath);
    return { mode: "2d", summary: res.summary, metrics: res.metrics };
  }
  return renderPreview3dTarget(opts, outPath, frames, { ...mod });
}

export async function runPreviewDetailed(opts: PreviewOptions): Promise<PreviewResult> {
  installPeerDedupe(opts.file);
  const abs = resolve(opts.file);
  const outPath = resolve(opts.out);
  const beforePath = opts.compare === undefined ? undefined : resolve(opts.compare);
  const beforeDecoded = beforePath === undefined ? undefined : await decodeImageToRgba(new Uint8Array(readFileSync(beforePath)));

  const { mode, summary, metrics } = await renderTargetPreview(opts, abs, outPath);
  if (beforeDecoded !== undefined && beforePath !== undefined) {
    const afterDecoded = await decodeImageToRgba(new Uint8Array(readFileSync(outPath)));
    const diff = computeImageDiff(beforeDecoded, afterDecoded, beforePath);
    writeFileSync(outPath, composeSideBySideDecoded(beforeDecoded, afterDecoded));
    return {
      ok: true,
      mode,
      out: outPath,
      compare: diff,
      metrics,
      summary: `${summary} compare=${beforePath} rmsDiff=${diff.rmsDiff.toFixed(4)} changed=${diff.changedPct.toFixed(1)}%`,
    };
  }
  return { ok: true, mode, out: outPath, metrics, summary };
}

export async function runPreview(opts: PreviewOptions): Promise<string> {
  return (await runPreviewDetailed(opts)).summary;
}
