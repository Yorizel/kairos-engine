// kairos/client/model — Genre-agnostic declarative 3D model builder (`buildModel`): 7 rich shapes (bevel box, cylinder, cone, capsule,
// lathe with 2D-area winding fix, extrude with clamped bevelOffset, 3D tube), winding-safe mirror:"x", mipmapped procedural PBR variation, sockets & merge per surface.

import {
  Box3,
  BoxGeometry,
  BufferAttribute,
  CapsuleGeometry,
  CatmullRomCurve3,
  ConeGeometry,
  CylinderGeometry,
  DataTexture,
  Euler,
  ExtrudeGeometry,
  Group,
  LatheGeometry,
  LinearFilter,
  LinearMipmapLinearFilter,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  Quaternion,
  RepeatWrapping,
  RGBAFormat,
  Shape,
  TubeGeometry,
  UnsignedByteType,
  Vector2,
  Vector3,
  type BufferGeometry,
} from "three/webgpu";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

export type Vec2Tuple = readonly [x: number, y: number];
export type Vec3Tuple = readonly [x: number, y: number, z: number];

export interface SurfaceVariation {
  readonly amount: number;
  readonly scale: number;
  readonly seed?: number;
}

export interface SurfaceSpec {
  readonly color: number;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly emissive?: number;
  readonly emissiveIntensity?: number;
  readonly variation?: SurfaceVariation;
}

export type PartShape =
  | { readonly shape: "box"; readonly size: Vec3Tuple; readonly bevel?: number; readonly segments?: number }
  | { readonly shape: "cylinder"; readonly rTop: number; readonly rBottom: number; readonly height: number; readonly segments?: number }
  | { readonly shape: "cone"; readonly radius: number; readonly height: number; readonly segments?: number }
  | { readonly shape: "capsule"; readonly radius: number; readonly length: number; readonly segments?: number }
  | { readonly shape: "lathe"; readonly profile: ReadonlyArray<Vec2Tuple>; readonly segments?: number }
  | { readonly shape: "extrude"; readonly points: ReadonlyArray<Vec2Tuple>; readonly depth: number; readonly bevel?: number }
  | { readonly shape: "tube"; readonly path: ReadonlyArray<Vec3Tuple>; readonly radius: number; readonly segments?: number; readonly radialSegments?: number };

export type ModelPart = PartShape & {
  readonly surface: string;
  readonly at?: Vec3Tuple;
  readonly rot?: Vec3Tuple;
  readonly mirror?: "x";
};

export interface ModelSpec {
  readonly surfaces: Readonly<Record<string, SurfaceSpec>>;
  readonly parts: ReadonlyArray<ModelPart>;
  readonly sockets?: Readonly<Record<string, Vec3Tuple>>;
  readonly ground?: boolean;
}

const DEG_TO_RAD = Math.PI / 180;
const TEX_SIZE = 128;

const assertFinite = (v: number, label: string): void => {
  if (!Number.isFinite(v)) throw new RangeError(`Non-finite model ${label}: ${String(v)}`);
};

const assertPosFinite = (v: number, label: string): void => {
  if (!Number.isFinite(v) || v <= 0) throw new RangeError(`Model ${label} must be finite > 0, got ${String(v)}`);
};

const assertNonNegFinite = (v: number, label: string): void => {
  if (!Number.isFinite(v) || v < 0) throw new RangeError(`Model ${label} must be finite >= 0, got ${String(v)}`);
};

const assertVec3Finite = (v: Vec3Tuple, label: string): void => {
  assertFinite(v[0], `${label}[0]`); assertFinite(v[1], `${label}[1]`); assertFinite(v[2], `${label}[2]`);
};

