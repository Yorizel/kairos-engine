// Internal browser preview harness for `kairos dev --entry <file>` (auto-mounts createScene / createScene2d / view2d / model / cues / zero-arg Object3D default!).

import { Predicate } from "effect";
import type { VfxOp } from "../client/vfx.ts";

function hasZeroArgDefault(mod: Record<string, unknown>): boolean {
  return typeof mod.default === "function" && mod.default.length === 0;
}

function showHarnessNotice(message: string): void {
  const host = document.getElementById("app") ?? document.body;
  if (host.childElementCount > 0 || document.querySelector("canvas") !== null) return;
  const pre = document.createElement("pre");
  pre.style.cssText = "margin:24px;padding:16px;color:#f3b562;background:#151924;border:1px solid #2e374d;font:13px/1.5 monospace;white-space:pre-wrap;";
  pre.textContent = message;
  host.appendChild(pre);
}

async function mount2dPreview(factory: (renderer: unknown) => unknown): Promise<void> {
  const { makeRenderer } = await import("../client-2d/renderer.ts");
  const { Container } = await import("pixi.js");
  const container = document.getElementById("app") ?? document.body;
  const kr = await makeRenderer({ container, width: window.innerWidth, height: window.innerHeight, drs: false, autoResize: true });
  const built = await Promise.resolve(factory(kr.renderer));
  const root = built instanceof Container ? built : Predicate.isObject(built) && built.root instanceof Container ? built.root : undefined;
  if (root === undefined) throw new RangeError("2D preview export must return a PixiJS Container or { root }");
  const loop = (): void => { kr.render(root); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
}

async function mount3dPreview(build: () => unknown): Promise<void> {
  const { Box3, Color, Object3D, PerspectiveCamera, Scene, Vector3 } = await import("three/webgpu");
  const { makeRenderer } = await import("../client/renderer.ts");
  const { makeLightRig } = await import("../client/light.ts");
  const container = document.getElementById("app") ?? document.body;
  const kr = await makeRenderer({ container, width: window.innerWidth, height: window.innerHeight, drs: false, autoResize: true });
  const built = await Promise.resolve(build());
  const scene = built instanceof Scene ? built : Predicate.isObject(built) && built.scene instanceof Scene ? built.scene : new Scene();
  const customCam = Predicate.isObject(built) && built.camera instanceof PerspectiveCamera ? built.camera : undefined;
  const camera = customCam ?? new PerspectiveCamera(50, window.innerWidth / Math.max(1, window.innerHeight), 0.1, 500);
  if (!(built instanceof Scene) && !(Predicate.isObject(built) && built.scene instanceof Scene)) {
    scene.background = new Color(0x131722);
    makeLightRig(scene, { env: true });
    if (built instanceof Object3D) {
      scene.add(built);
      const box = new Box3().setFromObject(built);
      const center = box.getCenter(new Vector3());
      const radius = Math.max(0.5, box.getSize(new Vector3()).length() * 0.5);
      const dist = Math.max(2.5, radius * 2.8);
      camera.near = Math.max(0.05, radius * 0.005);
      camera.far = Math.max(200, radius * 12);
      camera.updateProjectionMatrix();
      camera.position.set(center.x + dist * 0.7, center.y + dist * 0.45, center.z + dist * 0.85);
      camera.lookAt(center);
    }
  }
  const clock = { last: performance.now() };
  const loop = (now: number): void => {
    const dt = Math.min(0.05, Math.max(0, (now - clock.last) / 1000));
    clock.last = now;
    if (Predicate.isObject(built) && typeof built.step === "function") built.step(dt);
    kr.render(scene, camera);
    requestAnimationFrame(loop);
  };
  window.addEventListener("resize", () => { kr.resize(window.innerWidth, window.innerHeight, camera); });
  requestAnimationFrame(loop);
}

async function mountCuesPreview(rawCues: Record<string, unknown>, rawTextures?: unknown): Promise<void> {
  const { Color, PerspectiveCamera, Scene, Texture } = await import("three/webgpu");
  const { makeLightRig } = await import("../client/light.ts");
  const { makeVfx } = await import("../client/vfx.ts");
  const entries = Object.entries(rawCues).filter((pair): pair is [string, ReadonlyArray<VfxOp>] => Array.isArray(pair[1]));
  if (entries.length === 0) {
    showHarnessNotice("[kairos dev --entry] `cues` export has no VFX op arrays to preview.");
    return;
  }
  const textures: Record<string, InstanceType<typeof Texture>> = {};
  if (Predicate.isObject(rawTextures)) {
    for (const [k, v] of Object.entries(rawTextures)) {
      if (v instanceof Texture) textures[k] = v;
    }
  }
  await mount3dPreview(() => {
    const scene = new Scene();
    scene.background = new Color(0x10141f);
    makeLightRig(scene, { env: true });
    const camera = new PerspectiveCamera(50, window.innerWidth / Math.max(1, window.innerHeight), 0.1, 200);
    camera.position.set(0, 2.2, 5.5);
    camera.lookAt(0, 0.7, 0);
    const vfx = makeVfx({ scene, ...(Object.keys(textures).length === 0 ? {} : { textures }) });
    const st = { timer: 1.2, cursor: 0 };
    return {
      scene,
      camera,
      step(dt: number): void {
        st.timer += dt;
        if (st.timer >= 1.2) {
          st.timer = 0;
          const pair = entries[st.cursor % entries.length];
          st.cursor += 1;
          if (pair !== undefined) vfx.play(pair[1], { x: 0, y: 0.6, z: 0, normal: { x: 0, y: 1, z: 0 } });
        }
        vfx.step(dt, camera);
      },
    };
  });
}

/** Auto-mounts an isolated preview module in `kairos dev --entry <file>`; plain side-effect scripts run as-is on import. */
export async function mountPreviewEntry(mod: Record<string, unknown>): Promise<void> {
  if (typeof mod.createScene === "function") { const fn = mod.createScene; await mount3dPreview(() => fn()); return; }
  if (typeof mod.createScene2d === "function") { const fn = mod.createScene2d; await mount2dPreview((r) => fn(r)); return; }
  if (typeof mod.view2d === "function") { const fn = mod.view2d; await mount2dPreview((r) => fn(r)); return; }
  if (typeof mod.model === "function") { const fn = mod.model; await mount3dPreview(() => fn()); return; }
  if (Predicate.isObject(mod.cues)) { await mountCuesPreview(mod.cues, mod.textures); return; }
  if (hasZeroArgDefault(mod) && typeof mod.default === "function") {
    const fn = mod.default;
    const { Object3D } = await import("three/webgpu");
    const candidate = await Promise.resolve(fn());
    if (candidate instanceof Object3D) { await mount3dPreview(() => candidate); return; }
  }
  const keys = Object.keys(mod);
  if (keys.length > 0) {
    showHarnessNotice(`[kairos dev --entry] No previewable export found (expected createScene, createScene2d, view2d, model, cues, or 0-arg Object3D default).\nExports found: ${keys.join(", ")}`);
  }
}
