// Internal 3D Dawn contact-sheet renderer (`model` 4-view + height ruler + 64px silhouette, `anim` strip with per-bone & loop-seam metrics, `vfx` dark/light strip with custom textures).

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Predicate } from "effect";
import {
  AnimationMixer, Bone, Box3, BufferGeometry, Color, Float32BufferAttribute, LineBasicMaterial,
  LineSegments, MeshBasicMaterial, PerspectiveCamera, Quaternion, Scene, Vector3, type Object3D, type Texture,
} from "three/webgpu";
import { makeLightRig } from "../client/light.ts";
import { createKairosRenderer } from "../client/renderer.ts";
import { makeVfx, type VfxOp } from "../client/vfx.ts";
import { awaitNextFrame, encodePng, openDawnHost } from "./_dawn.ts";
import { loadGlbHeadless } from "./_glb.ts";

export interface Preview3dRequest {
  readonly file: string;
  readonly out: string;
  readonly mod: Record<string, unknown> | undefined;
  readonly clip?: string;
  readonly cue?: string;
  readonly frames: number;
}

const isObject3DLike = (v: unknown): v is Object3D => Predicate.isObject(v) && "isObject3D" in v && v.isObject3D === true;
const isTextureLike = (v: unknown): v is Texture => Predicate.isObject(v) && "isTexture" in v && v.isTexture === true;
const isVfxOpLike = (v: unknown): v is VfxOp =>
  Predicate.isObject(v) && (v.kind === "burst" || v.kind === "mesh" || v.kind === "light") && typeof v.life === "number";

function extractCueTable(raw: unknown): Readonly<Record<string, ReadonlyArray<VfxOp>>> | undefined {
  if (!Predicate.isObject(raw)) return undefined;
  const out: Record<string, ReadonlyArray<VfxOp>> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v) && v.every(isVfxOpLike)) out[k] = v;
  }
  return out;
}

function extractTextures(raw: unknown): Readonly<Record<string, Texture>> | undefined {
  if (!Predicate.isObject(raw)) return undefined;
  const out: Record<string, Texture> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isTextureLike(v)) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function makeHeightRuler(maxY: number, offsetX: number): LineSegments {
  const top = Math.max(1, Math.ceil(maxY));
  const verts: number[] = [offsetX, 0, 0, offsetX, top, 0];
  for (let y = 0; y <= top; y += 0.5) {
    const tick = Number.isInteger(y) ? 0.14 : 0.07;
    verts.push(offsetX - tick, y, 0, offsetX + tick, y, 0);
  }
  const geo = new BufferGeometry();
  geo.setAttribute("position", new Float32BufferAttribute(verts, 3));
  return new LineSegments(geo, new LineBasicMaterial({ color: 0xdddddd }));
}

function frameSubject(obj: Object3D): { readonly center: Vector3; readonly radius: number; readonly maxY: number } {
  obj.updateMatrixWorld(true);
  const box = new Box3().setFromObject(obj);
  const size = box.getSize(new Vector3());
  const center = box.getCenter(new Vector3());
  const radius = Math.max(0.5, size.length() * 0.5);
  return { center, radius, maxY: Math.max(0.1, box.max.y) };
}

function renderVfxStrip(
  ctx: { readonly r: Awaited<ReturnType<typeof createKairosRenderer>>["renderer"]; readonly scene: Scene; readonly cam: PerspectiveCamera },
  ops: ReadonlyArray<VfxOp>,
  frames: number,
  textures: Readonly<Record<string, Texture>> | undefined,
): string {
  const { r, scene, cam } = ctx;
  const vfx = makeVfx({ scene, ...(textures === undefined ? {} : { textures }) });
  vfx.play(ops, { x: 0, y: 0.5, z: 0 });
  const maxLife = ops.reduce((best, op) => Math.max(best, op.life), 0.3);
  const dt = (maxLife * 0.9) / Math.max(1, frames);
  cam.position.set(0, 2.2, 5.5);
  cam.lookAt(0, 0.6, 0);
  cam.aspect = 2;
  cam.updateProjectionMatrix();
  for (let i = 0; i < frames; i += 1) {
    vfx.step(dt, cam);
    const x = i * 256;
    scene.background = new Color(0x0f1218);
    r.setViewport(x, 128, 256, 128); r.setScissor(x, 128, 256, 128); r.setScissorTest(true);
    r.clear(); r.render(scene, cam);
    scene.background = new Color(0xdce6f2);
    r.setViewport(x, 0, 256, 128); r.setScissor(x, 0, 256, 128);
    r.clear(); r.render(scene, cam);
  }
  const liveEnd = vfx.live;
  vfx.dispose();
  return `[kairos preview vfx] frames=${String(frames)} maxLife=${maxLife.toFixed(2)}s liveEnd=${String(liveEnd)}`;
}