function makeGrainTexture(amount: number, seed: number): DataTexture {
  const data = new Uint8Array(TEX_SIZE * TEX_SIZE * 4);
  const st = { s: (seed || 1) >>> 0 };
  const next = (): number => {
    st.s = (Math.imul(st.s, 1664525) + 1013904223) >>> 0;
    return st.s / 0xffff_ffff;
  };
  const grid = new Float32Array(TEX_SIZE * TEX_SIZE);
  for (let i = 0; i < grid.length; i += 1) grid[i] = next();
  const clamped = Math.max(0, Math.min(1, amount));
  for (let y = 0; y < TEX_SIZE; y += 1) {
    for (let x = 0; x < TEX_SIZE; x += 1) {
      const xm = (x + TEX_SIZE - 1) % TEX_SIZE; const xp = (x + 1) % TEX_SIZE;
      const ym = (y + TEX_SIZE - 1) % TEX_SIZE; const yp = (y + 1) % TEX_SIZE;
      const avg =
        ((grid[ym * TEX_SIZE + xm] ?? 0) + (grid[ym * TEX_SIZE + x] ?? 0) + (grid[ym * TEX_SIZE + xp] ?? 0) +
          (grid[y * TEX_SIZE + xm] ?? 0) + (grid[y * TEX_SIZE + x] ?? 0) * 2 + (grid[y * TEX_SIZE + xp] ?? 0) +
          (grid[yp * TEX_SIZE + xm] ?? 0) + (grid[yp * TEX_SIZE + x] ?? 0) + (grid[yp * TEX_SIZE + xp] ?? 0)) / 10;
      const v = Math.max(0, Math.min(255, Math.round((1 - clamped * 0.5 + (avg - 0.5) * clamped) * 255)));
      const off = (y * TEX_SIZE + x) * 4;
      data[off] = v; data[off + 1] = v; data[off + 2] = v; data[off + 3] = 255;
    }
  }
  const tex = new DataTexture(data, TEX_SIZE, TEX_SIZE, RGBAFormat, UnsignedByteType);
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export function buildSurfaceMaterial(spec: SurfaceSpec): MeshStandardMaterial {
  if (spec.roughness !== undefined) assertNonNegFinite(spec.roughness, "roughness");
  if (spec.metalness !== undefined) assertNonNegFinite(spec.metalness, "metalness");
  if (spec.emissiveIntensity !== undefined) assertNonNegFinite(spec.emissiveIntensity, "emissiveIntensity");
  const mat = new MeshStandardMaterial({
    color: spec.color,
    roughness: spec.roughness ?? 0.65,
    metalness: spec.metalness ?? 0.05,
    ...(spec.emissive === undefined ? {} : { emissive: spec.emissive }),
    ...(spec.emissiveIntensity === undefined ? {} : { emissiveIntensity: spec.emissiveIntensity }),
  });
  if (spec.variation !== undefined && spec.variation.amount > 0) {
    assertNonNegFinite(spec.variation.amount, "variation.amount");
    assertPosFinite(spec.variation.scale, "variation.scale");
    const tex = makeGrainTexture(spec.variation.amount, spec.variation.seed ?? 17);
    const scale = Math.max(0.05, spec.variation.scale);
    tex.repeat.set(scale, scale);
    mat.map = tex;
    mat.roughnessMap = tex;
  }
  return mat;
}

// Signed 2D area of a lathe profile closed to the Y axis: positive for bottom-to-top outward profiles, negative for top-to-bottom!
function latheProfileSignedArea(profile: ReadonlyArray<Vec2Tuple>): number {
  const acc = { area: 0 };
  for (let i = 1; i < profile.length; i += 1) {
    const a = profile[i - 1];
    const b = profile[i];
    if (a === undefined || b === undefined) continue;
    acc.area += (a[0] + b[0]) * (b[1] - a[1]);
  }
  return acc.area * 0.5;
}

function flipWinding(geo: BufferGeometry): void {
  const idx = geo.getIndex();
  if (idx !== null) {
    for (let i = 0; i < idx.count; i += 3) {
      const b = idx.getX(i + 1);
      idx.setX(i + 1, idx.getX(i + 2));
      idx.setX(i + 2, b);
    }
    idx.needsUpdate = true;
    geo.computeVertexNormals();
    return;
  }
  const pos = geo.getAttribute("position");
  for (let i = 0; i < pos.count; i += 3) {
    const bx = pos.getX(i + 1); const by = pos.getY(i + 1); const bz = pos.getZ(i + 1);
    pos.setXYZ(i + 1, pos.getX(i + 2), pos.getY(i + 2), pos.getZ(i + 2));
    pos.setXYZ(i + 2, bx, by, bz);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
}

function buildExtrudeShape(part: Extract<PartShape, { readonly shape: "extrude" }>): BufferGeometry {
  if (part.points.length < 3) throw new RangeError("extrude shape requires at least 3 polygon points");
  assertPosFinite(part.depth, "extrude.depth");
  const rawBevel = part.bevel ?? 0;
  assertNonNegFinite(rawBevel, "extrude.bevel");
  const bBounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  for (const [x, y] of part.points) {
    assertFinite(x, "extrude.x"); assertFinite(y, "extrude.y");
    if (x < bBounds.minX) bBounds.minX = x; if (x > bBounds.maxX) bBounds.maxX = x;
    if (y < bBounds.minY) bBounds.minY = y; if (y > bBounds.maxY) bBounds.maxY = y;
  }
  const maxBevel = Math.min(part.depth * 0.45, Math.min(bBounds.maxX - bBounds.minX, bBounds.maxY - bBounds.minY) * 0.45);
  const b = Math.min(rawBevel, Math.max(0, maxBevel));
  const innerDepth = Math.max(1e-4, part.depth - b * 2);
  const s = new Shape(part.points.map(([x, y]) => new Vector2(x, y)));
  const geo = new ExtrudeGeometry(s, {
    depth: innerDepth,
    bevelEnabled: b > 0,
    bevelThickness: b,
    bevelSize: b,
    bevelOffset: -b,
    bevelSegments: b > 0 ? 2 : 1,
  });
  geo.translate(0, 0, -innerDepth * 0.5);
  return geo;
}

function buildCurvedShape(part: Extract<PartShape, { readonly shape: "lathe" | "extrude" | "tube" }>): BufferGeometry {
  if (part.shape === "lathe") {
    if (part.profile.length < 2) throw new RangeError("lathe shape requires at least 2 profile points");
    for (const [r, y] of part.profile) { assertNonNegFinite(r, "lathe.r"); assertFinite(y, "lathe.y"); }
    const geo = new LatheGeometry(part.profile.map(([r, y]) => new Vector2(r, y)), part.segments ?? 16);
    if (latheProfileSignedArea(part.profile) < 0) flipWinding(geo);
    return geo;
  }
  if (part.shape === "extrude") return buildExtrudeShape(part);
  if (part.path.length < 2) throw new RangeError("tube shape requires at least 2 path points");
  assertPosFinite(part.radius, "tube.radius");
  for (const pt of part.path) assertVec3Finite(pt, "tube.path");
  const curve = new CatmullRomCurve3(part.path.map(([x, y, z]) => new Vector3(x, y, z)));
  return new TubeGeometry(curve, part.segments ?? 16, part.radius, part.radialSegments ?? 10, false);
}

function buildShapeGeometry(part: PartShape): BufferGeometry {
  switch (part.shape) {
    case "box": {
      const [w, h, d] = part.size;
      assertPosFinite(w, "box.w"); assertPosFinite(h, "box.h"); assertPosFinite(d, "box.d");
      const bevel = part.bevel ?? 0;
      assertNonNegFinite(bevel, "box.bevel");
      return bevel > 0
        ? new RoundedBoxGeometry(w, h, d, part.segments ?? 2, Math.min(bevel, Math.min(w, h, d) * 0.45))
        : new BoxGeometry(w, h, d);
    }
    case "cylinder":
      assertNonNegFinite(part.rTop, "cylinder.rTop"); assertNonNegFinite(part.rBottom, "cylinder.rBottom"); assertPosFinite(part.height, "cylinder.height");
      return new CylinderGeometry(part.rTop, part.rBottom, part.height, part.segments ?? 16);
    case "cone":
      assertPosFinite(part.radius, "cone.radius"); assertPosFinite(part.height, "cone.height");
      return new ConeGeometry(part.radius, part.height, part.segments ?? 16);
    case "capsule":
      assertPosFinite(part.radius, "capsule.radius"); assertNonNegFinite(part.length, "capsule.length");
      return new CapsuleGeometry(part.radius, part.length, 4, part.segments ?? 12);
    case "lathe":
    case "extrude":
    case "tube":
      return buildCurvedShape(part);
  }
}

function applyBoxProjectedUvs(geo: BufferGeometry): void {
  const pos = geo.getAttribute("position");
  const norm = geo.getAttribute("normal");
  const uvs = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i += 1) {
    const x = pos.getX(i); const y = pos.getY(i); const z = pos.getZ(i);
    const ax = Math.abs(norm.getX(i)); const ay = Math.abs(norm.getY(i)); const az = Math.abs(norm.getZ(i));
    if (ay >= ax && ay >= az) { uvs[i * 2] = x; uvs[i * 2 + 1] = z; }
    else if (ax >= az) { uvs[i * 2] = z; uvs[i * 2 + 1] = y; }
    else { uvs[i * 2] = x; uvs[i * 2 + 1] = y; }
  }
  geo.setAttribute("uv", new BufferAttribute(uvs, 2));
}

function mirrorGeometryX(src: BufferGeometry): BufferGeometry {
  const cloned = src.index !== null ? src.toNonIndexed() : src.clone();
  const pos = cloned.getAttribute("position");
  const norm = cloned.getAttribute("normal");
  for (let i = 0; i < pos.count; i += 1) {
    pos.setX(i, -pos.getX(i));
    norm.setX(i, -norm.getX(i));
  }
  for (let i = 0; i < pos.count; i += 3) {
    const bx = pos.getX(i + 1); const by = pos.getY(i + 1); const bz = pos.getZ(i + 1);
    pos.setXYZ(i + 1, pos.getX(i + 2), pos.getY(i + 2), pos.getZ(i + 2));
    pos.setXYZ(i + 2, bx, by, bz);
    const nx = norm.getX(i + 1); const ny = norm.getY(i + 1); const nz = norm.getZ(i + 1);
    norm.setXYZ(i + 1, norm.getX(i + 2), norm.getY(i + 2), norm.getZ(i + 2));
    norm.setXYZ(i + 2, nx, ny, nz);
  }
  pos.needsUpdate = true;
  norm.needsUpdate = true;
  applyBoxProjectedUvs(cloned);
  return cloned;
}

export function buildPartGeometries(part: ModelPart): ReadonlyArray<BufferGeometry> {
  const at = part.at ?? [0, 0, 0];
  const rot = part.rot ?? [0, 0, 0];
  assertVec3Finite(at, "part.at");
  assertVec3Finite(rot, "part.rot");
  const raw = buildShapeGeometry(part);
  const base = raw.index !== null ? raw.toNonIndexed() : raw;
  if (raw !== base) raw.dispose();
  const m = new Matrix4().compose(
    new Vector3(at[0], at[1], at[2]),
    new Quaternion().setFromEuler(new Euler(rot[0] * DEG_TO_RAD, rot[1] * DEG_TO_RAD, rot[2] * DEG_TO_RAD, "YXZ")),
    new Vector3(1, 1, 1),
  );
  base.applyMatrix4(m);
  if (!base.hasAttribute("normal")) base.computeVertexNormals();
  applyBoxProjectedUvs(base);
  for (const attr of Object.keys(base.attributes)) {
    if (attr !== "position" && attr !== "normal" && attr !== "uv") base.deleteAttribute(attr);
  }
  return part.mirror === "x" ? [base, mirrorGeometryX(base)] : [base];
}

function mergeSurfaceGeos(geos: ReadonlyArray<BufferGeometry>, surfaceName: string): BufferGeometry {
  if (geos.length === 1 && geos[0] !== undefined) return geos[0];
  const merged = mergeGeometries([...geos], false);
  for (const g of geos) g.dispose();
  if (merged.attributes.position === undefined) throw new RangeError(`Failed to merge geometries for surface "${surfaceName}"`);
  return merged;
}

export function buildModel(spec: ModelSpec): Group {
  const bySurface = new Map<string, BufferGeometry[]>();
  for (const part of spec.parts) {
    if (!Object.hasOwn(spec.surfaces, part.surface)) {
      throw new RangeError(`ModelPart references unknown surface "${part.surface}". Available: [${Object.keys(spec.surfaces).join(", ")}]`);
    }
    const bucket = bySurface.get(part.surface) ?? [];
    bySurface.set(part.surface, bucket);
    for (const g of buildPartGeometries(part)) bucket.push(g);
  }

  const root = new Group();
  for (const [surfaceName, geos] of bySurface) {
    const surf = spec.surfaces[surfaceName];
    if (surf === undefined || geos.length === 0) continue;
    const mesh = new Mesh(mergeSurfaceGeos(geos, surfaceName), buildSurfaceMaterial(surf));
    mesh.name = surfaceName;
    root.add(mesh);
  }

  for (const [sockName, pt] of Object.entries(spec.sockets ?? {})) {
    if (Object.hasOwn(spec.surfaces, sockName)) {
      throw new RangeError(`Socket name "${sockName}" collides with surface name`);
    }
    assertVec3Finite(pt, `sockets.${sockName}`);
    const anchor = new Object3D();
    anchor.name = sockName;
    anchor.position.set(pt[0], pt[1], pt[2]);
    root.add(anchor);
  }

  if (spec.ground === true) {
    root.updateMatrixWorld(true);
    const box = new Box3().setFromObject(root);
    if (Number.isFinite(box.min.y)) {
      for (const child of root.children) child.position.y -= box.min.y;
    }
  }
  return root;
}
