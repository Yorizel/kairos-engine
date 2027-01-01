// kairos/client/instances — GPU Pose-Texture Animated Crowd Instancing (`makeInstances`):
// Plain Mesh + InstancedBufferGeometry (vertex-stage GPU skinning BEFORE instance matrix, view-space varying cofactor normals + DoubleSide flip!),
// single InstancedInterleavedBuffer (StaticDrawUsage + dirty addUpdateRange, <= 6 vertex buffers), baked root-relative child transforms,
// 60 fps RGBA32F pose texture + separate small livePoses RGBA32F texture, per-instance tint & flash, full PBR maps & forceSinglePass transparents.

import { Predicate } from "effect";
import {
  AnimationMixer,
  Color,
  DataTexture,
  FloatType,
  Group,
  InstancedBufferGeometry,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  LoopOnce,
  Matrix4,
  Mesh,
  MeshStandardNodeMaterial,
  NearestFilter,
  RGBAFormat,
  StaticDrawUsage,
  Vector2,
  type AnimationClip,
  type BufferGeometry,
  type Material,
  type Node,
  type Object3D,
  type Skeleton,
  type SkinnedMesh,
} from "three/webgpu";
import {
  Fn,
  attribute,
  cross,
  dot,
  int,
  ivec2,
  materialColor,
  materialEmissive,
  normalGeometry,
  normalLocal,
  positionGeometry,
  select,
  textureLoad,
  vec3,
  vec4,
} from "three/tsl";
import { clone as cloneSkinned } from "three/addons/utils/SkeletonUtils.js";

export interface InstancesOptions {
  /** Template `Object3D` (static `Mesh`, `SkinnedMesh`, or multi-mesh GLB `Group`). */
  readonly model: Object3D;
  /** Parent container/scene where the instanced mesh group is attached. */
  readonly parent: Object3D;
  /** Maximum concurrent instances (`>= 1`). */
  readonly capacity: number;
  /** Optional animation clips baked once at `bakeFps` (default 60) into an RGBA32F GPU pose texture (0 CPU skinning!). */
  readonly clips?: ReadonlyArray<AnimationClip>;
  /** Baked clip sample rate in frames per second (default `60`). */
  readonly bakeFps?: number;
  /** Optional number of reserved rows in a separate small RGBA32F live-pose texture (updating live poses never re-uploads baked clips!). */
  readonly livePoses?: number;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
}

export interface InstanceUpdate {
  readonly matrix?: Matrix4;
  /** Baked clip name (throws `RangeError` if unknown; preserves slot's previous clip when omitted!). */
  readonly clip?: string;
  /** Clip playback time in seconds (wraps when `loop !== false`). */
  readonly time?: number;
  readonly loop?: boolean;
  /** Optional live pose row index in `0..livePoses-1` (`-1` or `undefined` uses baked clip texture). */
  readonly livePose?: number;
  /** Per-instance albedo tint hex color (default white `0xffffff`). */
  readonly tint?: number | Color;
  /** Per-instance additive emissive flash (color + intensity; `intensity = 0` clears). */
  readonly flash?: { readonly color: number; readonly intensity: number };
}

export interface InstancesPool {
  readonly root: Group;
  readonly meshes: ReadonlyArray<Mesh>;
  readonly capacity: number;
  readonly live: number;
  readonly clipNames: ReadonlyArray<string>;
  /** Acquires a stable slot index in `0..capacity-1`, or `-1` when full. */
  acquire(): number;
  set(slot: number, update: InstanceUpdate): void;
  /** Uploads a live Three.js `Skeleton`'s current bone matrices into live pose row `liveIndex` (touches ONLY the small `livePoseTex`). */
  setLivePose(liveIndex: number, skeleton: Skeleton): void;
  release(slot: number): void;
  /** Flushes ONLY dirty interleaved buffer ranges & dirty live pose texture to GPU. */
  flush(): void;
  dispose(): void;
}

const STRIDE = 20; // 5 vec4 attributes: iRow0(0), iRow1(4), iRow2(8), iTint(12..14)+poseRow(15), iFlash(16..18)+liveRow(19)
const IDENTITY = new Matrix4();