interface BonePoseSample { readonly pos: Vector3; readonly quat: Quaternion }

function sampleBoneWorldPoses(bones: ReadonlyArray<Object3D>): ReadonlyArray<BonePoseSample> {
  return bones.map((b) => ({ pos: b.getWorldPosition(new Vector3()), quat: b.getWorldQuaternion(new Quaternion()) }));
}

function maxBoneDelta(prev: ReadonlyArray<BonePoseSample>, cur: ReadonlyArray<BonePoseSample>): { readonly dist: number; readonly angle: number } {
  const m = { dist: 0, angle: 0 };
  for (let b = 0; b < cur.length; b += 1) {
    const a = prev[b]; const c = cur[b];
    if (a === undefined || c === undefined) continue;
    m.dist = Math.max(m.dist, c.pos.distanceTo(a.pos));
    m.angle = Math.max(m.angle, c.quat.angleTo(a.quat));
  }
  return m;
}

function computeAnimMetrics(samples: ReadonlyArray<ReadonlyArray<BonePoseSample>>) {
  const m = { maxStep: 0, maxAngle: 0 };
  for (let f = 1; f < samples.length; f += 1) {
    const prev = samples[f - 1]; const cur = samples[f];
    if (prev === undefined || cur === undefined) continue;
    const d = maxBoneDelta(prev, cur);
    m.maxStep = Math.max(m.maxStep, d.dist);
    m.maxAngle = Math.max(m.maxAngle, d.angle);
  }
  const first = samples[0]; const last = samples[samples.length - 1];
  const seam = first !== undefined && last !== undefined ? maxBoneDelta(first, last) : { dist: 0, angle: 0 };
  return { maxStep: m.maxStep, maxAngle: m.maxAngle, seam: seam.dist, seamAngle: seam.angle };
}

async function renderAnimStrip(
  ctx: { readonly r: Awaited<ReturnType<typeof createKairosRenderer>>["renderer"]; readonly scene: Scene; readonly cam: PerspectiveCamera },
  obj: Object3D,
  clipName: string,
  frames: number,
): Promise<string> {
  const { r, scene, cam } = ctx;
  const { center, radius } = frameSubject(obj);
  const dist = radius * 2.8;
  const clip = obj.animations.find((a) => a.name === clipName);
  if (clip === undefined) throw new RangeError(`Unknown clip "${clipName}". Available: [${obj.animations.map((a) => a.name).join(", ")}]`);
  const tracked: Object3D[] = [];
  obj.traverse((n) => { if (n instanceof Bone) tracked.push(n); });
  if (tracked.length === 0) tracked.push(obj);

  const mixer = new AnimationMixer(obj);
  const action = mixer.clipAction(clip);
  action.play();
  scene.background = new Color(0x1b2029);
  cam.position.set(center.x + dist * 0.65, center.y + radius * 0.35, center.z + dist * 0.75);
  cam.lookAt(center);
  const dt = clip.duration / Math.max(1, frames - 1);
  const samples: Array<ReadonlyArray<BonePoseSample>> = [];
  const renderCell = async (i: number): Promise<void> => {
    action.time = Math.min(clip.duration, i * dt);
    mixer.update(0);
    obj.updateMatrixWorld(true);
    samples.push(sampleBoneWorldPoses(tracked));
    await awaitNextFrame();
    r.setViewport(i * 256, 0, 256, 256); r.setScissor(i * 256, 0, 256, 256); r.setScissorTest(true);
    r.clear(); r.render(scene, cam);
  };
  await Array.from({ length: frames }, (_, i) => i).reduce<Promise<void>>((chain, i) => chain.then(() => renderCell(i)), Promise.resolve());
  const { maxStep, maxAngle, seam, seamAngle } = computeAnimMetrics(samples);
  return `[kairos preview anim] clip="${clipName}" dur=${clip.duration.toFixed(2)}s bones=${String(tracked.length)} maxBoneStep=${maxStep.toFixed(3)}m maxBoneRot=${maxAngle.toFixed(3)}rad loopSeam=${seam.toFixed(3)}m/${seamAngle.toFixed(3)}rad`;
}

