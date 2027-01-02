// Internal lazy/declarative SpriteAsset resolver for `kairos/pixi` `makeStage`:
// Pull-based Texture/URL/builder resolution, GPU `warm(renderer)`, ownership tracking, and zero-`[BindGroup]`-warning disposal.

import { Assets, BindGroup, Texture, type TextureSource } from "pixi.js";
import type { PixiRenderer } from "./renderer.ts";

export type SpriteSource = Texture | string | (() => Texture);

export interface SpriteAssetSourceSpec {
  readonly id: string;
  readonly texture: SpriteSource;
  readonly frames?: ReadonlyArray<SpriteSource> | (() => ReadonlyArray<Texture>);
  readonly flashTexture?: SpriteSource;
}

const isChangeListener = (v: unknown): v is (...args: unknown[]) => void => typeof v === "function";

function detachStaleBindGroupListeners(source: TextureSource): void {
  const fn: unknown = Reflect.get(BindGroup.prototype, "onResourceChange");
  if (!isChangeListener(fn)) return;
  source.off("change", fn);
  source.style.off("change", fn);
}

type SlotStatus = "idle" | "loading" | "ready" | "error";

interface TextureSlot {
  readonly assetId: string;
  readonly source: SpriteSource;
  status: SlotStatus;
  texture: Texture | undefined;
  owned: boolean;
  fromUrl: boolean;
  promise: Promise<Texture> | undefined;
  error: unknown;
  errorSurfaced: boolean;
}

interface FramesSlot {
  readonly assetId: string;
  readonly spec: ReadonlyArray<SpriteSource> | (() => ReadonlyArray<Texture>);
  readonly itemSlots: ReadonlyArray<TextureSlot> | undefined;
  status: SlotStatus;
  textures: ReadonlyArray<Texture> | undefined;
  owned: boolean;
  error: unknown;
  errorSurfaced: boolean;
}

export interface StageAssetEntry {
  readonly main: TextureSlot;
  readonly flash: TextureSlot | undefined;
  readonly frames: FramesSlot | undefined;
}

export interface StageAssetRegistry {
  resolveMain(assetIndex: number): Texture | undefined;
  resolveFlash(assetIndex: number): Texture | undefined;
  resolveFrame(assetIndex: number, frameIndex: number): Texture | undefined;
  warm(renderer?: PixiRenderer): Promise<void>;
  dispose(): void;
}

function makeTextureSlot(assetId: string, source: SpriteSource): TextureSlot {
  if (source instanceof Texture) {
    return { assetId, source, status: "ready", texture: source, owned: false, fromUrl: false, promise: undefined, error: undefined, errorSurfaced: false };
  }
  return { assetId, source, status: "idle", texture: undefined, owned: false, fromUrl: typeof source === "string", promise: undefined, error: undefined, errorSurfaced: false };
}

function makeFramesSlot(assetId: string, spec: ReadonlyArray<SpriteSource> | (() => ReadonlyArray<Texture>) | undefined): FramesSlot | undefined {
  if (spec === undefined) return undefined;
  if (typeof spec === "function") {
    return { assetId, spec, itemSlots: undefined, status: "idle", textures: undefined, owned: false, error: undefined, errorSurfaced: false };
  }
  return { assetId, spec, itemSlots: spec.map((s) => makeTextureSlot(assetId, s)), status: "idle", textures: undefined, owned: false, error: undefined, errorSurfaced: false };
}

function defaultLoadTexture(url: string): Promise<Texture> {
  return Assets.load<Texture>(url);
}

function disposeOwnedTextures(owned: ReadonlyArray<Texture>): void {
  const seenSources = new Set<TextureSource>();
  for (const tex of owned) {
    if (tex.destroyed || tex === Texture.EMPTY || tex === Texture.WHITE) continue;
    const src = tex.source;
    const isBuiltIn = src === Texture.EMPTY.source || src === Texture.WHITE.source;
    const destroySource = !isBuiltIn && !src.destroyed && !seenSources.has(src);
    if (destroySource) {
      seenSources.add(src);
      src.unload();
      detachStaleBindGroupListeners(src);
    }
    tex.destroy(destroySource);
  }
}

