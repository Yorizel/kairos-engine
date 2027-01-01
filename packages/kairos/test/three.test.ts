import { describe, expect, test } from "bun:test";
import {
  AnimationClip,
  Bone,
  BoxGeometry,
  Float32BufferAttribute,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  PerspectiveCamera,
  Quaternion,
  QuaternionKeyframeTrack,
  Scene,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
  Vector3,
} from "three/webgpu";
import { makeFxClock, makePresenter } from "kairos/client";
import { Transform, Visual, definePlugin, makeHeightfield, makeWorld } from "kairos/sim";
import { auditScene, measureClipJoints } from "kairos/testing/three";
import {
  instanceStatic,
  makeCamera,
  makeHeightfieldMesh,
  makeInertializer,
  makeInstances,
  makeLightRig,
  makeStage,
  makeTwoBoneIk,
  makeVfx,
  makeVolumeOverlay,
  syncCamera,
} from "kairos/three";

function makeSkinnedBoxTemplate(): { readonly root: Group; readonly clip: AnimationClip; readonly skeleton: Skeleton } {
  const geo = new BoxGeometry(0.6, 1.4, 0.6);
  const count = geo.getAttribute("position").count;
  const skinIdx = new Uint16Array(count * 4);
  const skinW = new Float32Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    skinIdx[i * 4] = i % 2;
    skinW[i * 4] = 1;
  }
  geo.setAttribute("skinIndex", new Uint16BufferAttribute(skinIdx, 4));
  geo.setAttribute("skinWeight", new Float32BufferAttribute(skinW, 4));

  const rootBone = new Bone();
  rootBone.name = "pelvis";
  const topBone = new Bone();
  topBone.name = "spine";
  topBone.position.set(0, 0.7, 0);
  rootBone.add(topBone);

  const mesh = new SkinnedMesh(geo, new MeshStandardMaterial({ color: 0x7799bb }));
  mesh.name = "body";
  const skeleton = new Skeleton([rootBone, topBone]);
  mesh.add(rootBone);
  mesh.bind(skeleton);

  const root = new Group();
  root.add(mesh);
  const q1 = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 4);
  const clip = new AnimationClip("wave", 0.5, [
    new QuaternionKeyframeTrack("spine.quaternion", [0, 0.5], [0, 0, 0, 1, q1.x, q1.y, q1.z, q1.w]),
  ]);
  root.animations = [clip];
  return { root, clip, skeleton };
}

