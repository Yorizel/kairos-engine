// kairos/client/renderer — WebGPU-first Three.js r188 renderer (Reversed-Z, safe device-lost) & generation-safe RenderLoop.

import type { PerspectiveCamera, Scene } from "three";
import { WebGPURenderer } from "three/webgpu";

export type RendererBackend = "webgpu" | "webgl2";

export interface KairosRendererOptions {
  readonly container: HTMLElement;
  readonly antialias?: boolean;
  readonly reversedDepthBuffer?: boolean;
  readonly maxPixelRatio?: number;
  readonly onDeviceLost?: (reason: string) => void;
}

export interface KairosRenderer {
  readonly renderer: WebGPURenderer;
  readonly backend: RendererBackend;
  readonly canvas: HTMLCanvasElement;
  render(scene: Scene, camera: PerspectiveCamera): void;
  resize(width: number, height: number, camera?: PerspectiveCamera): void;
  dispose(): void;
}

function detectBackend(renderer: WebGPURenderer): RendererBackend {
  const backend: unknown = renderer.backend;
  if (typeof backend === "object" && backend !== null && "isWebGPUBackend" in backend && backend.isWebGPUBackend === true) {
    return "webgpu";
  }
  return "webgl2";
}

export async function createKairosRenderer(options: KairosRendererOptions): Promise<KairosRenderer> {
  const maxDpr = options.maxPixelRatio ?? 2;
  const renderer = new WebGPURenderer({
    antialias: options.antialias ?? true,
    reversedDepthBuffer: options.reversedDepthBuffer ?? true,
  });
  renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, maxDpr));

  const initW = Math.max(1, options.container.clientWidth || globalThis.innerWidth || 1280);
  const initH = Math.max(1, options.container.clientHeight || globalThis.innerHeight || 720);
  renderer.setSize(initW, initH, false);
  await renderer.init();

  const canvas = renderer.domElement;
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.display = "block";
  options.container.append(canvas);

  const prevDeviceLost = renderer.onDeviceLost;
  if (options.onDeviceLost !== undefined) {
    const userHandler = options.onDeviceLost;
    renderer.onDeviceLost = (info: Parameters<typeof prevDeviceLost>[0]): void => {
      prevDeviceLost.call(renderer, info);
      userHandler(info.reason ?? info.message);
    };
  }

  return {
    renderer,
    backend: detectBackend(renderer),
    canvas,
    render(scene: Scene, camera: PerspectiveCamera): void {
      renderer.render(scene, camera);
    },
    resize(width: number, height: number, camera?: PerspectiveCamera): void {
      const w = Math.max(1, Math.floor(width));
      const h = Math.max(1, Math.floor(height));
      renderer.setSize(w, h, false);
      if (camera !== undefined) {
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
      }
    },
    dispose(): void {
      void renderer.dispose();
      canvas.remove();
    },
  };
}

export interface RenderLoop {
  start(): void;
  stop(): void;
  readonly running: boolean;
}

export function createRenderLoop(onFrame: (dtSec: number, nowMs: number) => void): RenderLoop {
  const state = { active: false, rafId: 0, lastMs: 0, gen: 0 };
  const isCurrent = (expectedGen: number): boolean => state.active && state.gen === expectedGen;

  function schedule(expectedGen: number): void {
    state.rafId = requestAnimationFrame((nowMs: number) => {
      if (!isCurrent(expectedGen)) return;
      const rawDt = state.lastMs === 0 ? 1 / 60 : (nowMs - state.lastMs) / 1000;
      state.lastMs = nowMs;
      const clampedDt = Math.max(0, Math.min(0.1, rawDt));
      onFrame(clampedDt, nowMs);
      if (isCurrent(expectedGen)) schedule(expectedGen);
    });
  }

  return {
    get running(): boolean {
      return state.active;
    },
    start(): void {
      if (state.active) return;
      state.active = true;
      state.lastMs = 0;
      state.gen += 1;
      schedule(state.gen);
    },
    stop(): void {
      if (!state.active) return;
      state.active = false;
      state.gen += 1;
      cancelAnimationFrame(state.rafId);
    },
  };
}