function unloadBorrowedUrlSources(borrowed: ReadonlyArray<Texture>, ownedSources: ReadonlySet<TextureSource>): void {
  const unloaded = new Set<TextureSource>();
  for (const tex of borrowed) {
    if (tex.destroyed) continue;
    const src = tex.source;
    if (src.destroyed || ownedSources.has(src) || unloaded.has(src)) continue;
    unloaded.add(src);
    src.unload();
  }
}

export function createStageAssetRegistry(
  assets: ReadonlyArray<SpriteAssetSourceSpec>,
  opts: {
    readonly load?: (url: string) => Promise<Texture>;
    readonly onLoadError?: (url: string, error: unknown) => void;
  },
): StageAssetRegistry {
  const seenIds = new Set<string>();
  const entries: StageAssetEntry[] = [];
  for (const a of assets) {
    if (seenIds.has(a.id)) throw new RangeError(`Duplicate SpriteAsset id "${a.id}"`);
    seenIds.add(a.id);
    entries.push({
      main: makeTextureSlot(a.id, a.texture),
      flash: a.flashTexture === undefined ? undefined : makeTextureSlot(a.id, a.flashTexture),
      frames: makeFramesSlot(a.id, a.frames),
    });
  }

  const loader = opts.load ?? defaultLoadTexture;
  const life = { disposed: false };
  const isDisposed = (): boolean => life.disposed;

  function failSlot(slot: TextureSlot, label: string, err: unknown): void {
    slot.status = "error";
    slot.error = err;
    slot.errorSurfaced = false;
    slot.promise = undefined;
    opts.onLoadError?.(label, err);
  }

  function startUrlLoad(slot: TextureSlot, url: string): Promise<Texture> {
    slot.status = "loading";
    let raw: Promise<Texture>;
    try {
      raw = loader(url);
    } catch (err: unknown) {
      raw = Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    const p = raw.then(
      (tex) => {
        if (life.disposed) return tex;
        slot.texture = tex;
        slot.owned = false;
        slot.status = "ready";
        slot.error = undefined;
        slot.promise = undefined;
        return tex;
      },
      (err: unknown) => {
        if (!life.disposed) failSlot(slot, url, err);
        throw err;
      },
    );
    slot.promise = p;
    return p;
  }

  function pullSlot(slot: TextureSlot): Texture | undefined {
    if (life.disposed) return undefined;
    if (slot.status === "ready") return slot.texture;
    if (slot.status === "error") {
      if (opts.onLoadError === undefined && !slot.errorSurfaced) {
        slot.errorSurfaced = true;
        throw slot.error;
      }
      return undefined;
    }
    if (slot.status === "loading") return undefined;
    if (typeof slot.source === "function") {
      try {
        const built = slot.source();
        slot.texture = built;
        slot.owned = true;
        slot.status = "ready";
        return built;
      } catch (err: unknown) {
        failSlot(slot, slot.assetId, err);
        if (opts.onLoadError === undefined) { slot.errorSurfaced = true; throw err; }
        return undefined;
      }
    }
    if (typeof slot.source === "string") {
      void startUrlLoad(slot, slot.source).catch(() => undefined);
    }
    return undefined;
  }

  function warmSlot(slot: TextureSlot): Promise<Texture> {
    if (slot.status === "error") {
      slot.status = "idle";
      slot.error = undefined;
      slot.errorSurfaced = false;
    }
    if (slot.status === "ready" && slot.texture !== undefined) return Promise.resolve(slot.texture);
    if (slot.status === "loading" && slot.promise !== undefined) return slot.promise;
    if (typeof slot.source === "function") {
      try {
        const built = slot.source();
        slot.texture = built;
        slot.owned = true;
        slot.status = "ready";
        return Promise.resolve(built);
      } catch (err: unknown) {
        failSlot(slot, slot.assetId, err);
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
    if (typeof slot.source === "string") return startUrlLoad(slot, slot.source);
    return Promise.resolve(slot.source);
  }

  function pullFrames(slot: FramesSlot, frameIndex: number): Texture | undefined {
    if (life.disposed) return undefined;
    if (slot.itemSlots !== undefined) {
      const item = slot.itemSlots[frameIndex];
      return item === undefined ? undefined : pullSlot(item);
    }
    if (slot.status === "error") {
      if (opts.onLoadError === undefined && !slot.errorSurfaced) {
        slot.errorSurfaced = true;
        throw slot.error;
      }
      return undefined;
    }
    if (slot.status === "idle" && typeof slot.spec === "function") {
      try {
        slot.textures = slot.spec();
        slot.owned = true;
        slot.status = "ready";
      } catch (err: unknown) {
        slot.status = "error";
        slot.error = err;
        slot.errorSurfaced = false;
        opts.onLoadError?.(slot.assetId, err);
        if (opts.onLoadError === undefined) { slot.errorSurfaced = true; throw err; }
        return undefined;
      }
    }
    return slot.textures?.[frameIndex];
  }

  function collectSlotTextures(owned: Texture[], borrowedUrls: Texture[]): void {
    const visit = (slot: TextureSlot): void => {
      if (slot.texture === undefined) return;
      if (slot.owned) owned.push(slot.texture);
      else if (slot.fromUrl) borrowedUrls.push(slot.texture);
    };
    for (const e of entries) {
      visit(e.main);
      if (e.flash !== undefined) visit(e.flash);
      if (e.frames?.itemSlots !== undefined) {
        for (const item of e.frames.itemSlots) visit(item);
      } else if (e.frames?.textures !== undefined && e.frames.owned) {
        for (const tex of e.frames.textures) owned.push(tex);
      }
    }
  }

  function warmFramesBuilder(fs: FramesSlot, buildFn: () => ReadonlyArray<Texture>): Promise<ReadonlyArray<Texture>> {
    if (fs.status === "error") { fs.status = "idle"; fs.error = undefined; fs.errorSurfaced = false; }
    return Promise.resolve().then(() => {
      if (life.disposed) return [];
      if (fs.status === "ready" && fs.textures !== undefined) return fs.textures;
      try {
        const built = buildFn();
        fs.textures = built;
        fs.owned = true;
        fs.status = "ready";
        return built;
      } catch (err: unknown) {
        fs.status = "error";
        fs.error = err;
        fs.errorSurfaced = false;
        opts.onLoadError?.(fs.assetId, err);
        throw err;
      }
    });
  }

  function collectWarmTasks(): Array<Promise<ReadonlyArray<Texture>>> {
    const tasks: Array<Promise<ReadonlyArray<Texture>>> = [];
    for (const e of entries) {
      tasks.push(warmSlot(e.main).then((t) => [t]));
      if (e.flash !== undefined) tasks.push(warmSlot(e.flash).then((t) => [t]));
      if (e.frames?.itemSlots !== undefined) {
        for (const item of e.frames.itemSlots) tasks.push(warmSlot(item).then((t) => [t]));
      } else if (e.frames !== undefined && typeof e.frames.spec === "function") {
        tasks.push(warmFramesBuilder(e.frames, e.frames.spec));
      }
    }
    return tasks;
  }

  return {
    resolveMain(assetIndex): Texture | undefined {
      const e = entries[assetIndex - 1];
      return e === undefined ? undefined : pullSlot(e.main);
    },
    resolveFlash(assetIndex): Texture | undefined {
      const e = entries[assetIndex - 1];
      return e?.flash === undefined ? undefined : pullSlot(e.flash);
    },
    resolveFrame(assetIndex, frameIndex): Texture | undefined {
      const e = entries[assetIndex - 1];
      return e?.frames === undefined ? undefined : pullFrames(e.frames, frameIndex);
    },
    async warm(renderer?: PixiRenderer): Promise<void> {
      if (isDisposed()) return;
      const settled = await Promise.allSettled(collectWarmTasks());
      if (isDisposed()) return;
      const failures: unknown[] = [];
      const sources = new Set<TextureSource>();
      for (const r of settled) {
        if (r.status === "rejected") { failures.push(r.reason); continue; }
        for (const tex of r.value) {
          if (!tex.destroyed && !tex.source.destroyed) sources.add(tex.source);
        }
      }
      if (renderer !== undefined) {
        for (const src of sources) renderer.renderer.texture.initSource(src);
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, `Stage2d.warm() failed to load ${String(failures.length)} sprite asset(s)`);
      }
    },
    dispose(): void {
      life.disposed = true;
      const owned: Texture[] = [];
      const borrowedUrls: Texture[] = [];
      collectSlotTextures(owned, borrowedUrls);
      const ownedSources = new Set<TextureSource>(owned.map((t) => t.source));
      unloadBorrowedUrlSources(borrowedUrls, ownedSources);
      disposeOwnedTextures(owned);
    },
  };
}