interface BakedClipSpan {
  readonly startRow: number;
  readonly frameCount: number;
  readonly duration: number;
}

interface PoseTextures {
  readonly boneCount: number;
  readonly bindMatrix: Matrix4;
  readonly bakedTex: DataTexture;
  readonly liveTex: DataTexture;
  readonly liveData: Float32Array;
  readonly liveRows: number;
  readonly clips: ReadonlyMap<string, BakedClipSpan>;
}

const isMeshLike = (v: unknown): v is Mesh => Predicate.isObject(v) && v.isMesh === true && Predicate.isObject(v.geometry) && v.material !== undefined;
const isSkinnedLike = (v: unknown): v is SkinnedMesh => isMeshLike(v) && Predicate.isObject(v) && v.isSkinnedMesh === true && Predicate.isObject(v.skeleton);

function writeMatrixRows(dst: Float32Array, offset: number, mat: Matrix4): void {
  const e = mat.elements;
  // Store 3x4 row-major affine matrix (column-major Three Matrix4 elements -> row-major):
  dst[offset] = e[0]; dst[offset + 1] = e[4]; dst[offset + 2] = e[8]; dst[offset + 3] = e[12];
  dst[offset + 4] = e[1]; dst[offset + 5] = e[5]; dst[offset + 6] = e[9]; dst[offset + 7] = e[13];
  dst[offset + 8] = e[2]; dst[offset + 9] = e[6]; dst[offset + 10] = e[10]; dst[offset + 11] = e[14];
}

function writeSkeletonToRow(
  skeleton: Skeleton,
  dst: Float32Array,
  rowOffset: number,
  scratch: { readonly tmp: Matrix4; readonly invRoot?: Matrix4; readonly bindMat?: Matrix4 },
): void {
  const bones = skeleton.bones;
  const invs = skeleton.boneInverses;
  for (let b = 0; b < bones.length; b += 1) {
    const bone = bones[b];
    const inv = invs[b];
    if (bone === undefined || inv === undefined) continue;
    scratch.tmp.multiplyMatrices(bone.matrixWorld, inv);
    if (scratch.bindMat !== undefined) scratch.tmp.multiply(scratch.bindMat);
    if (scratch.invRoot !== undefined) scratch.tmp.premultiply(scratch.invRoot);
    writeMatrixRows(dst, rowOffset + b * 12, scratch.tmp);
  }
}

