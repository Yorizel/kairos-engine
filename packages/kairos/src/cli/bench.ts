// kairos/cli/bench — Chrome-free native Dawn WebGPU benchmark (works for both 3D Three.js and 2D PixiJS v8, on AMD & ThinkPad T480 `--on notebook`).

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate } from "effect";
import { awaitNextFrame, openDawnHost } from "./_dawn.ts";
import { installPeerDedupe } from "./_dedupe.ts";

export interface BenchOptions {
  readonly entry: string;
  readonly width: number;
  readonly height: number;
  readonly warmup: number;
  readonly frames: number;
}

export interface BenchReport {
  readonly frames: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly fpsEst: number;
  readonly draws: number | undefined;
  readonly triangles: number | undefined;
  readonly summary: string;
}

export function computeBenchStats(samplesMs: ReadonlyArray<number>, draws?: number, triangles?: number): BenchReport {
  if (samplesMs.length === 0) throw new RangeError("computeBenchStats requires at least 1 frame sample");
  const sorted = samplesMs.toSorted((a, b) => a - b);
  const pick = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))] ?? 0;
  const p50Ms = pick(0.5);
  const p95Ms = pick(0.95);
  const maxMs = sorted[sorted.length - 1] ?? 0;
  const fpsEst = p50Ms > 1e-4 ? 1000 / p50Ms : 0;
  const drawsStr = draws === undefined ? "n/a" : String(draws);
  const trisStr = triangles === undefined ? "n/a" : String(triangles);
  const summary = `[kairos bench] frames=${String(samplesMs.length)} p50=${p50Ms.toFixed(2)}ms (${fpsEst.toFixed(1)} fps) p95=${p95Ms.toFixed(2)}ms max=${maxMs.toFixed(2)}ms draws=${drawsStr} tris=${trisStr}`;
  return { frames: samplesMs.length, p50Ms, p95Ms, maxMs, fpsEst, draws, triangles, summary };
}

async function syncQueue(device: GPUDevice): Promise<void> {
  if (typeof device.queue.onSubmittedWorkDone === "function") await device.queue.onSubmittedWorkDone();
}

export async function runDawnBench(opts: BenchOptions): Promise<BenchReport> {
  installPeerDedupe(opts.entry);
  const host = await openDawnHost(opts.entry, opts.width, opts.height);
  const loaded: unknown = await import(pathToFileURL(resolve(opts.entry)).href);
  if (!Predicate.isObject(loaded) || typeof loaded.default !== "function") {
    host.close();
    throw new RangeError(`Bench entry "${opts.entry}" must default-export async ({ canvas, adapter, device, width, height }) => { render(i), dispose?() }`);
  }
  const harness: unknown = await loaded.default({
    canvas: host.canvas,
    adapter: host.adapter,
    device: host.device,
    width: opts.width,
    height: opts.height,
  });
  if (!Predicate.isObject(harness) || typeof harness.render !== "function") {
    host.close();
    throw new RangeError("Bench entry must return { render(frameIndex): { draws?, triangles? } | void, dispose?() }");
  }
  const renderFn = harness.render;
  const disposeFn = typeof harness.dispose === "function" ? harness.dispose : undefined;

  const samples: number[] = [];
  const meta: { draws: number | undefined; triangles: number | undefined } = { draws: undefined, triangles: undefined };
  try {
    const stepOne = async (i: number, record: boolean): Promise<void> => {
      await awaitNextFrame();
      const t0 = performance.now();
      const info: unknown = await renderFn(i);
      await syncQueue(host.device);
      const dt = performance.now() - t0;
      if (record) samples.push(dt);
      if (Predicate.isObject(info)) {
        if (typeof info.draws === "number") meta.draws = info.draws;
        if (typeof info.triangles === "number") meta.triangles = info.triangles;
      }
    };
    const total = Math.max(0, opts.warmup) + Math.max(1, opts.frames);
    await Array.from({ length: total }, (_, i) => i).reduce<Promise<void>>(
      (chain, i) => chain.then(() => stepOne(i, i >= opts.warmup)),
      Promise.resolve(),
    );
    return computeBenchStats(samples, meta.draws, meta.triangles);
  } finally {
    if (disposeFn !== undefined) await disposeFn();
    host.close();
  }
}