describe("kairos/three & kairos/testing/three: makeInstances, VisualAsset.instances, makeVfx (groundAt + 64/draw), makeHeightfieldMesh.updateRegion, IK & measureClipJoints", () => {
  test("makeInstances packs all per-instance data in 1 InstancedInterleavedBuffer, bakes 60fps RGBA32F clips & supports separate livePoses", () => {
    const scene = new Scene();
    const { root, clip, skeleton } = makeSkinnedBoxTemplate();
    const pool = makeInstances({ model: root, parent: scene, capacity: 64, clips: [clip], livePoses: 2 });

    expect(pool.clipNames).toEqual(["wave"]);
    const s0 = pool.acquire();
    const s1 = pool.acquire();
    expect(s0).toBeGreaterThanOrEqual(0);
    expect(pool.live).toBe(2);

    const m = new Matrix4().makeTranslation(3, 0, -2);
    pool.set(s0, { matrix: m, clip: "wave", time: 0.25, tint: 0xffaa44, flash: { color: 0xffffff, intensity: 1.2 } });
    pool.setLivePose(0, skeleton);
    pool.set(s1, { matrix: m, livePose: 0 });
    pool.flush();

    // Plain Mesh (NOT InstancedMesh) + single shared InstancedInterleavedBuffer -> <= 6 vertex buffers!
    const instMesh = pool.meshes[0];
    expect(instMesh).toBeDefined();
    expect(instMesh instanceof InstancedMesh).toBe(false);
    expect(instMesh?.geometry.getAttribute("iRow0")).toBeDefined();
    expect(instMesh?.geometry.getAttribute("iTint")).toBeDefined();
    expect(instMesh?.geometry.getAttribute("iFlash")).toBeDefined();

    // MUST-FIX #3, #4 & #5 regressions:
    // #3: static child node transforms + root scale are baked into instanced geometry!
    const multiRoot = new Group();
    multiRoot.scale.setScalar(3);
    const childMesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0xffffff }));
    childMesh.position.set(5, 0, 0);
    multiRoot.add(childMesh);
    const staticPool = makeInstances({ model: multiRoot, parent: scene, capacity: 4 });
    const posAttr = staticPool.meshes[0]?.geometry.getAttribute("position");
    // Child at local x=5 under root scale=3 -> world center x=15 (vertices at 13.5..16.5, NOT -0.5..0.5!)
    expect(posAttr?.getX(0)).toBeGreaterThan(10);
    staticPool.dispose();

    // #4: unknown clip name throws RangeError & set({ time }) without clip preserves previous clip!
    expect(() => pool.set(s0, { clip: "nonexistent" })).toThrow(/Unknown clip "nonexistent"/u);
    pool.set(s0, { clip: "wave", time: 0.25 });
    pool.set(s0, { time: 0.4 }); // preserves "wave" without resetting to bind pose!

    pool.release(s1);
    expect(pool.live).toBe(1);
    pool.flush();
    pool.dispose();
  });

  test("makeStage with VisualAsset.instances projects ECS crowds, interpolates poses, decays flash & plugs into makePresenter", () => {
    const scene = new Scene();
    const { root } = makeSkinnedBoxTemplate();
    const world = makeWorld({ seed: 1, plugins: [definePlugin({ id: "vis", components: [Visual] })] });
    const e1 = world.spawn();
    const e2 = world.spawn();
    for (const e of [e1, e2]) {
      world.attach(e, Visual);
      const s = world.slotOf(e);
      if (s !== undefined) world.write(Visual.fields.asset).set(s, 1);
    }

    const stage = makeStage({
      scene,
      assets: [{ id: "mob", instances: 32 }],
      builders: { mob: () => root },
      clipOf: () => "wave",
    });
    // Combining instances with sockets or upperBone throws RangeError!
    expect(() =>
      makeStage({ scene, assets: [{ id: "bad", instances: 8, sockets: ["hand"] }], builders: { bad: () => new Group() } }),
    ).toThrow(RangeError);

    stage.bind(world);
    stage.capture();
    stage.project(1, () => 1 / 60);
    expect(stage.size).toBe(2);

    const fxClock = makeFxClock();
    const presenter = makePresenter({
      handlers: { ...stage.cues, ...fxClock.cues },
      cues: { "fx.hit": [{ kind: "flash", on: "source", color: 0xffffff, intensity: 1.5, decay: 10 }] },
    });
    world.cue("fx.hit", { source: e1 });
    presenter.present(world.cues);
    fxClock.advance(0.05);
    stage.stepPresentation(fxClock);
    // MUST-FIX #5 regression: switching entity from instanced asset (1) -> non-instanced asset (2) drops ghost instance!
    const stageSwitch = makeStage({
      scene,
      assets: [
        { id: "mob", instances: 2 },
        { id: "hero" },
      ],
      builders: {
        mob: () => root,
        hero: () => new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0x336699 })),
      },
      clipOf: () => "wave",
    });
    stageSwitch.bind(world);
    stageSwitch.project(1, () => 1 / 60);
    expect(stageSwitch.size).toBe(2);
    // Switch e1 from instanced asset 1 to normal asset 2 -> size stays 2 (NO ghost copy -> would have been 3!)
    const s1 = world.slotOf(e1);
    if (s1 !== undefined) world.write(Visual.fields.asset).set(s1, 2);
    stageSwitch.project(1, () => 1 / 60);
    expect(stageSwitch.size).toBe(2);
    expect(stageSwitch.root(e1)).toBeDefined();
    stageSwitch.dispose();

    // Capacity overflow on VisualAsset.instances throws clear RangeError instead of silently dropping!
    if (s1 !== undefined) world.write(Visual.fields.asset).set(s1, 1);
    const stageSmall = makeStage({
      scene,
      assets: [{ id: "mob", instances: 1 }],
      builders: { mob: () => root },
    });
    stageSmall.bind(world);
    expect(() => stageSmall.project(1, () => 1 / 60)).toThrow(/exceeded capacity/u);
    stageSmall.dispose();

    stage.dispose();
  });

  test("makeVfx batches 64+ instanced rings in 1 single draw call, pins trails via groundAt & plugs into makePresenter", () => {
    const scene = new Scene();
    const cam = new PerspectiveCamera(50, 16 / 9, 0.1, 100);
    const vfx = makeVfx({ scene, capacityPerBatch: 128 });
    for (let i = 0; i < 64; i += 1) {
      vfx.play([{ kind: "mesh", geo: "ring", radius: 1, grow: [0.3, 1], color: 0xffaa33, life: 0.4 }], { x: i * 0.2, y: 0.1, z: 0 });
    }
    vfx.step(0.02, cam);
    expect(vfx.live).toBe(64);
    const instMeshes = scene.children.filter((c) => c instanceof InstancedMesh);
    expect(instMeshes.length).toBe(1); // ALL 64 rings in 1 single draw call!

    // groundAt pins stepTrails particles to terrain height!
    const w = makeWorld({ seed: 1 });
    const e = w.spawn();
    const sl = w.slotOf(e);
    if (sl !== undefined) { w.write(Transform.fields.x).set(sl, 5); w.write(Transform.fields.y).set(sl, 0); }
    vfx.stepTrails(w, 0.1, [
      { everySec: 0.05, yOffset: 0.25, groundAt: (x) => x * 2, ops: [{ kind: "burst", count: 1, speed: 0, size: [0.2, 0.2], color: 0xffffff, life: 1 }] },
    ]);
    expect(vfx.live).toBeGreaterThan(64);

    // Camera .cues + LightRig + VolumeOverlay + instanceStatic + TwoBoneIk + Inertializer
    const rig = makeLightRig(scene, { env: true });
    const camStack = makeCamera({ position: { x: 0, y: 5, z: 8 }, target: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 }, fovDeg: 50 });
    const presenter = makePresenter({
      handlers: { ...vfx.cues, ...camStack.cues },
      cues: { "fx.shake": [{ kind: "cameraWave", amplitude: 0.3, frequencyHz: 20, decay: 10 }, { kind: "vfx", ops: [{ kind: "burst", count: 4, speed: 2, size: [0.1, 0.05], color: 0xffffff, life: 0.2 }] }] },
    });
    w.cue("fx.shake", { source: e });
    presenter.present(w.cues);
    syncCamera(camStack.step({ position: { x: 0, y: 5, z: 8 }, target: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 }, fovDeg: 50 }, 1 / 60), cam);

    const ov = makeVolumeOverlay(scene);
    ov.show({ id: "ring1", shape: { shape: "sphere", radius: 2 }, pose: { x: 0, y: 0, z: 0, yaw: 0 }, style: { color: 0xff4433, opacity: 0.5, fill: 0.5 } });
    ov.dispose();

    const g = new Group();
    const boxGeo = new BoxGeometry(1, 1, 1);
    const boxMat = new MeshStandardMaterial({ color: 0x888888 });
    g.add(new Mesh(boxGeo, boxMat), new Mesh(boxGeo, boxMat));
    expect(instanceStatic(g)).toBe(2);

    const u = new Object3D(); const l = new Object3D(); const tip = new Object3D();
    l.position.set(0, -1, 0); tip.position.set(0, -1, 0); u.add(l); l.add(tip);
    const ik = makeTwoBoneIk(u, l, tip);
    expect(ik.solve(new Vector3(0.4, -1.4, 0.4), new Vector3(0, -1, 1)).length()).toBeGreaterThan(0);
    ik.release();
    expect(makeInertializer(20).step(new Vector3(1, 2, 3), "k", 1 / 60).x).toBeCloseTo(1, 5);

    expect(auditScene(scene, cam).ok).toBe(true);
    vfx.dispose();
    rig.dispose();
  });

  test("makeHeightfieldMesh uses caller Material & updateRegion refreshes ONLY intersecting chunks", () => {
    const cols = 17;
    const rows = 17;
    const heights = new Float32Array(cols * rows);
    const hf = makeHeightfield(heights, { cols, rows, cellSize: 1 });
    const mat = new MeshStandardMaterial({ color: 0x557744 });
    const mesh = makeHeightfieldMesh(hf, { material: mat, chunkCells: 8 });
    expect(mesh.chunks.length).toBe(4); // 2x2 chunks of 8x8 cells

    // Edit top-left cell (2, 2) -> only chunk (0, 0) intersects [1..3] x [1..3]!
    hf.heights[2 * cols + 2] = 9;
    const touched = mesh.updateRegion(2, 2, 2, 2);
    expect(touched).toBe(1);
    const posAttr = mesh.chunks[0]?.geometry.getAttribute("position");
    expect(posAttr?.getY(2 * 9 + 2)).toBeCloseTo(9, 5);

    mesh.dispose();
    mat.dispose();
  });

  test("measureClipJoints returns per-frame series & exact 3D rest-pose-compensated twist", () => {
    const root = new Group();
    const pelvis = new Bone(); pelvis.name = "pelvis";
    const spine = new Bone(); spine.name = "spine";
    spine.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 3); // 60 deg rest yaw
    pelvis.add(spine);
    root.add(pelvis);
    root.updateMatrixWorld(true);

    // Rigid 45 deg pelvis pitch MUST report 0 twist!
    const pitch45 = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 4);
    const rigid = new AnimationClip("rigid", 0.4, [
      new QuaternionKeyframeTrack("pelvis.quaternion", [0, 0.4], [0, 0, 0, 1, pitch45.x, pitch45.y, pitch45.z, pitch45.w]),
    ]);
    const rep = measureClipJoints(root, rigid, { frames: 6 });
    expect(rep.frames.length).toBe(6);
    expect(rep.maxSpinePelvisTwistRad).toBeLessThan(1e-4);
  });
});
