// kairos/cli/shot — Optional headless PNG capture via Dawn (`bun-webgpu`) — ZERO Chrome, separate from `bun test`.

import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { Predicate } from "effect";

function crc32(buf: Uint8Array): number {
  const state = { c: 0xffff_ffff };
  for (let i = 0; i < buf.length; i += 1) {
    state.c = (state.c ^ (buf[i] ?? 0)) >>> 0;
    for (let k = 0; k < 8; k += 1) {
      state.c = (state.c & 1) !== 0 ? ((state.c >>> 1) ^ 0xedb8_8320) >>> 0 : state.c >>> 1;
    }
  }
  return (~state.c) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

export function encodePng(pixels: Uint8Array, width: number, height: number, bgra = false, bytesPerRow = width * 4): Uint8Array {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`Invalid PNG size: ${String(width)}x${String(height)}`);
  }
  const raw = new Uint8Array((width * 3 + 1) * height);
  const rOff = bgra ? 2 : 0;
  const bOff = bgra ? 0 : 2;
  for (let y = 0; y < height; y += 1) {
    const rowBase = y * (width * 3 + 1);
    raw[rowBase] = 0;
    for (let x = 0; x < width; x += 1) {
      const src = y * bytesPerRow + x * 4;
      const dst = rowBase + 1 + x * 3;
      raw[dst] = pixels[src + rOff] ?? 0;
      raw[dst + 1] = pixels[src + 1] ?? 0;
      raw[dst + 2] = pixels[src + bOff] ?? 0;
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width, false);
  dv.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", new Uint8Array(deflateSync(raw)));
  const c3 = pngChunk("IEND", new Uint8Array(0));
  const total = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  total.set(sig, 0);
  total.set(c1, sig.length);
  total.set(c2, sig.length + c1.length);
  total.set(c3, sig.length + c1.length + c2.length);
  return total;
}

export interface DawnShotOptions {
  readonly entry: string;
  readonly outDir: string;
  readonly width: number;
  readonly height: number;
}

interface DawnDeviceLike {
  createTexture(desc: { readonly size: readonly [number, number]; readonly format: string; readonly usage: number }): unknown;
  createBuffer(desc: { readonly size: number; readonly usage: number }): unknown;
  createCommandEncoder(): unknown;
  readonly queue: { submit(cmds: ReadonlyArray<unknown>): void };
}

function isDawnDevice(v: unknown): v is DawnDeviceLike {
  return (
    Predicate.isObject(v) &&
    typeof v.createTexture === "function" &&
    typeof v.createBuffer === "function" &&
    typeof v.createCommandEncoder === "function" &&
    Predicate.isObject(v.queue) &&
    typeof v.queue.submit === "function"
  );
}

function resolveDawnPath(entryPath: string): string | undefined {
  const pkgName = "bun-webgpu";
  for (const base of [resolve(entryPath), join(process.cwd(), "package.json")]) {
    try {
      return createRequire(base).resolve(pkgName);
    } catch {
      // try next resolution root
    }
  }
  return undefined;
}

async function loadBunWebGpu(entryPath: string): Promise<unknown> {
  const resolved = resolveDawnPath(entryPath);
  if (resolved !== undefined) return import(pathToFileURL(resolved).href);
  const pkgName = "bun-webgpu";
  return import(pkgName).catch(() => {
    throw new RangeError('kairos shot requires optional "bun-webgpu" (install in consumer project or scratch dir; never needed for bun test)');
  });
}

function setGlobalIfMissing(key: string, value: unknown): void {
  if (!(key in globalThis)) Reflect.set(globalThis, key, value);
}

