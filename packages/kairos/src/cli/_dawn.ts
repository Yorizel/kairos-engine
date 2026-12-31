// Internal shared Dawn (`bun-webgpu`) headless WebGPU host: clean rAF shutdown, frame-id tick helper, PNG encoder/unpacker,
// raw RGB24 extractor for ffmpeg, and Bun GLB DataTexture (PNG/JPG/WebP + EXT_texture_webp) + Meshopt loader (0 DOM!).

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import { Predicate } from "effect";
import {
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  MirroredRepeatWrapping,
  NearestFilter,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  RepeatWrapping,
  RGBAFormat,
  UnsignedByteType,
  type AnimationClip,
  type Group,
  type MagnificationTextureFilter,
  type MinificationTextureFilter,
  type Wrapping,
} from "three/webgpu";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";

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

export function stripRowPaddingRgb(pixels: Uint8Array, width: number, height: number, bgra: boolean, bytesPerRow: number): Uint8Array {
  const rgb = new Uint8Array(width * height * 3);
  const rOff = bgra ? 2 : 0;
  const bOff = bgra ? 0 : 2;
  for (let y = 0; y < height; y += 1) {
    const rowDst = y * width * 3;
    const rowSrc = y * bytesPerRow;
    for (let x = 0; x < width; x += 1) {
      const s = rowSrc + x * 4;
      const d = rowDst + x * 3;
      rgb[d] = pixels[s + rOff] ?? 0;
      rgb[d + 1] = pixels[s + 1] ?? 0;
      rgb[d + 2] = pixels[s + bOff] ?? 0;
    }
  }
  return rgb;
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

export interface DecodedRgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

function collectPngIdat(png: Uint8Array, dv: DataView): Uint8Array {
  const idats: Uint8Array[] = [];
  for (let off = 8; off + 12 <= png.byteLength; ) {
    const len = dv.getUint32(off, false);
    const t = String.fromCharCode(png[off + 4] ?? 0, png[off + 5] ?? 0, png[off + 6] ?? 0, png[off + 7] ?? 0);
    if (t === "IDAT") idats.push(png.subarray(off + 8, off + 8 + len));
    off += 12 + len;
    if (t === "IEND") break;
  }
  const joined = new Uint8Array(idats.reduce((s, c) => s + c.byteLength, 0));
  const cur = { off: 0 };
  for (const c of idats) { joined.set(c, cur.off); cur.off += c.byteLength; }
  return new Uint8Array(inflateSync(joined));
}

function unpackRows(inflated: Uint8Array, width: number, height: number, channels: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  const stride = width * channels + 1;
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    const filter = inflated[row] ?? 0;
    if (filter !== 0) throw new RangeError(`Unsupported PNG row filter ${String(filter)} (expected 0)`);
    for (let x = 0; x < width; x += 1) {
      const s = row + 1 + x * channels;
      const d = (y * width + x) * 4;
      rgba[d] = inflated[s] ?? 0; rgba[d + 1] = inflated[s + 1] ?? 0; rgba[d + 2] = inflated[s + 2] ?? 0;
      rgba[d + 3] = channels === 4 ? (inflated[s + 3] ?? 255) : 255;
    }
  }
  return rgba;
}

export function unpackUnfilteredPng(png: Uint8Array): DecodedRgba {
  if (png.byteLength < 33 || png[0] !== 137 || png[1] !== 80 || png[2] !== 78 || png[3] !== 71) {
    throw new RangeError("Invalid PNG header in unpackUnfilteredPng");
  }
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = dv.getUint32(16, false);
  const height = dv.getUint32(20, false);
  const colorType = png[25] ?? 6;
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (channels === 0) throw new RangeError(`Unsupported PNG colorType ${String(colorType)}`);
  return { width, height, data: unpackRows(collectPngIdat(png, dv), width, height, channels) };
}