function makeRgba32fTex(data: Float32Array, width: number, height: number): DataTexture {
  const tex = new DataTexture(data, width, height, RGBAFormat, FloatType);
  tex.magFilter = NearestFilter;
  tex.minFilter = NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function bakePoseTextures(
  templateRoot: Object3D,
  clips: ReadonlyArray<AnimationClip>,
  bakeFps: number,
  livePoseCount: number,
): PoseTextures | undefined {
  let firstSkinned: SkinnedMesh | undefined;
  templateRoot.traverse((n) => { if (firstSkinned === undefined && isSkinnedLike(n)) firstSkinned = n; });
  if (firstSkinned === undefined) return undefined;

  const bakeRoot = cloneSkinned(templateRoot);
  // Keep template root's scale/position (e.g. VisualAsset.height normalization!) while stripping any scene parent!
  bakeRoot.position.copy(templateRoot.position);
  bakeRoot.quaternion.copy(templateRoot.quaternion);
  bakeRoot.scale.copy(templateRoot.scale);
  bakeRoot.updateMatrixWorld(true);
  let bakeSkinned: SkinnedMesh | undefined;
  bakeRoot.traverse((n) => { if (bakeSkinned === undefined && isSkinnedLike(n)) bakeSkinned = n; });
  if (bakeSkinned === undefined) return undefined;

  const skel = bakeSkinned.skeleton;
  const boneCount = Math.max(1, skel.bones.length);
  const texW = boneCount * 3;
  const clipSpans = new Map<string, BakedClipSpan>();
  const clipFrameSpecs: Array<{ readonly clip: AnimationClip; readonly frameCount: number; readonly startRow: number }> = [];
  let totalRows = 1; // Row 0 = bind pose
  for (const clip of clips) {
    if (clip.name.length === 0 || clipSpans.has(clip.name)) continue;
    const frameCount = Math.max(1, Math.ceil(Math.max(0, clip.duration) * bakeFps) + 1);
    const span: BakedClipSpan = { startRow: totalRows, frameCount, duration: clip.duration };
    clipSpans.set(clip.name, span);
    clipFrameSpecs.push({ clip, frameCount, startRow: totalRows });
    totalRows += frameCount;
  }

  const bakedData = new Float32Array(texW * totalRows * 4);
  const scratch = { tmp: new Matrix4(), bindMat: bakeSkinned.bindMatrix };
  bakeRoot.updateMatrixWorld(true);
  writeSkeletonToRow(skel, bakedData, 0, scratch);

  if (clipFrameSpecs.length > 0) {
    const mixer = new AnimationMixer(bakeRoot);
    for (const spec of clipFrameSpecs) {
      const action = mixer.clipAction(spec.clip);
      action.setLoop(LoopOnce, 1);
      action.clampWhenFinished = true;
      action.play();
      for (let f = 0; f < spec.frameCount; f += 1) {
        const t = spec.frameCount <= 1 ? 0 : (f / (spec.frameCount - 1)) * spec.clip.duration;
        mixer.setTime(t);
        bakeRoot.updateMatrixWorld(true);
        writeSkeletonToRow(skel, bakedData, (spec.startRow + f) * texW * 4, scratch);
      }
      action.stop();
      mixer.uncacheClip(spec.clip);
    }
    mixer.uncacheRoot(bakeRoot);
  }

  const liveRows = Math.max(1, livePoseCount);
  const liveData = new Float32Array(texW * liveRows * 4);
  for (let r = 0; r < liveRows; r += 1) liveData.set(bakedData.subarray(0, texW * 4), r * texW * 4);

  return {
    boneCount,
    bindMatrix: bakeSkinned.bindMatrix.clone(),
    bakedTex: makeRgba32fTex(bakedData, texW, totalRows),
    liveTex: makeRgba32fTex(liveData, texW, liveRows),
    liveData,
    liveRows: livePoseCount,
    clips: clipSpans,
  };
}

function buildSkinnedVertexTerms(
  pose: PoseTextures,
  poseRow: Node<"float">,
  liveRow: Node<"float">,
): { readonly pos: Node<"vec3">; readonly nrm: Node<"vec3"> } {
  const skinIdx = attribute<"vec4">("skinIndex", "vec4");
  const skinW = attribute<"vec4">("skinWeight", "vec4");
  const useLive = liveRow.greaterThanEqual(0);
  const bRow = int(poseRow);
  const lRow = int(liveRow);
  const p4 = vec4(positionGeometry, 1);
  const n3 = normalGeometry;

  const sampleBone = (boneF: Node<"float">) => {
    const base = int(boneF).mul(3);
    const r0 = select(useLive, textureLoad(pose.liveTex, ivec2(base, lRow)), textureLoad(pose.bakedTex, ivec2(base, bRow)));
    const r1 = select(useLive, textureLoad(pose.liveTex, ivec2(base.add(1), lRow)), textureLoad(pose.bakedTex, ivec2(base.add(1), bRow)));
    const r2 = select(useLive, textureLoad(pose.liveTex, ivec2(base.add(2), lRow)), textureLoad(pose.bakedTex, ivec2(base.add(2), bRow)));
    return {
      p: vec3(dot(r0, p4), dot(r1, p4), dot(r2, p4)),
      n: vec3(dot(r0.xyz, n3), dot(r1.xyz, n3), dot(r2.xyz, n3)),
    };
  };

  const b0 = sampleBone(skinIdx.x);
  const b1 = sampleBone(skinIdx.y);
  const b2 = sampleBone(skinIdx.z);
  const b3 = sampleBone(skinIdx.w);
  const pos = b0.p.mul(skinW.x).add(b1.p.mul(skinW.y)).add(b2.p.mul(skinW.z)).add(b3.p.mul(skinW.w));
  const nrm = b0.n.mul(skinW.x).add(b1.n.mul(skinW.y)).add(b2.n.mul(skinW.z)).add(b3.n.mul(skinW.w)).normalize();
  return { pos, nrm };
}

function readMatProp<T>(src: Material, key: string, check: (v: unknown) => v is T): T | undefined {
  if (!Predicate.isObject(src) || !(key in src)) return undefined;
  const v: unknown = Reflect.get(src, key);
  return check(v) ? v : undefined;
}

const isNum = (v: unknown): v is number => typeof v === "number";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isColorObj = (v: unknown): v is Color => v instanceof Color;
const isVec2Obj = (v: unknown): v is Vector2 => v instanceof Vector2;
const isTexObj = (v: unknown): v is DataTexture => Predicate.isObject(v) && v.isTexture === true;

function copyOptionalMaps(srcMat: Material, mat: MeshStandardNodeMaterial): void {
  const normalMap = readMatProp(srcMat, "normalMap", isTexObj);
  const normalScale = readMatProp(srcMat, "normalScale", isVec2Obj);
  const roughnessMap = readMatProp(srcMat, "roughnessMap", isTexObj);
  const metalnessMap = readMatProp(srcMat, "metalnessMap", isTexObj);
  const aoMap = readMatProp(srcMat, "aoMap", isTexObj);
  const aoMapIntensity = readMatProp(srcMat, "aoMapIntensity", isNum);
  const emissiveMap = readMatProp(srcMat, "emissiveMap", isTexObj);
  const alphaMap = readMatProp(srcMat, "alphaMap", isTexObj);
  if (normalMap !== undefined) mat.normalMap = normalMap;
  if (normalScale !== undefined) mat.normalScale.copy(normalScale);
  if (roughnessMap !== undefined) mat.roughnessMap = roughnessMap;
  if (metalnessMap !== undefined) mat.metalnessMap = metalnessMap;
  if (aoMap !== undefined) mat.aoMap = aoMap;
  if (aoMapIntensity !== undefined) mat.aoMapIntensity = aoMapIntensity;
  if (emissiveMap !== undefined) mat.emissiveMap = emissiveMap;
  if (alphaMap !== undefined) mat.alphaMap = alphaMap;
}

function buildInstanceMaterial(srcMat: Material, pose: PoseTextures | undefined, isSkinned: boolean): MeshStandardNodeMaterial {
  const transparent = readMatProp(srcMat, "transparent", isBool) ?? false;
  const baseColor = readMatProp(srcMat, "color", isColorObj) ?? new Color(0xffffff);
  const baseMap = readMatProp(srcMat, "map", isTexObj);
  const baseEmissive = readMatProp(srcMat, "emissive", isColorObj) ?? new Color(0x000000);
  const baseEmissiveInt = readMatProp(srcMat, "emissiveIntensity", isNum) ?? 1;
  const alphaTest = readMatProp(srcMat, "alphaTest", isNum) ?? 0;
  const vertexColors = readMatProp(srcMat, "vertexColors", isBool) ?? false;

  const mat = new MeshStandardNodeMaterial({
    color: baseColor,
    ...(baseMap === undefined ? {} : { map: baseMap }),
    emissive: baseEmissive,
    emissiveIntensity: baseEmissiveInt,
    roughness: readMatProp(srcMat, "roughness", isNum) ?? 0.65,
    metalness: readMatProp(srcMat, "metalness", isNum) ?? 0.05,
    transparent,
    opacity: readMatProp(srcMat, "opacity", isNum) ?? 1,
    alphaTest,
    vertexColors,
    side: srcMat.side,
    depthWrite: srcMat.depthWrite,
    ...(transparent ? { forceSinglePass: true } : {}),
  });
  copyOptionalMaps(srcMat, mat);

  const iRow0 = attribute<"vec4">("iRow0", "vec4");
  const iRow1 = attribute<"vec4">("iRow1", "vec4");
  const iRow2 = attribute<"vec4">("iRow2", "vec4");
  const iTint = attribute<"vec4">("iTint", "vec4");
  const iFlash = attribute<"vec4">("iFlash", "vec4");

  const local = isSkinned && pose !== undefined
    ? buildSkinnedVertexTerms(pose, iTint.w, iFlash.w)
    : { pos: positionGeometry, nrm: normalGeometry };

  const localP4 = vec4(local.pos.x, local.pos.y, local.pos.z, 1);
  const instancedPos = vec3(dot(iRow0, localP4), dot(iRow1, localP4), dot(iRow2, localP4));

  // Compute cofactor (inverse-transpose) normal in VERTEX stage and assign to `normalLocal` so Three.js runs
  // full built-in view transform, normalMap tangent-space perturbation, and DoubleSide back-face flip!
  const c0 = cross(iRow1.xyz, iRow2.xyz);
  const c1 = cross(iRow2.xyz, iRow0.xyz);
  const c2 = cross(iRow0.xyz, iRow1.xyz);
  const objNormal = vec3(dot(c0, local.nrm), dot(c1, local.nrm), dot(c2, local.nrm));
  mat.positionNode = Fn(() => {
    normalLocal.assign(objNormal.normalize());
    return instancedPos;
  })();

  // Multiply built-in `materialColor` (preserves map RGBA alpha + vertexColors!) and add flash onto `materialEmissive` (preserves emissiveMap!)
  mat.colorNode = materialColor.mul(vec4(iTint.rgb, 1));
  mat.emissiveNode = materialEmissive.add(iFlash.rgb);
  return mat;
}

function flipGeometryWinding(geo: BufferGeometry): void {
  const idx = geo.getIndex();
  if (idx !== null) {
    for (let i = 0; i < idx.count; i += 3) {
      const b = idx.getX(i + 1);
      idx.setX(i + 1, idx.getX(i + 2));
      idx.setX(i + 2, b);
    }
    idx.needsUpdate = true;
    return;
  }
  const pos = geo.getAttribute("position");
  for (let i = 0; i < pos.count; i += 3) {
    const bx = pos.getX(i + 1); const by = pos.getY(i + 1); const bz = pos.getZ(i + 1);
    pos.setXYZ(i + 1, pos.getX(i + 2), pos.getY(i + 2), pos.getZ(i + 2));
    pos.setXYZ(i + 2, bx, by, bz);
  }
  pos.needsUpdate = true;
}

function buildInstancedMeshFromSource(
  src: Mesh,
  localMat: Matrix4,
  interleaved: InstancedInterleavedBuffer,
  pose: PoseTextures | undefined,
  shadow: { readonly cast: boolean; readonly receive: boolean },
): { readonly mesh: Mesh; readonly geo: InstancedBufferGeometry; readonly ownedSrcGeo: BufferGeometry | undefined; readonly mat: MeshStandardNodeMaterial } {
  const isSkinned = isSkinnedLike(src) && src.geometry.hasAttribute("skinIndex") && src.geometry.hasAttribute("skinWeight");
  const needsBake = !isSkinned && !localMat.equals(IDENTITY);
  const ownedSrcGeo = needsBake ? src.geometry.clone().applyMatrix4(localMat) : undefined;
  if (ownedSrcGeo !== undefined && localMat.determinant() < 0) {
    flipGeometryWinding(ownedSrcGeo);
    ownedSrcGeo.computeVertexNormals();
  }
  const srcGeo = ownedSrcGeo ?? src.geometry;

  const geo = new InstancedBufferGeometry();
  if (srcGeo.index !== null) geo.setIndex(srcGeo.index);
  for (const attrName of ["position", "normal", "uv", "color", "skinIndex", "skinWeight"]) {
    if (srcGeo.hasAttribute(attrName)) geo.setAttribute(attrName, srcGeo.getAttribute(attrName));
  }
  geo.setAttribute("iRow0", new InterleavedBufferAttribute(interleaved, 4, 0, false));
  geo.setAttribute("iRow1", new InterleavedBufferAttribute(interleaved, 4, 4, false));
  geo.setAttribute("iRow2", new InterleavedBufferAttribute(interleaved, 4, 8, false));
  geo.setAttribute("iTint", new InterleavedBufferAttribute(interleaved, 4, 12, false));
  geo.setAttribute("iFlash", new InterleavedBufferAttribute(interleaved, 4, 16, false));
  geo.instanceCount = 0;

  const srcMat = Array.isArray(src.material) ? src.material[0] : src.material;
  const mat = buildInstanceMaterial(srcMat ?? new MeshStandardNodeMaterial(), pose, isSkinned);
  const mesh = new Mesh(geo, mat);
  mesh.name = src.name.length > 0 ? `${src.name}_instanced` : "instanced_mesh";
  mesh.frustumCulled = false;
  mesh.castShadow = shadow.cast;
  mesh.receiveShadow = shadow.receive;
  return { mesh, geo, ownedSrcGeo, mat };
}

function writeZeroSlot(buf: Float32Array, slot: number): void {
  const o = slot * STRIDE;
  for (let i = 0; i < STRIDE; i += 1) buf[o + i] = 0;
  buf[o + 12] = 1; buf[o + 13] = 1; buf[o + 14] = 1; buf[o + 15] = 0;
  buf[o + 19] = -1;
}

function writeIdentitySlot(buf: Float32Array, slot: number): void {
  writeZeroSlot(buf, slot);
  const o = slot * STRIDE;
  buf[o] = 1; buf[o + 5] = 1; buf[o + 10] = 1;
}

function resolveClipRow(pose: PoseTextures | undefined, clip: string | undefined, time: number | undefined, loop: boolean | undefined): number {
  if (pose === undefined || clip === undefined) return 0;
  const span = pose.clips.get(clip);
  if (span === undefined) {
    throw new RangeError(`Unknown clip "${clip}" on instanced pool. Available clips: [${Array.from(pose.clips.keys()).join(", ")}]`);
  }
  if (span.frameCount <= 1 || span.duration <= 0) return span.startRow;
  const raw = time ?? 0;
  const t = loop === false
    ? Math.max(0, Math.min(span.duration, raw))
    : ((raw % span.duration) + span.duration) % span.duration;
  const f = Math.min(span.frameCount - 1, Math.floor((t / span.duration) * (span.frameCount - 1) + 0.5));
  return span.startRow + f;
}

function applySlotAppearance(
  data: Float32Array,
  slot: number,
  slotClips: Array<string | undefined>,
  update: InstanceUpdate,
  ctx: { readonly pose: PoseTextures | undefined; readonly scratchColor: Color },
): void {
  const o = slot * STRIDE;
  if (update.tint !== undefined) {
    const c = typeof update.tint === "number" ? ctx.scratchColor.setHex(update.tint) : update.tint;
    data[o + 12] = c.r; data[o + 13] = c.g; data[o + 14] = c.b;
  }
  if (update.clip !== undefined) slotClips[slot] = update.clip;
  if (update.clip !== undefined || update.time !== undefined) {
    data[o + 15] = resolveClipRow(ctx.pose, slotClips[slot], update.time, update.loop);
  }
  if (update.flash !== undefined) {
    ctx.scratchColor.setHex(update.flash.color);
    const inten = Math.max(0, update.flash.intensity);
    data[o + 16] = ctx.scratchColor.r * inten; data[o + 17] = ctx.scratchColor.g * inten; data[o + 18] = ctx.scratchColor.b * inten;
  }
  if (update.livePose !== undefined) {
    data[o + 19] = ctx.pose !== undefined && update.livePose >= 0 && update.livePose < ctx.pose.liveRows ? update.livePose : -1;
  }
}

export function makeInstances(options: InstancesOptions): InstancesPool {
  if (!Number.isInteger(options.capacity) || options.capacity <= 0) {
    throw new RangeError(`Invalid Instances capacity: ${String(options.capacity)}`);
  }
  const cap = options.capacity;
  const bakeFps = Math.max(10, Math.min(120, Math.floor(options.bakeFps ?? 60)));
  const livePoses = Math.max(0, Math.floor(options.livePoses ?? 0));

  const data = new Float32Array(cap * STRIDE);
  for (let i = 0; i < cap; i += 1) writeZeroSlot(data, i);
  const interleaved = new InstancedInterleavedBuffer(data, STRIDE, 1);
  interleaved.setUsage(StaticDrawUsage);

  options.model.updateMatrixWorld(true);
  // Compute root-relative transforms preserving `options.model`'s own local matrix (e.g. `VisualAsset.height` scale/offset) while stripping any scene parent!
  const parentInv = options.model.parent !== null ? options.model.parent.matrixWorld.clone().invert() : IDENTITY;
  const localMat = new Matrix4();

  const pose = bakePoseTextures(options.model, options.clips ?? options.model.animations, bakeFps, livePoses);
  const root = new Group();
  root.name = "kairos_instances";
  const parts: Array<{ readonly mesh: Mesh; readonly geo: InstancedBufferGeometry; readonly ownedSrcGeo: BufferGeometry | undefined; readonly mat: MeshStandardNodeMaterial }> = [];
  const shadow = { cast: options.castShadow === true, receive: options.receiveShadow !== false };

  options.model.traverse((node) => {
    if (!isMeshLike(node)) return;
    localMat.multiplyMatrices(parentInv, node.matrixWorld);
    const built = buildInstancedMeshFromSource(node, localMat, interleaved, pose, shadow);
    root.add(built.mesh);
    parts.push(built);
  });
  if (parts.length === 0) throw new RangeError("makeInstances model contains no Mesh or SkinnedMesh");
  options.parent.add(root);

  const free: number[] = Array.from({ length: cap }, (_, i) => cap - 1 - i);
  const occupied = new Uint8Array(cap);
  const slotClips = new Array<string | undefined>(cap).fill(undefined);
  const appCtx = { pose, scratchColor: new Color() };
  const liveScratch = { tmp: new Matrix4(), ...(pose === undefined ? {} : { bindMat: pose.bindMatrix }) };
  let live = 0;
  let highWater = 0;
  let dirtyMin = cap;
  let dirtyMax = -1;
  let liveTexDirty = false;

  const markDirty = (slot: number): void => {
    if (slot < dirtyMin) dirtyMin = slot;
    if (slot > dirtyMax) dirtyMax = slot;
  };

  const syncCounts = (): void => {
    for (const p of parts) {
      p.geo.instanceCount = highWater;
      p.mesh.visible = highWater > 0;
    }
  };
  syncCounts();

  return {
    root,
    meshes: parts.map((p) => p.mesh),
    capacity: cap,
    get live(): number { return live; },
    clipNames: pose === undefined ? [] : Array.from(pose.clips.keys()),
    acquire(): number {
      const slot = free.pop();
      if (slot === undefined) return -1;
      occupied[slot] = 1;
      slotClips[slot] = undefined;
      live += 1;
      writeIdentitySlot(data, slot);
      markDirty(slot);
      if (slot + 1 > highWater) { highWater = slot + 1; syncCounts(); }
      return slot;
    },
    set(slot, update): void {
      if (slot < 0 || slot >= cap || occupied[slot] !== 1) return;
      if (update.matrix !== undefined) writeMatrixRows(data, slot * STRIDE, update.matrix);
      applySlotAppearance(data, slot, slotClips, update, appCtx);
      markDirty(slot);
    },
    setLivePose(liveIndex, skeleton): void {
      if (pose === undefined || !Number.isInteger(liveIndex) || liveIndex < 0 || liveIndex >= pose.liveRows) {
        throw new RangeError(`Invalid livePose index ${String(liveIndex)} (livePoses=${String(pose?.liveRows ?? 0)})`);
      }
      writeSkeletonToRow(skeleton, pose.liveData, liveIndex * pose.boneCount * 12, liveScratch);
      liveTexDirty = true;
    },
    release(slot): void {
      if (slot < 0 || slot >= cap || occupied[slot] !== 1) return;
      occupied[slot] = 0;
      slotClips[slot] = undefined;
      live -= 1;
      writeZeroSlot(data, slot);
      markDirty(slot);
      free.push(slot);
      while (highWater > 0 && occupied[highWater - 1] === 0) highWater -= 1;
      syncCounts();
    },
    flush(): void {
      if (dirtyMax >= dirtyMin) {
        interleaved.addUpdateRange(dirtyMin * STRIDE, (dirtyMax - dirtyMin + 1) * STRIDE);
        interleaved.needsUpdate = true;
        dirtyMin = cap;
        dirtyMax = -1;
      }
      if (liveTexDirty && pose !== undefined) {
        pose.liveTex.needsUpdate = true;
        liveTexDirty = false;
      }
    },
    dispose(): void {
      for (const p of parts) {
        p.geo.dispose();
        p.ownedSrcGeo?.dispose();
        p.mat.dispose();
      }
      pose?.bakedTex.dispose();
      pose?.liveTex.dispose();
      options.parent.remove(root);
      root.clear();
    },
  };
}
