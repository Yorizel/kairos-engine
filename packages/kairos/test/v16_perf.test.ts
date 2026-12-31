import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { configureBloomMips, resolveBloomConfig } from "kairos/client/renderer";
import { encodeWav, mixSoundTrackPcm, renderSoundPcm, type SoundDef } from "kairos/client/sound";
import { makeVfx } from "kairos/client/vfx";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { vec4 } from "three/tsl";
import { InstancedMesh, Mesh, MeshBasicNodeMaterial, PerspectiveCamera, Scene } from "three/webgpu";
import { resolveLocalAudioPath } from "../src/cli/_audio.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { runPreview } from "../src/cli/preview.ts";
import { listAllSoundLeaves, resolveSoundLeaves } from "../src/client/_sound_dsp.ts";

describe("v0.16.2: ThinkPad T480 Perf (VFX O(1) ring buffer, hidden empty batches, forceSinglePass, light bloom) + Audio/CLI fixes", () => {
  test("1-3. VFX T480 perf: O(1) circular ring-buffer overwrite, empty batches visible===false, forceSinglePass===true on burst & ribbon", async () => {
    const scene = new Scene();
    const cam = new PerspectiveCamera(55, 16 / 9, 0.1, 100);
    const vfx = makeVfx({ scene, capacityPerBatch: 16, seed: 7 });

    // Warmed batch stays visible with count===0 so vfx.warm + kr.warm compile its WebGPU pipeline, then the very first step() hides it (visible === false)!
    await vfx.warm({}, scene, cam, [
      [{ kind: "burst", count: 1, speed: 1, life: 0.2, size: [0.2, 0.1], color: 0xffaa00 }],
    ]);
    const warmedMeshes = scene.children.filter((c): c is InstancedMesh => c instanceof InstancedMesh);
    expect(warmedMeshes.length).toBe(1);
    const batchMesh = warmedMeshes[0];
    if (batchMesh === undefined) throw new Error("missing warmed mesh");
    expect(batchMesh.visible).toBe(true);
    expect(batchMesh.count).toBe(0);
    expect(batchMesh.material instanceof MeshBasicNodeMaterial && batchMesh.material.forceSinglePass).toBe(true);
    vfx.step(0.016, cam);
    expect(batchMesh.visible).toBe(false); // hidden on first idle step!

    // Ribbon material also has forceSinglePass === true!
    const ribbon = vfx.ribbon({ color: 0x66ccff, life: 0.2 });
    const ribbonMesh = scene.children.find((c): c is Mesh => c instanceof Mesh && !(c instanceof InstancedMesh));
    expect(ribbonMesh?.material instanceof MeshBasicNodeMaterial && ribbonMesh.material.forceSinglePass).toBe(true);

    // Push 200 particles into capacity 16 -> O(1) ring-buffer caps cleanly at 16 & becomes visible!
    vfx.play([{ kind: "burst", count: 200, speed: 2, life: 0.15, size: [0.2, 0.1], color: 0xffaa00 }], { x: 0, y: 0, z: 0 });
    expect(vfx.live).toBe(16);
    expect(batchMesh.visible).toBe(true);

    // Step past life -> batch empties & automatically hides (visible === false, 0 GPU draw calls)!
    vfx.step(0.05, cam);
    expect(batchMesh.visible).toBe(true);
    vfx.step(0.1, cam);
    vfx.step(0.1, cam);
    vfx.step(0.1, cam);
    expect(vfx.live).toBe(0);
    expect(batchMesh.count).toBe(0);
    expect(batchMesh.visible).toBe(false);

    // clear() also hides immediately!
    vfx.play([{ kind: "burst", count: 5, speed: 1, life: 1, size: [0.2, 0.1], color: 0xffaa00 }], { x: 0, y: 0, z: 0 });
    expect(batchMesh.visible).toBe(true);
    vfx.clear();
    expect(batchMesh.visible).toBe(false);

    ribbon.dispose();
    vfx.dispose();
  });

  test("4. Lightweight T480 Bloom: default bloomPasses === 2 (6 passes instead of 12), configurable 1..5 & zeros unused mip tints", () => {
    const defCfg = resolveBloomConfig(true);
    expect(defCfg?.bloomPasses).toBe(2);
    expect(resolveBloomConfig({ bloomPasses: 4 })?.bloomPasses).toBe(4);
    expect(resolveBloomConfig({ bloomPasses: 99 })?.bloomPasses).toBe(5);
    expect(resolveBloomConfig({ bloomPasses: 0 })?.bloomPasses).toBe(1);

    const node = bloom(vec4(1, 1, 1, 1), 0.45, 0.35, 0.85);
    configureBloomMips(node, 2);
    expect(Reflect.get(node, "_nMips")).toBe(2);
    expect((node.bloomTintColors[0]?.x ?? 0) > 0).toBe(true);
    expect((node.bloomTintColors[1]?.x ?? 0) > 0).toBe(true);
    expect(node.bloomTintColors[2]?.x).toBe(0);
    expect(node.bloomTintColors[3]?.x).toBe(0);
    expect(node.bloomTintColors[4]?.x).toBe(0);
    node.dispose();
  });

  test("5-6. Nested Random <-> Layer containers (depth <= 4, gain multiplication) + mixSoundTrackPcm throws explicit RangeError without decodeUrl", () => {
    const subLayer: SoundDef = { layers: [{ osc: { wave: "sine", freqFrom: 90 }, duration: 0.08, rise: 0, sustain: 1, release: 0, gain: 0.5 }] };
    const snapLayer: SoundDef = { layers: [{ osc: { wave: "triangle", freqFrom: 660 }, duration: 0.05, rise: 0, sustain: 1, release: 0, gain: 0.4 }] };
    const hybridHit: SoundDef = {
      kind: "random",
      gain: 0.8,
      variants: [
        { kind: "layer", gain: 0.5, parts: [subLayer, snapLayer] },
        { kind: "layer", gain: 1.0, parts: [subLayer, { kind: "random", variants: [snapLayer] }] },
      ],
    };

    const resolved0 = resolveSoundLeaves("hit", hybridHit, undefined, () => 0.1);
    expect(resolved0.length).toBe(2);
    expect(resolved0[0]?.gainMul).toBeCloseTo(0.4, 5); // 0.8 * 0.5
    const allLeaves = listAllSoundLeaves("hit", hybridHit);
    expect(allLeaves.length).toBe(4);

    // Works cleanly inside mixSoundTrackPcm!
    const mixed = mixSoundTrackPcm({ hit: hybridHit }, [{ id: "hit", atSec: 0 }], 0.12, { sampleRate: 22_050 });
    expect(mixed.left.some((v) => Math.abs(v) > 0.05)).toBe(true);

    // Depth > 4 throws explicit RangeError (guards against accidental cycles!)
    const deep: SoundDef = {
      kind: "layer",
      parts: [{ kind: "layer", parts: [{ kind: "layer", parts: [{ kind: "layer", parts: [{ kind: "layer", parts: [subLayer] }] }] }] }],
    };
    expect(() => resolveSoundLeaves("deep", deep, undefined, () => 0)).toThrow(/max depth/u);

    // #6: mixSoundTrackPcm throws explicit RangeError when UrlSoundDef has no options.decodeUrl (never silent!)
    expect(() => {
      mixSoundTrackPcm({ foley: { url: "/sounds/hit.wav" } }, [{ id: "foley", atSec: 0 }], 0.1);
    }).toThrow(/decodeUrl/u);
  });

  test("7. --public-dir resolves web-root /sounds/... & /assets/... URLs in preview, doctor & real CLI without symlinks", async () => {
    const scratch = join(homedir(), ".cache", "ci-tmp", "kairos-engine", `v16_2_${String(process.pid)}`);
    const pubDir = join(scratch, "public");
    mkdirSync(join(pubDir, "sounds"), { recursive: true });
    try {
      const cleanPcm = renderSoundPcm({ layers: [{ osc: { wave: "sine", freqFrom: 330 }, duration: 0.12, gain: 0.5 }] }, 22_050, 1);
      writeFileSync(join(pubDir, "sounds", "slash.wav"), encodeWav(cleanPcm, 22_050));

      expect(resolveLocalAudioPath("/sounds/slash.wav", scratch, pubDir)).toBe(join(pubDir, "sounds", "slash.wav"));
      expect(() => resolveLocalAudioPath("/../../etc/passwd", scratch, pubDir)).toThrow(/escapes publicDir/u);

      const sfxMod = join(scratch, "sfx.ts");
      writeFileSync(
        sfxMod,
        `export const SOUNDS = { slash: { kind: "random", variants: [{ kind: "layer", parts: [{ url: "/sounds/slash.wav", gain: 0.8 }, { layers: [{ osc: { wave: "sine", freqFrom: 70 }, duration: 0.1, gain: 0.3 }] }] }] } };\n`,
      );

      const doc = await runDoctor(sfxMod, { audio: true, publicDir: pubDir });
      expect(doc.ok).toBe(true);
      expect(doc.summary).toContain("checked=1 issues=0");

      const pngPath = join(scratch, "slash.png");
      const prev = await runPreview({ file: sfxMod, sound: "slash", out: pngPath, publicDir: pubDir });
      expect(prev).toContain("[kairos preview sound] id=slash#0");
      expect(prev).toContain("issues=none");
      expect(existsSync(pngPath)).toBe(true);

      // Verify real CLI `--public-dir` flag works end-to-end!
      const cliMain = resolve(import.meta.dir, "../src/cli/main.ts");
      const cliRes = spawnSync("bun", [cliMain, "doctor", sfxMod, "--audio", "--public-dir", pubDir], { encoding: "utf8" });
      expect(cliRes.status).toBe(0);
      expect(cliRes.stdout).toContain("[kairos doctor audio] checked=1 issues=0");

      // MUST-FIX #2 regression: layer containing nested random/switch MUST audit EVERY variant (catching missing URL & silent/clipping nested leaves)!
      const nestedMod = join(scratch, "nested_bad.ts");
      writeFileSync(
        nestedMod,
        [
          'const ok = { layers: [{ osc: { wave: "sine", freqFrom: 330 }, duration: 0.08, gain: 0.4 }] };',
          'const clip = { layers: [{ osc: { wave: "square", freqFrom: 330 }, duration: 0.08, rise: 0, release: 0, gain: 2.5 }] };',
          "export const SOUNDS = {",
          '  combo: { kind: "layer", parts: [ok, { kind: "random", variants: [ok, clip, { url: "/sounds/missing1.wav" }] }] },',
          '  mat: { kind: "layer", parts: [{ kind: "switch", defaultVariant: "a", cases: { a: ok, b: { url: "/sounds/missing2.wav" } } }] },',
          "};",
        ].join("\n"),
      );
      const nestedDoc = await runDoctor(nestedMod, { audio: true, publicDir: pubDir });
      expect(nestedDoc.ok).toBe(false);
      expect(nestedDoc.summary).toContain("checked=5"); // 3 combo variants + 2 mat variants!
      expect(nestedDoc.issues.some((x) => x.object === "combo#1" && x.code === "clipping")).toBe(true);
      expect(nestedDoc.issues.some((x) => x.object === "combo#2" && x.code === "load_error")).toBe(true);
      expect(nestedDoc.issues.some((x) => x.object === "mat#1" && x.code === "load_error")).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