async function decodeViaBunImage(bytes: Uint8Array): Promise<DecodedRgba> {
  const bunObj: unknown = globalThis.Bun;
  if (!Predicate.isObject(bunObj) || !("Image" in bunObj) || typeof bunObj.Image !== "function") {
    return unpackUnfilteredPng(bytes);
  }
  const img: unknown = Reflect.construct(bunObj.Image, [bytes]);
  if (!Predicate.isObject(img) || typeof img.png !== "function") throw new RangeError("Bun.Image.png() unavailable");
  const chained: unknown = img.png({ compressionLevel: 0 });
  const rawBytes: unknown =
    chained instanceof Uint8Array
      ? chained
      : Predicate.isObject(chained) && typeof chained.bytes === "function"
        ? await chained.bytes()
        : await Promise.resolve(chained);
  if (!(rawBytes instanceof Uint8Array)) throw new RangeError("Bun.Image.png().bytes() did not return Uint8Array");
  return unpackUnfilteredPng(rawBytes);
}

export async function decodeImageToRgba(bytes: Uint8Array): Promise<DecodedRgba> {
  return decodeViaBunImage(bytes);
}

/** Decodes PNG/JPG/WebP bytes to a DataTexture (leaving colorSpace untouched so GLTFLoader assigns sRGB vs linear accurately!). */
export async function decodeImageToDataTexture(bytes: Uint8Array): Promise<DataTexture> {
  const decoded = await decodeViaBunImage(bytes);
  const tex = new DataTexture(decoded.data, decoded.width, decoded.height, RGBAFormat, UnsignedByteType);
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

const mapWrap = (w: number | undefined): Wrapping =>
  w === 33071 ? ClampToEdgeWrapping : w === 33648 ? MirroredRepeatWrapping : RepeatWrapping;

const mapMag = (f: number | undefined): MagnificationTextureFilter => (f === 9728 ? NearestFilter : LinearFilter);

function mapMin(f: number | undefined): MinificationTextureFilter {
  switch (f ?? 0) {
    case 9728: return NearestFilter;
    case 9729: return LinearFilter;
    case 9984: return NearestMipmapNearestFilter;
    case 9985: return LinearMipmapNearestFilter;
    case 9986: return NearestMipmapLinearFilter;
    default: return LinearMipmapLinearFilter;
  }
}

function applyGltfSampler(tex: DataTexture, sampler: unknown): void {
  if (!Predicate.isObject(sampler)) {
    tex.wrapS = RepeatWrapping; tex.wrapT = RepeatWrapping;
    tex.magFilter = LinearFilter; tex.minFilter = LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    return;
  }
  tex.wrapS = mapWrap(typeof sampler.wrapS === "number" ? sampler.wrapS : undefined);
  tex.wrapT = mapWrap(typeof sampler.wrapT === "number" ? sampler.wrapT : undefined);
  tex.magFilter = mapMag(typeof sampler.magFilter === "number" ? sampler.magFilter : undefined);
  tex.minFilter = mapMin(typeof sampler.minFilter === "number" ? sampler.minFilter : undefined);
  tex.generateMipmaps = tex.minFilter !== NearestFilter && tex.minFilter !== LinearFilter;
}

function resolveGltfImageIndex(texDef: unknown): number | undefined {
  if (!Predicate.isObject(texDef)) return undefined;
  if (Predicate.isObject(texDef.extensions) && Predicate.isObject(texDef.extensions.EXT_texture_webp) && typeof texDef.extensions.EXT_texture_webp.source === "number") {
    return texDef.extensions.EXT_texture_webp.source;
  }
  return typeof texDef.source === "number" ? texDef.source : undefined;
}

export async function loadGlbHeadless(glbPath: string): Promise<{ readonly scene: Group; readonly animations: ReadonlyArray<AnimationClip> }> {
  const raw = readFileSync(glbPath);
  const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  // Register headless Bun DataTexture decoder for ALL embedded GLB textures (PNG, JPG, WebP + EXT_texture_webp)!
  loader.register((parser) => ({
    name: "EXT_texture_webp",
    loadTexture: (textureIndex: number) => {
      const json: unknown = parser.json;
      if (!Predicate.isObject(json) || !Array.isArray(json.textures) || !Array.isArray(json.images)) return null;
      const texDef: unknown = json.textures[textureIndex];
      const imgIdx = resolveGltfImageIndex(texDef);
      if (imgIdx === undefined) return null;
      const imgDef: unknown = json.images[imgIdx];
      if (!Predicate.isObject(imgDef) || typeof imgDef.bufferView !== "number") return null;
      const bvIndex = imgDef.bufferView;
      const samplerIdx = Predicate.isObject(texDef) && typeof texDef.sampler === "number" ? texDef.sampler : undefined;
      const sampler: unknown = samplerIdx !== undefined && Array.isArray(json.samplers) ? json.samplers[samplerIdx] : undefined;
      return (async () => {
        const bv: unknown = await parser.getDependency("bufferView", bvIndex);
        if (!(bv instanceof ArrayBuffer)) throw new RangeError(`Failed to read GLB texture bufferView ${String(bvIndex)}`);
        const tex = await decodeImageToDataTexture(new Uint8Array(bv));
        applyGltfSampler(tex, sampler);
        tex.needsUpdate = true;
        return tex;
      })();
    },
  }));
  return new Promise<{ readonly scene: Group; readonly animations: ReadonlyArray<AnimationClip> }>((ok, fail) => {
    loader.parse(ab, "", (gltf) => { ok({ scene: gltf.scene, animations: gltf.animations }); }, fail);
  });
}

export function awaitNextFrame(): Promise<void> {
  return new Promise((ok) => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => { ok(); });
    else setTimeout(ok, 16);
  });
}

