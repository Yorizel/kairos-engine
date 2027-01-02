import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defineApp } from "kairos/app";
import { computeBenchStats } from "../src/cli/bench.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { runPreviewDetailed } from "../src/cli/preview.ts";
import { runDawnShot } from "../src/cli/shot.ts";
import { buildWebTarget } from "../src/cli/web.ts";

const PKG_DIR = resolve(import.meta.dir, "..");

function linkPkgNodeModules(dir: string): void {
  symlinkSync(join(PKG_DIR, "node_modules"), join(dir, "node_modules"), "dir");
}

describe("kairos CLI: defineApp, build --target web, doctor, preview, bench stats & real Dawn WebGPU makeInstances render", () => {
  test("defineApp validates kairos.config.ts and rejects path traversal", () => {
    const cfg = defineApp({ title: "Demo", entry: "src/main.ts" });
    expect(cfg).toEqual({ title: "Demo", entry: "src/main.ts", lang: "en", outDir: "dist", port: 5173 });
    expect(() => defineApp({ title: "Bad", entry: "../escape.ts" })).toThrow(RangeError);
    expect(() => defineApp({ title: "Bad", entry: "src/a.ts", outDir: "/tmp/out" })).toThrow(RangeError);

    const stats = computeBenchStats([10, 12, 14, 16, 20], 42, 12000);
    expect(stats.p50Ms).toBe(14);
    expect(stats.draws).toBe(42);
  });

  test("buildWebTarget bundles a clean Vite 8 app and doctor/preview inspect a 3D scene", async () => {
    const scratch = join(homedir(), ".cache/ci-tmp/kairos-engine/test_cli_web");
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(join(scratch, "src"), { recursive: true });
    linkPkgNodeModules(scratch);
    try {
      writeFileSync(join(scratch, "src/main.ts"), "export const ok = 1;\n");
      const cfg = defineApp({ title: "CLI Web Test", entry: "src/main.ts" });
      const outDir = await buildWebTarget(scratch, cfg);
      expect(existsSync(join(outDir, "index.html"))).toBe(true);

      const scenePath = join(scratch, "src/scene.ts");
      writeFileSync(
        scenePath,
        [
          'import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene } from "three/webgpu";',
          `import { makeLightRig } from ${JSON.stringify(join(PKG_DIR, "src/entries/three.ts"))};`,
          "export function createScene() {",
          "  const scene = new Scene();",
          "  makeLightRig(scene);",
          "  scene.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0x6688aa })));",
          "  const camera = new PerspectiveCamera(50, 16 / 9, 0.1, 100);",
          "  camera.position.set(0, 2, 5); camera.lookAt(0, 0, 0);",
          "  return { scene, camera, focus: { x: 0, y: 0, z: 0 } };",
          "}",
        ].join("\n"),
      );
      const doc = await runDoctor(scenePath);
      expect(doc.ok).toBe(true);
      expect(doc.metrics?.drawCalls).toBe(1);

      // v0.20.3 regression: large 1000m-radius island/map model frames within dynamic near/far planes (0 focus_offscreen!)
      const giantPath = join(scratch, "src/giant.ts");
      writeFileSync(
        giantPath,
        [
          'import { BoxGeometry, Mesh, MeshStandardMaterial } from "three/webgpu";',
          "export function model() {",
          "  return new Mesh(new BoxGeometry(1600, 400, 1200), new MeshStandardMaterial({ color: 0x557766 }));",
          "}",
        ].join("\n"),
      );
      const giantDoc = await runDoctor(giantPath);
      expect(giantDoc.ok).toBe(true);
      expect(giantDoc.issues).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 20_000);

  test("Dawn WebGPU shot renders makeInstances skinned crowd when optional bun-webgpu is installed (or reports clean install guidance)", async () => {
    const scratch = join(homedir(), ".cache/ci-tmp/kairos-engine/test_cli_dawn_instances");
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch, { recursive: true });
    linkPkgNodeModules(scratch);
    try {
      const shotEntry = join(scratch, "crowd_shot.ts");
      writeFileSync(
        shotEntry,
        [
          'import { AnimationClip, Bone, BoxGeometry, Color, Float32BufferAttribute, Group, Matrix4, MeshStandardMaterial, PerspectiveCamera, Quaternion, QuaternionKeyframeTrack, Scene, Skeleton, SkinnedMesh, Uint16BufferAttribute, Vector3 } from "three/webgpu";',
          `import { makeInstances, makeLightRig, makeRenderer } from ${JSON.stringify(join(PKG_DIR, "src/entries/three.ts"))};`,
          "export default async function ({ canvas, device, width, height, saveFrame }: { canvas: HTMLCanvasElement; device: GPUDevice; width: number; height: number; saveFrame: (name: string) => Promise<void> }) {",
          "  const kr = await makeRenderer({ canvas, device, width, height, drs: false, fxaa: false });",
          "  const scene = new Scene();",
          "  scene.background = new Color(0x101420);",
          "  const rig = makeLightRig(scene, { env: true });",
          "  const geo = new BoxGeometry(0.7, 1.5, 0.7);",
          "  const n = geo.getAttribute('position').count;",
          "  const si = new Uint16Array(n * 4); const sw = new Float32Array(n * 4);",
          "  for (let i = 0; i < n; i += 1) { si[i * 4] = i % 2; sw[i * 4] = 1; }",
          "  geo.setAttribute('skinIndex', new Uint16BufferAttribute(si, 4));",
          "  geo.setAttribute('skinWeight', new Float32BufferAttribute(sw, 4));",
          "  const b0 = new Bone(); b0.name = 'b0'; const b1 = new Bone(); b1.name = 'b1'; b1.position.set(0, 0.6, 0); b0.add(b1);",
          "  const sm = new SkinnedMesh(geo, new MeshStandardMaterial({ color: 0xe09f3e, roughness: 0.45 }));",
          "  sm.add(b0); sm.bind(new Skeleton([b0, b1]));",
          "  const grp = new Group(); grp.add(sm);",
          "  const q1 = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.7);",
          "  const clip = new AnimationClip('sway', 0.4, [new QuaternionKeyframeTrack('b1.quaternion', [0, 0.4], [0, 0, 0, 1, q1.x, q1.y, q1.z, q1.w])]);",
          "  const pool = makeInstances({ model: grp, parent: scene, capacity: 16, clips: [clip] });",
          "  for (let i = 0; i < 6; i += 1) {",
          "    const sl = pool.acquire();",
          "    pool.set(sl, { matrix: new Matrix4().makeTranslation((i - 2.5) * 1.1, 0.75, 0), clip: 'sway', time: i * 0.06, tint: 0xffddaa });",
          "  }",
          "  pool.flush();",
          "  const cam = new PerspectiveCamera(45, width / height, 0.1, 100);",
          "  cam.position.set(0, 2.5, 8); cam.lookAt(0, 0.75, 0);",
          "  kr.render(scene, cam);",
          "  await saveFrame('crowd');",
          "  pool.dispose(); rig.dispose(); await kr.dispose();",
          "}",
        ].join("\n"),
      );
      const outDir = join(scratch, "out");
      try {
        const saved = await runDawnShot({ entry: shotEntry, out: outDir, width: 320, height: 180 });
        expect(saved.length).toBe(1);
        const pngPath = saved[0];
        expect(pngPath !== undefined && existsSync(pngPath)).toBe(true);
        const bytes = readFileSync(pngPath ?? "");
        expect(bytes[0]).toBe(0x89);
        expect(bytes[1]).toBe(0x50);
        expect(bytes.byteLength).toBeGreaterThan(500);

        const v2d = join(scratch, "v2d.ts");
        writeFileSync(
          v2d,
          [
            'import { Container, Sprite, Texture } from "pixi.js";',
            "export function view2d() { const c = new Container(); const s = new Sprite(Texture.WHITE); s.width = 100; s.height = 100; c.addChild(s); return c; }",
          ].join("\n"),
        );
        const prev2d = await runPreviewDetailed({ file: v2d, out: join(scratch, "v2d.png") });
        expect(prev2d.mode).toBe("2d");
        expect(existsSync(prev2d.out)).toBe(true);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).toContain("bun-webgpu");
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