function installDawnHeadlessGlobals(): void {
  setGlobalIfMissing("self", globalThis);
  setGlobalIfMissing("window", globalThis);
  setGlobalIfMissing("GPURenderBundleEncoder", function GPURenderBundleEncoder() {});
  setGlobalIfMissing("requestAnimationFrame", (cb: (now: number) => void) => setTimeout(() => { cb(performance.now()); }, 16));
  setGlobalIfMissing("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => { clearTimeout(id); });
}

export async function runDawnShot(opts: DawnShotOptions): Promise<ReadonlyArray<string>> {
  const dawnMod = await loadBunWebGpu(opts.entry);
  if (!Predicate.isObject(dawnMod) || typeof dawnMod.setupGlobals !== "function") {
    throw new RangeError("bun-webgpu module does not export setupGlobals()");
  }
  await dawnMod.setupGlobals();
  installDawnHeadlessGlobals();

  const gpuNav = globalThis.navigator;
  if (!Predicate.isObject(gpuNav) || !Predicate.isObject(gpuNav.gpu) || typeof gpuNav.gpu.requestAdapter !== "function") {
    throw new RangeError("Dawn WebGPU adapter unavailable on this host");
  }
  const adapter: unknown = await gpuNav.gpu.requestAdapter();
  if (!Predicate.isObject(adapter) || typeof adapter.requestDevice !== "function") {
    throw new RangeError("No WebGPU adapter returned by Dawn");
  }
  const rawDevice: unknown = await adapter.requestDevice();
  if (!isDawnDevice(rawDevice)) throw new RangeError("Invalid GPUDevice returned by Dawn");
  const device = rawDevice;

  const state: { texture: unknown; format: string } = { texture: undefined, format: "bgra8unorm" };
  const ctx = {
    configure(cfg: { readonly format?: string }): void {
      state.format = cfg.format ?? "bgra8unorm";
      state.texture = device.createTexture({ size: [opts.width, opts.height], format: state.format, usage: 0x10 | 0x01 | 0x04 });
    },
    unconfigure(): void {},
    getCurrentTexture: () => state.texture,
    getConfiguration: () => null,
  };
  const canvas = {
    width: opts.width,
    height: opts.height,
    style: {},
    getContext: () => ctx,
    addEventListener(): void {},
    removeEventListener(): void {},
    setAttribute(): void {},
  };

  mkdirSync(resolve(opts.outDir), { recursive: true });
  const saved: string[] = [];

  async function saveFrame(name: string): Promise<string> {
    if (state.texture === undefined) throw new RangeError("No rendered WebGPU texture to capture");
    const bpr = Math.ceil((opts.width * 4) / 256) * 256;
    const buf: unknown = device.createBuffer({ size: bpr * opts.height, usage: 1 | 8 });
    if (!Predicate.isObject(buf) || typeof buf.mapAsync !== "function" || typeof buf.getMappedRange !== "function" || typeof buf.unmap !== "function") {
      throw new RangeError("Invalid readback GPUBuffer");
    }
    const enc: unknown = device.createCommandEncoder();
    if (!Predicate.isObject(enc) || typeof enc.copyTextureToBuffer !== "function" || typeof enc.finish !== "function") {
      throw new RangeError("Invalid GPUCommandEncoder");
    }
    enc.copyTextureToBuffer({ texture: state.texture }, { buffer: buf, bytesPerRow: bpr }, [opts.width, opts.height]);
    device.queue.submit([enc.finish()]);
    await buf.mapAsync(1);
    const range: unknown = buf.getMappedRange();
    if (!(range instanceof ArrayBuffer)) throw new RangeError("Expected ArrayBuffer from getMappedRange()");
    const png = encodePng(new Uint8Array(range), opts.width, opts.height, state.format.startsWith("bgra"), bpr);
    buf.unmap();
    const outPath = join(resolve(opts.outDir), `${name}.png`);
    writeFileSync(outPath, png);
    saved.push(outPath);
    return outPath;
  }

  const loaded: unknown = await import(pathToFileURL(resolve(opts.entry)).href);
  if (!Predicate.isObject(loaded) || typeof loaded.default !== "function") {
    throw new RangeError(`Shot entry "${opts.entry}" must default-export async ({ canvas, device, width, height, saveFrame }) => void`);
  }
  await loaded.default({ canvas, device, width: opts.width, height: opts.height, saveFrame });
  return saved;
}