interface DawnDeviceLike {
  createTexture(desc: { readonly size: readonly [number, number]; readonly format: GPUTextureFormat; readonly usage: number }): unknown;
  createBuffer(desc: { readonly size: number; readonly usage: number }): unknown;
  createCommandEncoder(): unknown;
  readonly queue: { submit(cmds: ReadonlyArray<unknown>): void; onSubmittedWorkDone?(): Promise<void> };
  destroy?(): void;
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

const dedupedRoots = new Set<string>();

/** Deduplicates `three` and `pixi.js` imports to the consumer project's `node_modules` (prevents dual-instance bugs under `link:`!). */
export function installPeerDedupe(entryPath: string): void {
  const abs = resolve(entryPath);
  if (dedupedRoots.has(abs)) return;
  const bunObj: unknown = globalThis.Bun;
  if (!Predicate.isObject(bunObj) || typeof bunObj.plugin !== "function") return;
  const req = createRequire(abs);
  dedupedRoots.add(abs);
  bunObj.plugin({
    name: `kairos-peer-dedupe:${abs}`,
    setup(build: { onResolve(opts: { filter: RegExp }, cb: (args: { path: string }) => { path: string } | undefined): void }): void {
      build.onResolve({ filter: /^(three|pixi\.js)(\/.*)?$/u }, (args) => {
        try { return { path: req.resolve(args.path) }; } catch { return undefined; }
      });
    },
  });
}

function resolveDawnPath(entryPath: string): string | undefined {
  const pkgName = "bun-webgpu";
  for (const base of [resolve(entryPath), join(process.cwd(), "package.json")]) {
    try { return createRequire(base).resolve(pkgName); } catch { /* next */ }
  }
  return undefined;
}

async function loadBunWebGpu(entryPath: string): Promise<unknown> {
  const resolved = resolveDawnPath(entryPath);
  if (resolved !== undefined) return import(pathToFileURL(resolved).href);
  const pkgName = "bun-webgpu";
  return import(pkgName).catch(() => {
    throw new RangeError('Dawn commands require optional "bun-webgpu" (install in consumer project or scratch dir; never needed for bun test)');
  });
}

export interface RgbaOverlay {
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface FramebufferTarget {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly bgra: boolean;
  readonly bytesPerRow: number;
}

/** Straight-alpha composites an RGBA8 overlay (e.g. HUD/SVG raster) over a Dawn BGRA/RGBA framebuffer in-place (zero Chrome!). */
export function compositeRgbaOver(dst: FramebufferTarget, overlay: RgbaOverlay): void {
  const maxW = Math.min(dst.width, overlay.width);
  const maxH = Math.min(dst.height, overlay.height);
  const rOff = dst.bgra ? 2 : 0;
  const bOff = dst.bgra ? 0 : 2;
  for (let y = 0; y < maxH; y += 1) {
    const dRow = y * dst.bytesPerRow;
    const sRow = y * overlay.width * 4;
    for (let x = 0; x < maxW; x += 1) {
      const s = sRow + x * 4;
      const sa = (overlay.rgba[s + 3] ?? 0) / 255;
      if (sa <= 0) continue;
      const d = dRow + x * 4;
      const inv = 1 - sa;
      dst.bytes[d + rOff] = Math.round((overlay.rgba[s] ?? 0) * sa + (dst.bytes[d + rOff] ?? 0) * inv);
      dst.bytes[d + 1] = Math.round((overlay.rgba[s + 1] ?? 0) * sa + (dst.bytes[d + 1] ?? 0) * inv);
      dst.bytes[d + bOff] = Math.round((overlay.rgba[s + 2] ?? 0) * sa + (dst.bytes[d + bOff] ?? 0) * inv);
      dst.bytes[d + 3] = 255;
    }
  }
}

/** Rasterizes an SVG string into RGBA8 pixels via ImageMagick (`magick`) + `decodeViaBunImage` without Chrome! */
export async function rasterizeSvgToRgba(svg: string, width: number, height: number): Promise<DecodedRgba> {
  const res = spawnSync("magick", ["-background", "none", "-size", `${String(width)}x${String(height)}`, "svg:-", "png32:-"], {
    input: Buffer.from(svg, "utf8"),
    maxBuffer: width * height * 4 + 1_048_576,
  });
  if (res.status !== 0 || !(res.stdout instanceof Uint8Array) || res.stdout.byteLength === 0) {
    const errText = res.stderr instanceof Uint8Array ? Buffer.from(res.stderr).toString("utf8").trim() : "magick failed";
    throw new RangeError(`SVG overlay rasterization failed (requires ImageMagick 'magick'): ${errText}`);
  }
  return decodeViaBunImage(new Uint8Array(res.stdout));
}

export interface DawnHost {
  readonly canvas: HTMLCanvasElement;
  readonly adapter: GPUAdapter;
  readonly device: GPUDevice;
  readonly width: number;
  readonly height: number;
  readPixels(): Promise<{ readonly bytes: Uint8Array; readonly bgra: boolean; readonly bytesPerRow: number }>;
  close(): void;
}

function isCanvasLike(v: unknown): v is HTMLCanvasElement {
  return Predicate.isObject(v) && typeof v.getContext === "function";
}

function isGpuAdapterLike(v: unknown): v is GPUAdapter {
  return Predicate.isObject(v) && typeof v.requestDevice === "function";
}

function isGpuDeviceLike(v: unknown): v is GPUDevice {
  return isDawnDevice(v);
}

const setGlobal = (k: string, v: unknown): void => { Reflect.set(globalThis, k, v); };

export async function openDawnHost(resolveFrom: string, width: number, height: number): Promise<DawnHost> {
  const dawnMod = await loadBunWebGpu(resolveFrom);
  if (!Predicate.isObject(dawnMod) || typeof dawnMod.setupGlobals !== "function") {
    throw new RangeError("bun-webgpu module does not export setupGlobals()");
  }
  await dawnMod.setupGlobals();

  const timers = new Set<ReturnType<typeof setTimeout>>();
  const life = { closed: false };
  if (!("self" in globalThis)) setGlobal("self", globalThis);
  if (!("window" in globalThis)) setGlobal("window", globalThis);
  if (!("GPURenderBundleEncoder" in globalThis)) setGlobal("GPURenderBundleEncoder", function GPURenderBundleEncoder() {});
  setGlobal("requestAnimationFrame", (cb: (now: number) => void) => {
    if (life.closed) return 0;
    const t = setTimeout(() => { timers.delete(t); if (!life.closed) cb(performance.now()); }, 16);
    timers.add(t);
    return t;
  });
  setGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => { clearTimeout(id); timers.delete(id); });

