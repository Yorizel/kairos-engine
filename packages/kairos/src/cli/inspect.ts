// kairos/cli/inspect — Pure Bun binary GLB v2 inspector (0 DOM, ~2 ms): scene-graph transformed bounds, dequantized accessors, instanced triangles, clips, Three.js-sanitized bones, emissive.

import { readFileSync } from "node:fs";
import { Predicate } from "effect";
import { Matrix4, Quaternion, Vector3 } from "three/webgpu";

export interface GlbClipInfo {
  readonly name: string;
  readonly durationSec: number;
}

export interface GlbEmissiveInfo {
  readonly material: string;
  readonly factor: readonly [number, number, number];
  readonly strength: number;
}

export interface GlbInspection {
  readonly path: string;
  readonly clips: ReadonlyArray<GlbClipInfo>;
  readonly bones: ReadonlyArray<string>;
  readonly height: number;
  readonly minY: number;
  readonly maxY: number;
  readonly triangles: number;
  readonly emissive: ReadonlyArray<GlbEmissiveInfo>;
}

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const IDENTITY_MAT = new Matrix4();

// Matches Three.js PropertyBinding.sanitizeNodeName so printed bone names match `makeStage` upperBone & sockets 1:1!
const sanitizeNodeName = (name: string): string => name.replaceAll(/\s/gu, "_").replaceAll(/[[\].:/]/gu, "");

const asRecord = (v: unknown): Record<string, unknown> | undefined => (Predicate.isObject(v) ? { ...v } : undefined);
const asArray = (v: unknown): ReadonlyArray<unknown> => (Array.isArray(v) ? v : []);
const asStr = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const asNum = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const readNumArray = (v: unknown): ReadonlyArray<number> =>
  asArray(v).filter((x): x is number => typeof x === "number" && Number.isFinite(x));

function parseGlbChunks(bytes: Uint8Array): { readonly gltf: Record<string, unknown>; readonly bin: Uint8Array } {
  if (bytes.byteLength < 20) throw new RangeError("File too small to be a valid GLB v2");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) {
    throw new RangeError("Not a valid binary glTF 2.0 (.glb) file");
  }
  const chunk0Len = view.getUint32(12, true);
  if (view.getUint32(16, true) !== CHUNK_JSON || 20 + chunk0Len > bytes.byteLength) {
    throw new RangeError("Invalid GLB JSON chunk");
  }
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + chunk0Len)));
  const gltf = asRecord(parsed);
  if (gltf === undefined) throw new RangeError("GLB JSON root must be an object");

  const binStart = 20 + chunk0Len;
  if (binStart + 8 <= bytes.byteLength && view.getUint32(binStart + 4, true) === CHUNK_BIN) {
    const binLen = view.getUint32(binStart, true);
    return { gltf, bin: bytes.subarray(binStart + 8, Math.min(bytes.byteLength, binStart + 8 + binLen)) };
  }
  return { gltf, bin: new Uint8Array(0) };
}

function dequantizeScale(componentType: number, normalized: boolean): number {
  if (!normalized) return 1;
  switch (componentType) {
    case 5120: return 1 / 127; // BYTE
    case 5121: return 1 / 255; // UNSIGNED_BYTE
    case 5122: return 1 / 32767; // SHORT
    case 5123: return 1 / 65535; // UNSIGNED_SHORT
    default: return 1;
  }
}

interface Aabb3 {
  readonly minX: number; readonly minY: number; readonly minZ: number;
  readonly maxX: number; readonly maxY: number; readonly maxZ: number;
}

function scanBinBox(bv: Record<string, unknown>, acc: Record<string, unknown>, bin: Uint8Array): Aabb3 | undefined {
  const count = asNum(acc.count, 0);
  if (count <= 0 || asNum(acc.componentType, 0) !== 5126) return undefined;
  const base = asNum(bv.byteOffset, 0) + asNum(acc.byteOffset, 0);
  const stride = Math.max(12, asNum(bv.byteStride, 12));
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const b = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
  for (let i = 0; i < count; i += 1) {
    const off = base + i * stride;
    if (off + 12 > bin.byteLength) break;
    const x = dv.getFloat32(off, true); const y = dv.getFloat32(off + 4, true); const z = dv.getFloat32(off + 8, true);
    b.minX = Math.min(b.minX, x); b.maxX = Math.max(b.maxX, x);
    b.minY = Math.min(b.minY, y); b.maxY = Math.max(b.maxY, y);
    b.minZ = Math.min(b.minZ, z); b.maxZ = Math.max(b.maxZ, z);
  }
  return Number.isFinite(b.minY) ? b : undefined;
}

