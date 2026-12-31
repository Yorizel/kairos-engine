// kairos/cli/preview — Three-free dispatcher for Chrome-free Dawn previews (2D PixiJS v8 `view2d()` loads 0 bytes of Three.js; 3D lazy-loads `_preview_3d.ts`).

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate } from "effect";
import { encodePng, openDawnHost } from "./_dawn.ts";
import { installPeerDedupe } from "./_dedupe.ts";

export interface PreviewOptions {
  readonly file: string;
  readonly out: string;
  readonly clip?: string;
  readonly cue?: string;
  readonly sound?: string;
  readonly publicDir?: string;
  readonly frames?: number;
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

export async function runPreview(opts: PreviewOptions): Promise<string> {
  installPeerDedupe(opts.file);
  const abs = resolve(opts.file);
  const outPath = resolve(opts.out);
  if (opts.sound !== undefined || /\.(?:wav|ogg|opus|mp3|flac|m4a|aac|webm)$/iu.test(abs)) {
    const { runPreviewSound } = await import("./_preview_sound.ts");
    return runPreviewSound(opts.file, opts.sound ?? "*", outPath, opts.publicDir === undefined ? undefined : { publicDir: opts.publicDir });
  }
  const frames = Math.max(2, Math.min(12, Math.floor(opts.frames ?? 6)));
  if (abs.toLowerCase().endsWith(".glb")) {
    const { runPreview3d } = await import("./_preview_3d.ts");
    return runPreview3d({ file: opts.file, out: outPath, mod: undefined, frames, ...(opts.clip === undefined ? {} : { clip: opts.clip }) });
  }
  const mod: unknown = await import(pathToFileURL(abs).href);
  if (!Predicate.isObject(mod)) throw new RangeError(`Preview file "${opts.file}" did not export an object`);
  if (typeof mod.view2d === "function" && opts.clip === undefined && opts.cue === undefined) {
    const view2d = mod.view2d;
    return runPreview2d(opts.file, (renderer) => view2d(renderer), outPath);
  }
  const { runPreview3d } = await import("./_preview_3d.ts");
  return runPreview3d({
    file: opts.file,
    out: outPath,
    mod: { ...mod },
    frames,
    ...(opts.clip === undefined ? {} : { clip: opts.clip }),
    ...(opts.cue === undefined ? {} : { cue: opts.cue }),
  });
}
