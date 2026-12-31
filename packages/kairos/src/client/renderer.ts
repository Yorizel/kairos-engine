// kairos/client/renderer — WebGPURenderer (three/webgpu, Reversed-Z, WebGL2 fallback logging, preserved device.lost guard), CameraOrigin, RenderLoop.

import { WebGPURenderer } from "three/webgpu";
import { AmbientLight, DirectionalLight, PerspectiveCamera, Scene } from "three";

export type RenderBackendKind = "webgpu" | "webgl2";

export interface CameraOrigin {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  set(x: number, y: number, z: number): void;
  toLocalX(worldX: number): number;
  toLocalY(worldY: number): number;
  toLocalZ(worldZ: number): number;
}

export function makeCameraOrigin(x = 0, y = 0, z = 0): CameraOrigin {
  let ox = x;
  let oy = y;
  let oz = z;
  return {
    get x(): number {
      return ox;
    },
    get y(): number {
      return oy;
    },
    get z(): number {
      return oz;
    },
    set(nx: number, ny: number, nz: number): void {
      if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
        throw new RangeError("CameraOrigin coordinates must be finite");
      }
      ox = nx;
      oy = ny;
      oz = nz;
    },
    toLocalX: (worldX) => worldX - ox,
    toLocalY: (worldY) => worldY - oy,
    toLocalZ: (worldZ) => worldZ - oz,
  };
}

export interface RendererOptions {
  readonly canvas: HTMLCanvasElement;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio?: number;
  readonly antialias?: boolean;
  readonly reversedDepth?: boolean;
  readonly onBackend?: (backend: RenderBackendKind) => void;
  readonly onDeviceLost?: (info: { readonly api: string; readonly message: string; readonly reason: string | null }) => void;
}

export interface KairosRenderer {
  readonly renderer: WebGPURenderer;
  readonly backend: RenderBackendKind;
  readonly origin: CameraOrigin;
  resize(width: number, height: number, pixelRatio?: number): void;
  render(scene: Scene, camera: PerspectiveCamera): void;
  dispose(): Promise<void>;
}

function detectBackend(renderer: WebGPURenderer): RenderBackendKind {
  return "isWebGPUBackend" in renderer.backend && renderer.backend.isWebGPUBackend === true ? "webgpu" : "webgl2";
}

export async function createKairosRenderer(options: RendererOptions): Promise<KairosRenderer> {
  const renderer = new WebGPURenderer({
    canvas: options.canvas,
    antialias: options.antialias ?? true,
    reversedDepthBuffer: options.reversedDepth ?? true,
  });
  // Preserve Three.js internal onDeviceLost guard AND attach BEFORE init()
  const originalOnDeviceLost = renderer.onDeviceLost.bind(renderer);
  renderer.onDeviceLost = (info): void => {
    originalOnDeviceLost(info);
    options.onDeviceLost?.({ api: info.api, message: info.message, reason: info.reason });
  };

  renderer.setPixelRatio(Math.min(2, options.pixelRatio ?? 1));
  renderer.setSize(options.width, options.height, false);
  await renderer.init();

  const backend = detectBackend(renderer);
  options.onBackend?.(backend);

  const origin = makeCameraOrigin();
  let disposed = false;

  return {
    renderer,
    backend,
    origin,
    resize(width: number, height: number, pixelRatio?: number): void {
      if (disposed) return;
      if (pixelRatio !== undefined) renderer.setPixelRatio(Math.min(2, pixelRatio));
      renderer.setSize(width, height, false);
    },
    render(scene: Scene, camera: PerspectiveCamera): void {
      if (!disposed) renderer.render(scene, camera);
    },
    dispose(): Promise<void> {
      if (disposed) return Promise.resolve();
      disposed = true;
      return renderer.dispose();
    },
  };
}

export interface RenderLoop {
  start(): void;
  stop(): void;
  readonly running: boolean;
}

export function createRenderLoop(onFrame: (dtSec: number, nowMs: number) => void): RenderLoop {
  let active = false;
  let rafId = 0;
  let lastMs = 0;
  let gen = 0;

  function schedule(expectedGen: number): void {
    rafId = requestAnimationFrame((nowMs: number) => {
      if (!active || gen !== expectedGen) return;
      const rawDt = lastMs === 0 ? 1 / 60 : (nowMs - lastMs) / 1000;
      lastMs = nowMs;
      const clampedDt = Math.max(0, Math.min(0.1, rawDt));
      onFrame(clampedDt, nowMs);
      if (active && gen === expectedGen) schedule(expectedGen);
    });
  }

  return {
    get running(): boolean {
      return active;
    },
    start(): void {
      if (active) return;
      active = true;
      lastMs = 0;
      gen += 1;
      schedule(gen);
    },
    stop(): void {
      if (!active) return;
      active = false;
      gen += 1;
      cancelAnimationFrame(rafId);
    },
  };
}

export { AmbientLight, DirectionalLight, PerspectiveCamera, Scene };
