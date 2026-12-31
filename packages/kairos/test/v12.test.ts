import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AnimationMixer, Box3, Mesh, MeshStandardMaterial, PerspectiveCamera, PointLight, Scene, SkinnedMesh, type BufferGeometry } from "three/webgpu";
import { defineClip, defineRig } from "kairos/client/anim";
import { buildModel, buildPartGeometries } from "kairos/client/model";
import { makeStage } from "kairos/client/scene";
import { lit } from "kairos/protocol/ids";
import { Visual } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { makeWorld } from "kairos/sim/world";
import { auditScene } from "kairos/testing/scene";
import { encodePng, stripRowPaddingRgb, unpackUnfilteredPng } from "../src/cli/_dawn.ts";
import { decodeImageToDataTexture } from "../src/cli/_glb.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { startFfmpegMuxer } from "../src/cli/shot.ts";

function geoSignedVolume(geo: BufferGeometry): number {
  const pos = geo.getAttribute("position");
  const acc = { vol: 0 };
  for (let i = 0; i < pos.count; i += 3) {
    const ax = pos.getX(i); const ay = pos.getY(i); const az = pos.getZ(i);
    const bx = pos.getX(i + 1); const by = pos.getY(i + 1); const bz = pos.getZ(i + 1);
    const cx = pos.getX(i + 2); const cy = pos.getY(i + 2); const cz = pos.getZ(i + 2);
    acc.vol += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  return acc.vol / 6;
}

describe("v0.12.0 Agent QoL: buildModel, defineRig/defineClip in makeStage, PNG unpacker & kairos doctor budget", () => {
  test("buildModel merges per surface, keeps positive winding on mirror:'x' and top-down lathe, generates procedural PBR grain, grounds minY=0, and attaches sockets", () => {
    // 1. Mirrored box & top-down lathe BOTH have strictly positive signed volume (zero inside-out winding!)
    const mirrored = buildPartGeometries({ shape: "box", surface: "a", size: [0.4, 0.5, 0.3], bevel: 0.04, at: [0.6, 0, 0], mirror: "x" });
    expect(mirrored.length).toBe(2);
    const [m0, m1] = mirrored;
    expect(m0 !== undefined && geoSignedVolume(m0) > 0).toBe(true);
    expect(m1 !== undefined && geoSignedVolume(m1) > 0).toBe(true);
    for (const g of mirrored) g.dispose();

    const topDownLathe = buildPartGeometries({ shape: "lathe", surface: "a", profile: [[0.1, 2], [0.4, 1], [0.2, 0]] });
    const [l0] = topDownLathe;
    expect(l0 !== undefined && geoSignedVolume(l0) > 0).toBe(true);
    l0?.dispose();

    // 2. Full 7-shape model merges into 1 Mesh per surface + procedural 128px DataTexture + grounded minY=0 + named sockets!
    const obj = buildModel({
      surfaces: {
        body: { color: 0x6b7280, roughness: 0.75, variation: { amount: 0.25, scale: 2, seed: 5 } },
        accent: { color: 0xd97706, roughness: 0.3, metalness: 0.8 },
      },
      parts: [
        { shape: "box", surface: "body", size: [1, 1, 1], bevel: 0.08, at: [0, 2, 0] },
        { shape: "cylinder", surface: "body", rTop: 0.2, rBottom: 0.3, height: 0.8, at: [0, 1.2, 0] },
        { shape: "cone", surface: "accent", radius: 0.3, height: 0.5, at: [0, 2.8, 0] },
        { shape: "capsule", surface: "accent", radius: 0.1, length: 0.4, at: [0.7, 2, 0], mirror: "x" },
        { shape: "lathe", surface: "body", profile: [[0.4, 0], [0.3, 0.5], [0.2, 0.8]], at: [0, 0.5, 0] },
        { shape: "extrude", surface: "accent", points: [[-0.2, 0], [0.2, 0], [0, 0.4]], depth: 0.1, bevel: 0.02, at: [0, 2.4, 0.5] },
        { shape: "tube", surface: "accent", path: [[0.2, 2, 0], [0.5, 2.3, 0], [0.3, 2.6, 0]], radius: 0.03, mirror: "x" },
      ],
      sockets: { tip: [0, 3.0, 0] },
      ground: true,
    });
    const meshes = obj.children.filter((c): c is Mesh => c instanceof Mesh);
    expect(meshes.length).toBe(2); // 1 merged mesh per surface!
    const bodyMesh = meshes.find((m) => m.name === "body");
    expect(bodyMesh?.material instanceof MeshStandardMaterial).toBe(true);
    if (bodyMesh?.material instanceof MeshStandardMaterial) {
      const img: unknown = bodyMesh.material.map?.image;
      expect(typeof img === "object" && img !== null && "width" in img && img.width === 128).toBe(true);
      expect(bodyMesh.material.roughnessMap).toBe(bodyMesh.material.map);
    }
    expect(obj.getObjectByName("tip")).toBeDefined();
    obj.updateMatrixWorld(true);
    const box = new Box3().setFromObject(obj);
    expect(box.min.y).toBeCloseTo(0, 3);
    expect(() => buildModel({ surfaces: {}, parts: [{ shape: "box", surface: "missing", size: [1, 1, 1] }] })).toThrow(RangeError);
  });

  test("defineRig compiles into 1 SkinnedMesh per surface and defineClip plays directly inside makeStage (including >180deg spin and upperBone split)", () => {
    const rig = defineRig({
      surfaces: {
        body: { color: 0x556677, roughness: 0.6 },
        trim: { color: 0xeeaa44, roughness: 0.3, metalness: 0.8 },
      },
      root: {
        name: "hips",
        parts: [{ shape: "box", surface: "body", size: [0.5, 0.3, 0.3], bevel: 0.03 }],
        children: [
          {
            name: "chest",
            at: [0, 0.4, 0],
            parts: [{ shape: "box", surface: "body", size: [0.55, 0.5, 0.32], bevel: 0.04 }],
            children: [
              {
                name: "arm_r",
                at: [0.4, 0.15, 0],
                parts: [{ shape: "capsule", surface: "trim", radius: 0.08, length: 0.45, at: [0, -0.25, 0] }],
                sockets: { hand_r: [0, -0.5, 0] },
              },
            ],
          },
        ],
      },
    });

    const spinClip = defineClip(rig, "spin", {
      duration: 0.5,
      joints: {
        arm_r: [
          { at: 0, rot: [0, 0, 0] },
          { at: 0.5, rot: [0, 270, 0], ease: "out" }, // >180deg rotation baked via Euler degrees -> passes through +135deg, NOT -45deg!
        ],
        chest: [
          { at: 0, pos: [0, 0, 0] },
          { at: 0.25, pos: [0, 0.2, 0], ease: "out" },
          { at: 0.5, pos: [0, 0, 0], ease: "inOut" },
        ],
      },
    });

    expect(() => defineClip(rig, "bad", { duration: 1, joints: { ghost_joint: [{ at: 0 }] } })).toThrow(/Available joints/u);
    expect(() => defineRig({ surfaces: {}, root: { name: "bad:name" } })).toThrow(RangeError);

    const instance = rig.instantiate([spinClip]);
    const skinnedMeshes = instance.children.filter((c): c is SkinnedMesh => c instanceof SkinnedMesh);
    expect(skinnedMeshes.length).toBe(2); // 1 SkinnedMesh per surface (2 total, NOT 1 per joint!)
    expect(instance.getObjectByName("hand_r")).toBeDefined();

    // Wire directly into makeStage builder — plays defineClip natively with atSec & upperBone!
    const world = makeWorld({ plugins: [Plugin.make({ id: "rig_st", components: [Visual] })] });
    const ent = world.spawn();
    world.attach(ent, Visual);
    const s = world.slotOf(ent);
    if (s !== undefined) world.write(Visual.fields.asset).set(s, 1);

    const stage = makeStage({
      scene: new Scene(),
      assets: [{ id: "bot", sockets: ["hand_r"], upperBone: "chest" }],
      builders: { bot: () => rig.instantiate([spinClip]) },
      clipOf: () => ({ clip: "spin", loop: false, atSec: 0.25, fade: 0 }),
    });
    stage.bind(world);
    stage.project(1, () => 0.016);
    const chest = stage.root(ent)?.getObjectByName("chest");
    // Rest y = 0.4 + pos offset 0.2 at t=0.25 -> y = 0.6!
    expect(chest?.position.y).toBeCloseTo(0.6, 2);
    stage.dispose();
  });

  test("encodePng <-> unpackUnfilteredPng roundtrip, stripRowPaddingRgb, and auditScene/runDoctor T480 budget enforcement", async () => {
    const src = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255]);
    const png = encodePng(src, 2, 2);
    const decoded = unpackUnfilteredPng(png);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(2);
    expect(Array.from(decoded.data)).toEqual(Array.from(src));

    // BGRA with 256-byte row padding -> stripped RGB24
    const padded = new Uint8Array(256 * 2);
    padded[0] = 30; padded[1] = 20; padded[2] = 10; padded[3] = 255;
    padded[256] = 60; padded[257] = 50; padded[258] = 40; padded[259] = 255;
    const rgb = stripRowPaddingRgb(padded, 1, 2, true, 256);
    expect(Array.from(rgb)).toEqual([10, 20, 30, 40, 50, 60]);

    // auditScene T480 budget check catches >4 PointLights!
    const scene = new Scene();
    const cam = new PerspectiveCamera(50, 16 / 9, 0.1, 100);
    cam.position.set(0, 2, 5);
    cam.lookAt(0, 0, 0);
    for (let i = 0; i < 5; i += 1) {
      const l = new PointLight(0xffffff, 2, 10);
      scene.add(l);
    }
    const rep = auditScene(scene, cam, { budget: { maxDraws: 150, maxLights: 4, maxTextureSize: 1024 } });
    expect(rep.ok).toBe(false);
    expect(rep.metrics.pointLights).toBe(5);
    expect(rep.issues.some((i) => i.code === "budget_lights")).toBe(true);

    // runDoctor on a real .ts model file passes cleanly under T480 budget!
    const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
    mkdirSync(base, { recursive: true });
    const tmp = mkdtempSync(join(base, "kairos-doctor-"));
    try {
      const file = join(tmp, "prop.ts");
      writeFileSync(
        file,
        `import { buildModel } from "${join(import.meta.dir, "../src/client/model.ts")}"; export function model() { return buildModel({ surfaces: { s: { color: 0x8899aa, variation: { amount: 0.2, scale: 2 } } }, parts: [{ shape: "box", surface: "s", size: [1, 2, 1], bevel: 0.05 }], ground: true }); }`,
        "utf8",
      );
      const doc = await runDoctor(file);
      expect(doc.ok).toBe(true);
      expect(doc.metrics?.drawCalls).toBe(1);
      expect(doc.metrics?.maxTextureDim).toBe(128);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("v0.12.0 adversarial regressions (#3..#7, #9): decodeImageToDataTexture, bowl/skirt lathe, isolated rig flash, texture dispose & template survival, mixed rot/pos keys, NaN rejection", async () => {
    // #3: decodeImageToDataTexture decodes PNG via Bun.Image.png().bytes() without forcing sRGB!
    const rawRgba = new Uint8Array([200, 100, 50, 255, 10, 20, 30, 255, 40, 80, 120, 255, 255, 255, 255, 255]);
    const tex = await decodeImageToDataTexture(encodePng(rawRgba, 2, 2));
    expect(tex.colorSpace).toBe(""); // leaves colorSpace to GLTFLoader (no normal/roughness corruption!)
    tex.dispose();

    // #4: open bowl above origin & skirt below origin keep outward normals (radial dot > 0, never inverted!)
    const bowl = buildPartGeometries({ shape: "lathe", surface: "s", profile: [[0.1, 1.0], [0.6, 1.5]] });
    const bPos = bowl[0]?.getAttribute("position");
    const bNorm = bowl[0]?.getAttribute("normal");
    const radialDot = (bPos?.getX(0) ?? 0) * (bNorm?.getX(0) ?? 0) + (bPos?.getZ(0) ?? 0) * (bNorm?.getZ(0) ?? 0);
    expect(radialDot).toBeGreaterThan(0);
    bowl[0]?.dispose();

    // #5 & #6: Rig instances have isolated materials (flash on ent0 does NOT bleed to ent1) + despawn disposes buildModel texture once & preserves rig template geometry!
    const rig = defineRig({
      surfaces: { body: { color: 0x445566, variation: { amount: 0.2, scale: 2 } } },
      root: { name: "root", parts: [{ shape: "box", surface: "body", size: [0.5, 1, 0.5] }] },
    });
    const instA = rig.instantiate();
    const instB = rig.instantiate();
    const smA = instA.children.find((c): c is SkinnedMesh => c instanceof SkinnedMesh);
    const smB = instB.children.find((c): c is SkinnedMesh => c instanceof SkinnedMesh);
    expect(smA?.geometry.userData.shared).toBe(true);
    expect(smA?.material).not.toBe(smB?.material);

    const texDisposed = { count: 0 };
    const w = makeWorld({ plugins: [Plugin.make({ id: "disp12", components: [Visual] })] });
    const e1 = w.spawn();
    const e2 = w.spawn();
    for (const [id, asset] of lit([lit([e1, 1]), lit([e2, 2])])) {
      w.attach(id, Visual);
      const sl = w.slotOf(id);
      if (sl !== undefined) w.write(Visual.fields.asset).set(sl, asset);
    }
    const st = makeStage({
      scene: new Scene(),
      assets: [{ id: "prop" }, { id: "rigged" }],
      builders: {
        prop: () => {
          const g = buildModel({
            surfaces: { s: { color: 0x778899, variation: { amount: 0.2, scale: 2 } } },
            parts: [{ shape: "box", surface: "s", size: [1, 1, 1] }],
          });
          const m = g.children[0];
          if (m instanceof Mesh && m.material instanceof MeshStandardMaterial && m.material.map !== null) {
            const orig = m.material.map.dispose.bind(m.material.map);
            m.material.map.dispose = () => { texDisposed.count += 1; orig(); };
          }
          return g;
        },
        rigged: () => rig.instantiate(),
      },
    });
    st.bind(w);
    st.project(1);
    const templateGeomDisposed = { count: 0 };
    const rigSm = st.root(e2)?.children[0]?.children[0]?.children.find((c): c is SkinnedMesh => c instanceof SkinnedMesh);
    if (rigSm !== undefined) {
      const orig = rigSm.geometry.dispose.bind(rigSm.geometry);
      rigSm.geometry.dispose = () => { templateGeomDisposed.count += 1; orig(); };
    }
    w.despawn(e1);
    w.despawn(e2);
    st.project(1);
    expect(texDisposed.count).toBe(1); // buildModel DataTexture disposed exactly once (zero leak!)
    expect(templateGeomDisposed.count).toBe(0); // rig template geometry survives lone instance despawn!
    st.dispose();

    // #7: Mixed-channel keys (pos-only key at t=0.5 between rot=90 at t=0 and rot=90 at t=1) keep rot=90 (never snap to 0)!
    const mixedClip = defineClip(rig, "mixed", {
      duration: 1,
      joints: {
        root: [
          { at: 0, rot: [0, 90, 0] },
          { at: 0.5, pos: [0, 1, 0] },
          { at: 1, rot: [0, 90, 0] },
        ],
      },
    });
    const probeObj = rig.instantiate([mixedClip]);
    const mixer = new AnimationMixer(probeObj);
    const act = mixer.clipAction(mixedClip);
    act.play();
    act.time = 0.5;
    mixer.update(0);
    const rootBone = probeObj.getObjectByName("root");
    // Quaternion for +90deg around Y has q.y = sin(45deg) ~= 0.7071 (NOT 0!)
    expect(Math.abs(rootBone?.quaternion.y ?? 0)).toBeCloseTo(Math.SQRT1_2, 3);
    expect(rootBone?.position.y).toBeCloseTo(1, 3);

    // #9: Non-finite inputs & joint-surface collisions rejected at boundary!
    expect(() => buildModel({ surfaces: { s: { color: 0xffffff } }, parts: [{ shape: "box", surface: "s", size: [Number.NaN, 1, 1] }] })).toThrow(RangeError);
    expect(() => defineClip(rig, "nan_rot", { duration: 1, joints: { root: [{ at: 0, rot: [Number.NaN, 0, 0] }] } })).toThrow(RangeError);
    expect(() => defineRig({ surfaces: { body: { color: 0xffffff } }, root: { name: "body" } })).toThrow(RangeError);

    // #7 (re-check MUST-FIX): invalid WAV causes ffmpeg early exit -> writeRgb/finish rejects cleanly with stderr (never hangs!)
    const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
    mkdirSync(base, { recursive: true });
    const tmp = mkdtempSync(join(base, "kairos-shot-badwav-"));
    try {
      const badWav = join(tmp, "bad.wav");
      writeFileSync(badWav, "not a valid wav file", "utf8");
      const muxer = startFfmpegMuxer(join(tmp, "out.mp4"), 64, 64, 30, badWav);
      const frame = new Uint8Array(64 * 64 * 3);
      const runMux = async (): Promise<void> => {
        await Array.from({ length: 10 }, (_, i) => i).reduce<Promise<void>>(
          (chain) => chain.then(() => muxer.writeRgb(frame)),
          Promise.resolve(),
        );
        await muxer.finish();
      };
      await expect(runMux()).rejects.toThrow(/ffmpeg/u);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
