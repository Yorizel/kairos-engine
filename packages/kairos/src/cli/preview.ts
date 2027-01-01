// kairos/cli/preview — Three-free dispatcher for Chrome-free Dawn previews (3D, 2D PixiJS v8, audio spectrogram & structured `--json` metrics).

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Predicate } from "effect";
import { encodePng, openDawnHost } from "./_dawn.ts";
import { installPeerDedupe } from "./_dedupe.ts";
import { loadEntryModule } from "./_load_entry.ts";

export interface PreviewOptions {
  readonly file: string;
  readonly out: string;
  readonly clip?: string;
  readonly cue?: string;
  readonly sound?: string;
  readonly publicDir?: string;
  readonly frames?: number;
}

export interface PreviewResult {
  readonly ok: true;
  readonly mode: "3d" | "2d" | "sound";
  readonly out: string;
  readonly metrics: Readonly<Record<string, unknown>>;
  readonly summary: string;
}

async function runPreview2d(
  filePath: string,
  view2d: (renderer: unknown) => unknown,
  outPath: string,
): Promise<{ readonly summary: string; readonly metrics: Readonly<Record<string, unknown>> }> {
  const width = 1024;
  const height = 576;
  const host = await openDawnHost(filePath, width, height);
  const { makeRenderer } = await import("../client-2d/renderer.ts");
  const { Container } = await import("pixi.js");
  const kr = await makeRenderer({ canvas: host.canvas, gpu: { adapter: host.adapter, device: host.device }, width, height, drs: false });
  let builtContainer: InstanceType<typeof Container> | undefined;
  try {
    const built = await Promise.resolve(view2d(kr.renderer));
    const root = built instanceof Container ? built : Predicate.isObject(built) && built.root instanceof Container ? built.root : undefined;
    if (root === undefined) throw new RangeError("view2d() / createScene2d() must return a PixiJS Container or { root }");
    builtContainer = root;
    kr.render(root);
    const { bytes, bgra, bytesPerRow } = await host.readPixels();
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, encodePng(bytes, width, height, bgra, bytesPerRow));
    return {
      summary: `[kairos preview 2d] ${String(width)}x${String(height)} backend=${kr.backend} out=${outPath}`,
      metrics: { width, height, backend: kr.backend },
    };
  } finally {
    if (builtContainer !== undefined && !builtContainer.destroyed) builtContainer.destroy({ children: true });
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
  const mod = await loadEntryModule(abs, `Preview file "${opts.file}" did not export an object`);
  const fn2d = typeof mod.createScene2d === "function" ? mod.createScene2d : typeof mod.view2d === "function" ? mod.view2d : undefined;
  if (fn2d !== undefined && opts.clip === undefined && opts.cue === undefined) {
    const res = await runPreview2d(opts.file, (renderer) => fn2d(renderer), outPath);
    return { mode: "2d", summary: res.summary, metrics: res.metrics };
  }
  return renderPreview3dTarget(opts, outPath, frames, mod);
}

export async function runPreviewDetailed(opts: PreviewOptions): Promise<PreviewResult> {
  installPeerDedupe(opts.file);
  const abs = resolve(opts.file);
  const outPath = resolve(opts.out);
  const { mode, summary, metrics } = await renderTargetPreview(opts, abs, outPath);
  return { ok: true, mode, out: outPath, metrics, summary };
}

export async function runPreview(opts: PreviewOptions): Promise<string> {
  return (await runPreviewDetailed(opts)).summary;
}