  const gpuNav = globalThis.navigator;
  if (!Predicate.isObject(gpuNav) || !Predicate.isObject(gpuNav.gpu) || typeof gpuNav.gpu.requestAdapter !== "function") {
    throw new RangeError("Dawn WebGPU adapter unavailable on this host");
  }
  const adapter: unknown = await gpuNav.gpu.requestAdapter();
  if (!isGpuAdapterLike(adapter)) {
    throw new RangeError("No WebGPU adapter returned by Dawn");
  }
  const rawDevice: unknown = await adapter.requestDevice();
  if (!isGpuDeviceLike(rawDevice)) throw new RangeError("Invalid GPUDevice returned by Dawn");
  const device = rawDevice;

  const state: { texture: unknown; format: GPUTextureFormat } = { texture: undefined, format: "bgra8unorm" };
  const ctx = {
    configure(cfg: { readonly format?: GPUTextureFormat }): void {
      state.format = cfg.format ?? "bgra8unorm";
      state.texture = device.createTexture({ size: [width, height], format: state.format, usage: 0x10 | 0x01 | 0x04 });
    },
    unconfigure(): void {},
    getCurrentTexture: () => state.texture,
    getConfiguration: () => null,
  };
  const rawCanvas = {
    width, height, style: {},
    getContext: () => ctx,
    addEventListener(): void {}, removeEventListener(): void {}, setAttribute(): void {},
  };
  if (!isCanvasLike(rawCanvas)) throw new RangeError("Failed to construct Dawn canvas shim");