function accessorBox(acc: Record<string, unknown>, bufferViews: ReadonlyArray<unknown>, bin: Uint8Array): Aabb3 | undefined {
  const scale = dequantizeScale(asNum(acc.componentType, 5126), acc.normalized === true);
  const minArr = readNumArray(acc.min);
  const maxArr = readNumArray(acc.max);
  if (minArr.length >= 3 && maxArr.length >= 3) {
    return {
      minX: (minArr[0] ?? 0) * scale, minY: (minArr[1] ?? 0) * scale, minZ: (minArr[2] ?? 0) * scale,
      maxX: (maxArr[0] ?? 0) * scale, maxY: (maxArr[1] ?? 0) * scale, maxZ: (maxArr[2] ?? 0) * scale,
    };
  }
  const bv = asRecord(bufferViews[asNum(acc.bufferView, -1)]);
  return bv === undefined ? undefined : scanBinBox(bv, acc, bin);
}

function readClips(gltf: Record<string, unknown>, accessors: ReadonlyArray<unknown>): ReadonlyArray<GlbClipInfo> {
  const out: GlbClipInfo[] = [];
  for (const [idx, rawAnim] of asArray(gltf.animations).entries()) {
    const anim = asRecord(rawAnim);
    if (anim === undefined) continue;
    const name = asStr(anim.name, `clip_${String(idx)}`);
    const dur = { max: 0 };
    for (const rawSamp of asArray(anim.samplers)) {
      const samp = asRecord(rawSamp);
      const acc = samp === undefined ? undefined : asRecord(accessors[asNum(samp.input, -1)]);
      const maxVals = acc === undefined ? [] : readNumArray(acc.max);
      if (maxVals[0] !== undefined && maxVals[0] > dur.max) dur.max = maxVals[0];
    }
    out.push({ name, durationSec: dur.max });
  }
  return out;
}

function readBones(gltf: Record<string, unknown>, nodes: ReadonlyArray<unknown>): ReadonlyArray<string> {
  const seen = new Set<string>();
  for (const rawSkin of asArray(gltf.skins)) {
    const skin = asRecord(rawSkin);
    for (const jIdx of readNumArray(skin?.joints)) {
      const node = asRecord(nodes[jIdx]);
      seen.add(sanitizeNodeName(asStr(node?.name, `node_${String(jIdx)}`)));
    }
  }
  return Array.from(seen);
}

function readEmissive(gltf: Record<string, unknown>): ReadonlyArray<GlbEmissiveInfo> {
  const out: GlbEmissiveInfo[] = [];
  for (const [idx, rawMat] of asArray(gltf.materials).entries()) {
    const mat = asRecord(rawMat);
    if (mat === undefined) continue;
    const ef = readNumArray(mat.emissiveFactor);
    const r = ef[0] ?? 0; const g = ef[1] ?? 0; const b = ef[2] ?? 0;
    const exts = asRecord(mat.extensions);
    const emExt = asRecord(exts?.KHR_materials_emissive_strength);
    const strength = asNum(emExt?.emissiveStrength, 1);
    if (r > 0 || g > 0 || b > 0) {
      out.push({ material: asStr(mat.name, `material_${String(idx)}`), factor: [r, g, b], strength });
    }
  }
  return out;
}

function nodeLocalMatrix(node: Record<string, unknown>): Matrix4 {
  const mArr = readNumArray(node.matrix);
  if (mArr.length === 16) return new Matrix4().fromArray(mArr);
  const t = readNumArray(node.translation);
  const r = readNumArray(node.rotation);
  const s = readNumArray(node.scale);
  return new Matrix4().compose(
    new Vector3(t[0] ?? 0, t[1] ?? 0, t[2] ?? 0),
    new Quaternion(r[0] ?? 0, r[1] ?? 0, r[2] ?? 0, r[3] ?? 1),
    new Vector3(s[0] ?? 1, s[1] ?? 1, s[2] ?? 1),
  );
}

interface GeomAcc { tris: number; minY: number; maxY: number }

interface GlbTables {
  readonly accessors: ReadonlyArray<unknown>;
  readonly bufferViews: ReadonlyArray<unknown>;
  readonly bin: Uint8Array;
}

function expandBoxY(box: Aabb3, worldMat: Matrix4, acc: GeomAcc): void {
  const corner = new Vector3();
  for (let mask = 0; mask < 8; mask += 1) {
    corner.set((mask & 1) !== 0 ? box.maxX : box.minX, (mask & 2) !== 0 ? box.maxY : box.minY, (mask & 4) !== 0 ? box.maxZ : box.minZ).applyMatrix4(worldMat);
    if (corner.y < acc.minY) acc.minY = corner.y;
    if (corner.y > acc.maxY) acc.maxY = corner.y;
  }
}

function accumulateMesh(mesh: Record<string, unknown>, worldMat: Matrix4, tables: GlbTables, acc: GeomAcc): void {
  for (const rawPrim of asArray(mesh.primitives)) {
    const prim = asRecord(rawPrim);
    if (prim === undefined) continue;
    const mode = asNum(prim.mode, 4);
    const attrs = asRecord(prim.attributes);
    const posAcc = asRecord(tables.accessors[asNum(attrs?.POSITION, -1)]);
    const idxAcc = asRecord(tables.accessors[asNum(prim.indices, -1)]);
    const vertCount = idxAcc !== undefined ? asNum(idxAcc.count, 0) : asNum(posAcc?.count, 0);
    if (mode === 4) acc.tris += Math.floor(vertCount / 3);
    else if (mode === 5 || mode === 6) acc.tris += Math.max(0, vertCount - 2);
    const box = posAcc === undefined ? undefined : accessorBox(posAcc, tables.bufferViews, tables.bin);
    if (box !== undefined) expandBoxY(box, worldMat, acc);
  }
}

