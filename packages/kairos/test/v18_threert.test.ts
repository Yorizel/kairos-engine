import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHudSurface, type HudCanvasLike, type HudPointerTarget, type HudRegion } from "kairos/client/hud";
import { isThreeRTRuntime, resolve3dDrs } from "kairos/client/renderer";
import { parseAppConfig } from "../src/cli/app.ts";
import { buildNativeTarget, resolveNativeOutDir, resolveThreeRTDir, slugifyAppName } from "../src/cli/native.ts";

const PKG_DIR = resolve(import.meta.dir, "..");

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

function makeHeadlessCanvas(): HudCanvasLike {
  return {
    width: 0,
    height: 0,
    getContext: (): CanvasRenderingContext2D | null => null,
  };
}

function makePointerHost(rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }): {
  readonly target: HudPointerTarget;
  dispatch(clientX: number, clientY: number): { readonly prevented: boolean; readonly stopped: boolean };
} {
  const listeners = new Set<(ev: Event) => void>();
  const target: HudPointerTarget = {
    addEventListener(_type, fn): void { listeners.add(fn); },
    removeEventListener(_type, fn): void { listeners.delete(fn); },
    getBoundingClientRect: () => rect,
  };
  return {
    target,
    dispatch(clientX: number, clientY: number): { readonly prevented: boolean; readonly stopped: boolean } {
      const flags = { prevented: false, stopped: false };
      const ev = new Event("pointerdown");
      Object.assign(ev, {
        clientX,
        clientY,
        preventDefault: (): void => { flags.prevented = true; },
        stopImmediatePropagation: (): void => { flags.stopped = true; },
      });
      for (const fn of listeners) fn(ev);
      return flags;
    },
  };
}