  return {
    canvas: rawCanvas,
    adapter,
    device,
    width,
    height,
    async readPixels() {
      if (state.texture === undefined) throw new RangeError("No rendered WebGPU texture to capture");
      const bpr = Math.ceil((width * 4) / 256) * 256;
      const buf: unknown = device.createBuffer({ size: bpr * height, usage: 1 | 8 });
      if (!Predicate.isObject(buf) || typeof buf.mapAsync !== "function" || typeof buf.getMappedRange !== "function" || typeof buf.unmap !== "function") {
        throw new RangeError("Invalid readback GPUBuffer");
      }
      const enc: unknown = device.createCommandEncoder();
      if (!Predicate.isObject(enc) || typeof enc.copyTextureToBuffer !== "function" || typeof enc.finish !== "function") {
        throw new RangeError("Invalid GPUCommandEncoder");
      }
      enc.copyTextureToBuffer({ texture: state.texture }, { buffer: buf, bytesPerRow: bpr }, [width, height]);
      device.queue.submit([enc.finish()]);
      await buf.mapAsync(1);
      const range: unknown = buf.getMappedRange();
      if (!(range instanceof ArrayBuffer)) throw new RangeError("Expected ArrayBuffer from getMappedRange()");
      const copy = new Uint8Array(range).slice();
      buf.unmap();
      if (typeof buf.destroy === "function") buf.destroy();
      return { bytes: copy, bgra: state.format.startsWith("bgra"), bytesPerRow: bpr };
    },
    close(): void {
      life.closed = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      device.destroy();
    },
  };
}