function renderModelSheet(r: Awaited<ReturnType<typeof createKairosRenderer>>["renderer"], scene: Scene, cam: PerspectiveCamera, obj: Object3D, outPath: string): string {
  const { center, radius, maxY } = frameSubject(obj);
  const dist = radius * 2.8;
  const ruler = makeHeightRuler(maxY, center.x - radius * 0.85);
  scene.add(ruler);
  scene.background = new Color(0x1c212b);
  const views: ReadonlyArray<{ readonly vx: number; readonly vy: number; readonly pos: readonly [number, number, number] }> = [
    { vx: 0, vy: 512, pos: [center.x, center.y, center.z + dist] },
    { vx: 512, vy: 512, pos: [center.x + dist, center.y, center.z] },
    { vx: 0, vy: 0, pos: [center.x + dist * 0.7, center.y + dist * 0.35, center.z + dist * 0.7] },
    { vx: 512, vy: 0, pos: [center.x, center.y + dist * 1.2, center.z + 0.01] },
  ];
  for (const v of views) {
    cam.position.set(v.pos[0], v.pos[1], v.pos[2]);
    cam.lookAt(center);
    r.setViewport(v.vx, v.vy, 512, 512); r.setScissor(v.vx, v.vy, 512, 512); r.setScissorTest(true);
    r.clear(); r.render(scene, cam);
  }
  ruler.visible = false;
  scene.overrideMaterial = new MeshBasicMaterial({ color: 0x050505 });
  scene.background = new Color(0xf0f0f0);
  cam.position.set(center.x + dist * 0.7, center.y + dist * 0.35, center.z + dist * 0.7);
  cam.lookAt(center);
  r.setViewport(952, 952, 64, 64); r.setScissor(952, 952, 64, 64);
  r.clear(); r.render(scene, cam);
  return `[kairos preview model] height=${maxY.toFixed(2)}m radius=${radius.toFixed(2)}m out=${outPath}`;
}

async function resolve3dModel(req: Preview3dRequest): Promise<Object3D> {
  const abs = resolve(req.file);
  if (abs.toLowerCase().endsWith(".glb")) {
    const glb = await loadGlbHeadless(abs);
    glb.scene.animations = [...glb.animations];
    return glb.scene;
  }
  const modelFn = typeof req.mod?.model === "function" ? req.mod.model : typeof req.mod?.default === "function" ? req.mod.default : undefined;
  if (modelFn === undefined) throw new RangeError(`Preview file "${req.file}" must export model(), view2d(), or be a .glb`);
  const obj: unknown = modelFn();
  if (!isObject3DLike(obj)) throw new RangeError("model() must return a Three.js Object3D");
  return obj;
}

export async function runPreview3d(req: Preview3dRequest): Promise<string> {
  const width = req.clip !== undefined || req.cue !== undefined ? req.frames * 256 : 1024;
  const height = req.clip !== undefined || req.cue !== undefined ? 256 : 1024;
  const host = await openDawnHost(req.file, width, height);
  const kr = await createKairosRenderer({ canvas: host.canvas, device: host.device, width, height, drs: false, fxaa: false });
  const r = kr.renderer;
  try {
    const scene = new Scene();
    const rig = makeLightRig(scene);
    const cam = new PerspectiveCamera(40, 1, 0.05, 200);
    r.autoClear = false;
    const outPath = resolve(req.out);
    const msg = await (async () => {
      if (req.cue !== undefined) {
        const cues = extractCueTable(req.mod?.cues);
        const ops = cues?.[req.cue];
        if (ops === undefined) throw new RangeError(`Unknown cue "${req.cue}" in "${req.file}"`);
        return renderVfxStrip({ r, scene, cam }, ops, req.frames, extractTextures(req.mod?.textures));
      }
      const obj = await resolve3dModel(req);
      scene.add(obj);
      return req.clip !== undefined ? await renderAnimStrip({ r, scene, cam }, obj, req.clip, req.frames) : renderModelSheet(r, scene, cam, obj, outPath);
    })();
    const { bytes, bgra, bytesPerRow } = await host.readPixels();
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, encodePng(bytes, width, height, bgra, bytesPerRow));
    rig.dispose();
    return msg;
  } finally {
    await kr.dispose();
    host.close();
  }
}