describe("v0.18.0: Zero-WebView Skia/Canvas2D HUD, ThreeRT Runtime Integration & Native Target Builder", () => {
  test("createHudSurface tracks dirty version, DPI resize & pointer lifecycle", () => {
    const canvas = makeHeadlessCanvas();
    const hud = createHudSurface({ width: 640, height: 360, dpr: 2, canvas });
    expect(hud.width).toBe(640);
    expect(hud.height).toBe(360);
    expect(hud.dpr).toBe(2);
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(720);
    expect(hud.version).toBe(0);

    hud.paint((_ctx, view) => {
      view.region({ id: "btn_play", x: 40, y: 30, w: 120, h: 40, actionId: "start_run", value: 7 });
    });
    expect(hud.version).toBe(1);

    const host = makePointerHost({ left: 0, top: 0, width: 640, height: 360 });
    const picked: HudRegion[] = [];
    const detach = hud.attachPointer(host.target, (r) => { picked.push(r); });

    // Resize updates physical canvas size and bumps version; identical resize is a no-op
    hud.resize(800, 450, 1.5);
    expect(canvas.width).toBe(1200);
    expect(canvas.height).toBe(675);
    expect(hud.version).toBe(2);
    hud.resize(800, 450, 1.5);
    expect(hud.version).toBe(2);

    hud.clear();
    expect(hud.version).toBe(3);
    expect(picked.length).toBe(0);

    detach();
    hud.dispose();
    hud.clear();
    expect(hud.version).toBe(3);
  });

  test("ThreeRT runtime detection & DRS auto-yield when native ray tracing is active", () => {
    expect(isThreeRTRuntime()).toBe(false);
    expect(resolve3dDrs(undefined, false, false)).toBeDefined();
    expect(resolve3dDrs(undefined, false, true)).toBeUndefined();
    expect(resolve3dDrs(true, false, true)).toBeDefined();
    expect(resolve3dDrs(false, false, false)).toBeUndefined();
  });

  test("native CLI helpers: slugifyAppName & resolveNativeOutDir safety guard", () => {
    expect(slugifyAppName("Vale Âmbar: Extraction!")).toBe("vale-ambar-extraction");
    expect(slugifyAppName("   ")).toBe("kairos-app");

    const tmp = makeTempDir("kairos-native-guard-");
    try {
      mkdirSync(join(tmp, "src"), { recursive: true });
      writeFileSync(join(tmp, "src/main.ts"), "export {};\n");
      const cfg = parseAppConfig({ title: "Guard Test", entry: "src/main.ts" });
      const outDir = resolveNativeOutDir(tmp, cfg);
      expect(outDir).toBe(join(tmp, "dist", "native"));

      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "user-file.txt"), "keep");
      expect(() => resolveNativeOutDir(tmp, cfg)).toThrow(/Refusing to empty/u);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test(
    "end-to-end Zero-WebView ThreeRT native build + live GPU execution (Skia HUD + public/ root + Effect v4)",
    async () => {
      const threeRTDir = (() => {
        try {
          return resolveThreeRTDir();
        } catch {
          return undefined;
        }
      })();
      if (threeRTDir === undefined || !existsSync(join(threeRTDir, "out/hybrid/threert-hybrid"))) {
        return;
      }

      const tmp = makeTempDir("kairos-native-e2e-");
      try {
        const nm = join(tmp, "node_modules");
        mkdirSync(nm, { recursive: true });
        symlinkSync(PKG_DIR, join(nm, "kairos"), "dir");
        symlinkSync(join(PKG_DIR, "node_modules/effect"), join(nm, "effect"), "dir");
        symlinkSync(join(PKG_DIR, "node_modules/three"), join(nm, "three"), "dir");

        mkdirSync(join(tmp, "src"), { recursive: true });
        mkdirSync(join(tmp, "public/data"), { recursive: true });
        writeFileSync(join(tmp, "public/data/info.json"), JSON.stringify({ engine: "kairos-0.18.0", zeroWebView: true }));
        writeFileSync(
          join(tmp, "src/main.ts"),
          [
            `import { Effect } from "effect";`,
            `import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Scene } from "three/webgpu";`,
            `import { createHudSurface } from "kairos/client/hud";`,
            `import { makeLightRig } from "kairos/client/light";`,
            `import { createKairosRenderer } from "kairos/client/renderer";`,
            ``,
            `async function boot(): Promise<void> {`,
            `  const container = document.createElement("div");`,
            `  document.body.append(container);`,
            `  const hud = createHudSurface({ width: 640, height: 360, dpr: 1 });`,
            `  hud.paint((ctx, view) => {`,
            `    ctx.fillStyle = "rgba(10, 14, 22, 0.85)";`,
            `    ctx.fillRect(16, 16, 260, 44);`,
            `    ctx.fillStyle = "#ffa630";`,
            `    ctx.font = "bold 16px sans-serif";`,
            `    ctx.fillText("ZERO WEBVIEW SKIA HUD", 28, 44);`,
            `    view.region({ id: "panel", x: 10, y: 10, w: 280, h: 60, actionId: "bg" });`,
            `    view.region({ id: "play", x: 16, y: 16, w: 260, h: 44, actionId: "play" });`,
            `  });`,
            `  const kr = await createKairosRenderer({ container, width: 640, height: 360, shadows: true, fxaa: true, bloom: true, hud });`,
            `  const scene = new Scene();`,
            `  const camera = new PerspectiveCamera(45, 640 / 360, 0.1, 100);`,
            `  camera.position.set(4, 3, 5);`,
            `  camera.lookAt(0, 0.6, 0);`,
            `  makeLightRig(scene, { sun: { azimuth: 0.6, elevation: 0.7, color: 0xfff0d6, intensity: 3 }, sky: 0x88b4ff, ground: 0x332a22 });`,
            `  const floor = new Mesh(new PlaneGeometry(12, 12), new MeshStandardMaterial({ color: 0x262a34, roughness: 0.18, metalness: 0.3 }));`,
            `  floor.rotation.x = -Math.PI / 2;`,
            `  floor.receiveShadow = true;`,
            `  const box = new Mesh(new BoxGeometry(1.4, 1.4, 1.4), new MeshStandardMaterial({ color: 0xff9b30, roughness: 0.25, metalness: 0.6 }));`,
            `  box.position.set(0, 0.7, 0);`,
            `  box.castShadow = true;`,
            `  box.receiveShadow = true;`,
            `  scene.add(floor, box);`,
            `  const effectVal = Effect.runSync(Effect.succeed(42));`,
            `  const res = await fetch("/data/info.json");`,
            `  const info = await res.json();`,
            `  await kr.warm(scene, camera);`,
            `  let frame = 0;`,
            `  kr.renderer.setAnimationLoop(() => {`,
            `    kr.render(scene, camera);`,
            `    frame += 1;`,
            `    if (frame === 3) {`,
            `      console.log("NATIVE_E2E_OK", JSON.stringify({`,
            `        effectVal,`,
            `        publicJsonOk: info.engine === "kairos-0.18.0" && info.zeroWebView === true,`,
            `        hudPickTop: hud.pick(30, 30)?.actionId ?? null,`,
            `        hudPickBg: hud.pick(12, 12)?.actionId ?? null,`,
            `        hudPickMiss: hud.pick(500, 300)?.actionId ?? null,`,
            `        threeRTNative: kr.threeRT.isNativeRuntime,`,
            `        rtActive: kr.threeRT.hybridStats()?.active ?? false,`,
            `      }));`,
            `    }`,
            `  });`,
            `}`,
            `void boot();`,
            ``,
          ].join("\n"),
        );

        const cfg = parseAppConfig({ title: "Kairos Zero WebView E2E", entry: "src/main.ts" });
        const built = await buildNativeTarget(tmp, cfg, { renderer: "hybrid", quality: "medium", threeRTDir });

        expect(built.zeroWebView).toBe(true);
        expect(built.publicAssetCount).toBe(1);
        expect(existsSync(built.binaryPath)).toBe(true);
        expect(existsSync(join(built.outDir, "hud.js"))).toBe(false);
        expect(existsSync(join(built.outDir, "manifest.json"))).toBe(true);
        const sampleSrc = readFileSync(join(built.outDir, "sample.js"), "utf8");
        expect(sampleSrc).not.toMatch(/\bimport\.meta\b/u);

        const shotPath = join(tmp, "native-e2e.png");
        const run = spawnSync(
          built.binaryPath,
          ["--mode", "hybrid", "--size", "640x360@1", "--frames", "5", "--shot", shotPath, "--timeout", "30"],
          { encoding: "utf8", timeout: 45_000 },
        );
        const log = `${run.stdout}\n${run.stderr}`;
        expect(run.status).toBe(0);
        expect(existsSync(shotPath)).toBe(true);
        const match = /NATIVE_E2E_OK (\{[^\n]+\})/u.exec(log);
        expect(match?.[1]).toBeDefined();
        const report = JSON.parse(match?.[1] ?? "{}");
        expect(report.effectVal).toBe(42);
        expect(report.publicJsonOk).toBe(true);
        expect(report.hudPickTop).toBe("play");
        expect(report.hudPickBg).toBe("bg");
        expect(report.hudPickMiss).toBeNull();
        expect(report.threeRTNative).toBe(true);
        expect(report.rtActive).toBe(true);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