function resolveRootNodeIndices(gltf: Record<string, unknown>, nodes: ReadonlyArray<unknown>): ReadonlyArray<number> {
  const scenes = asArray(gltf.scenes);
  if (scenes.length > 0) {
    const activeScene = asRecord(scenes[asNum(gltf.scene, 0)] ?? scenes[0]);
    const roots = readNumArray(activeScene?.nodes);
    if (roots.length > 0) return roots;
  }
  const childSet = new Set<number>();
  for (const rawNode of nodes) {
    for (const c of readNumArray(asRecord(rawNode)?.children)) childSet.add(c);
  }
  const roots: number[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    if (!childSet.has(i)) roots.push(i);
  }
  return roots;
}

function readSceneMetrics(
  gltf: Record<string, unknown>,
  tables: GlbTables,
  nodes: ReadonlyArray<unknown>,
): { readonly triangles: number; readonly minY: number; readonly maxY: number } {
  const meshes = asArray(gltf.meshes);
  const acc: GeomAcc = { tris: 0, minY: Number.POSITIVE_INFINITY, maxY: Number.NEGATIVE_INFINITY };
  const roots = resolveRootNodeIndices(gltf, nodes);
  const visited = new Set<number>();

  function visit(nodeIdx: number, parentMat: Matrix4): void {
    if (visited.has(nodeIdx)) return;
    visited.add(nodeIdx);
    const node = asRecord(nodes[nodeIdx]);
    if (node === undefined) return;
    const worldMat = parentMat.clone().multiply(nodeLocalMatrix(node));
    const meshIdx = node.mesh;
    if (typeof meshIdx === "number") {
      const mesh = asRecord(meshes[meshIdx]);
      // glTF 2.0: skinned meshes ignore their own node transform!
      if (mesh !== undefined) accumulateMesh(mesh, node.skin !== undefined ? IDENTITY_MAT : worldMat, tables, acc);
    }
    for (const childIdx of readNumArray(node.children)) visit(childIdx, worldMat);
  }

  for (const r of roots) visit(r, IDENTITY_MAT);
  if (acc.tris === 0 && !Number.isFinite(acc.minY)) {
    for (const rawMesh of meshes) {
      const mesh = asRecord(rawMesh);
      if (mesh !== undefined) accumulateMesh(mesh, IDENTITY_MAT, tables, acc);
    }
  }
  return { triangles: acc.tris, minY: Number.isFinite(acc.minY) ? acc.minY : 0, maxY: Number.isFinite(acc.maxY) ? acc.maxY : 0 };
}

export function inspectGlbBytes(bytes: Uint8Array, label = "<memory>"): GlbInspection {
  const { gltf, bin } = parseGlbChunks(bytes);
  const accessors = asArray(gltf.accessors);
  const bufferViews = asArray(gltf.bufferViews);
  const nodes = asArray(gltf.nodes);
  const clips = readClips(gltf, accessors);
  const bones = readBones(gltf, nodes);
  const emissive = readEmissive(gltf);
  const geom = readSceneMetrics(gltf, { accessors, bufferViews, bin }, nodes);
  return {
    path: label,
    clips,
    bones,
    height: Math.max(0, geom.maxY - geom.minY),
    minY: geom.minY,
    maxY: geom.maxY,
    triangles: geom.triangles,
    emissive,
  };
}

export function inspectGlb(filePath: string): GlbInspection {
  const bytes = readFileSync(filePath);
  return inspectGlbBytes(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), filePath);
}

export function formatGlbInspection(info: GlbInspection): string {
  const clipStr = info.clips.length === 0 ? "none" : info.clips.map((c) => `${c.name}(${c.durationSec.toFixed(2)}s)`).join(", ");
  const boneStr = info.bones.length === 0 ? "none" : `${String(info.bones.length)} [${info.bones.slice(0, 8).join(", ")}${info.bones.length > 8 ? ", ..." : ""}]`;
  const emStr = info.emissive.length === 0 ? "none" : info.emissive.map((e) => `${e.material}×${e.strength.toFixed(2)}`).join(", ");
  return [
    `[kairos inspect] ${info.path}`,
    `  triangles : ${String(info.triangles)}`,
    `  bounds Y  : minY=${info.minY.toFixed(3)} maxY=${info.maxY.toFixed(3)} height=${info.height.toFixed(3)}`,
    `  clips (${String(info.clips.length)}) : ${clipStr}`,
    `  bones     : ${boneStr}`,
    `  emissive  : ${emStr}`,
  ].join("\n");
}
