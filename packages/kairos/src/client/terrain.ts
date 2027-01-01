// kairos/client/terrain — Pure, vendor-free chunked WebGPU heightfield mesh (`makeHeightfieldMesh`):
// caller-supplied Material (zero hardcoded biome/water), exact 1-texel Float32 heightMap DataTexture, and incremental `updateRegion(x0, z0, x1, z1)`.

import {
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  FloatType,
  Group,
  Mesh,
  MeshStandardMaterial,
  NearestFilter,
  RedFormat,
  Uint16BufferAttribute,
  Uint32BufferAttribute,
  type Material,
} from "three/webgpu";
import type { Heightfield } from "../sim/terrain.ts";

export interface HeightfieldMeshOptions {
  /** Caller-owned Material applied to every chunk (defaults to a neutral matte MeshStandardMaterial disposed with the mesh). */
  readonly material?: Material;
  /** Intervals per chunk side (default `32` -> `33x33` vertices per chunk; adjacent chunks share boundary vertices & full-grid normals = 0 seams). */
  readonly chunkCells?: number;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
}

export interface HeightfieldMesh {
  readonly root: Group;
  readonly chunks: ReadonlyArray<Mesh>;
  /** Exact 1-texel-per-vertex `RedFormat`/`FloatType`/`NearestFilter` height DataTexture. */
  readonly heightMap: DataTexture;
  /** Recomputes heights & normals ONLY for chunks intersecting world `[x0..x1] x [z0..z1]` and refreshes `heightMap` in place (zero full rebuild!). */
  updateRegion(x0: number, z0: number, x1: number, z1: number): number;
  dispose(): void;
}

interface ChunkRecord {
  readonly mesh: Mesh;
  readonly c0: number;
  readonly r0: number;
  readonly wCells: number;
  readonly lCells: number;
  readonly pos: Float32Array;
  readonly nrm: Float32Array;
  readonly posAttr: BufferAttribute;
  readonly nrmAttr: BufferAttribute;
}

function computeCellNormal(hf: Heightfield, r: number, c: number, out: Float32Array, outOffset: number): void {
  const { cols, rows, cellSize, heights } = hf;
  const r0 = Math.max(0, r - 1);
  const r1 = Math.min(rows - 1, r + 1);
  const c0 = Math.max(0, c - 1);
  const c1 = Math.min(cols - 1, c + 1);
  const dhDx = ((heights[r * cols + c1] ?? 0) - (heights[r * cols + c0] ?? 0)) / (Math.max(1, c1 - c0) * cellSize);
  const dhDz = ((heights[r1 * cols + c] ?? 0) - (heights[r0 * cols + c] ?? 0)) / (Math.max(1, r1 - r0) * cellSize);
  const inv = 1 / Math.sqrt(dhDx * dhDx + 1 + dhDz * dhDz);
  out[outOffset] = -dhDx * inv;
  out[outOffset + 1] = inv;
  out[outOffset + 2] = -dhDz * inv;
}

function buildChunk(
  hf: Heightfield,
  mat: Material,
  bounds: { readonly c0: number; readonly r0: number; readonly wCells: number; readonly lCells: number },
  shadow: { readonly cast: boolean; readonly receive: boolean },
): ChunkRecord {
  const vc = bounds.wCells + 1;
  const vr = bounds.lCells + 1;
  const vCount = vc * vr;
  const pos = new Float32Array(vCount * 3);
  const nrm = new Float32Array(vCount * 3);
  const uvs = new Float32Array(vCount * 2);
  const invW = 1 / Math.max(1, hf.cols - 1);
  const invL = 1 / Math.max(1, hf.rows - 1);

  for (let lr = 0; lr < vr; lr += 1) {
    const gr = bounds.r0 + lr;
    for (let lc = 0; lc < vc; lc += 1) {
      const gc = bounds.c0 + lc;
      const gi = gr * hf.cols + gc;
      const li = lr * vc + lc;
      pos[li * 3] = hf.originX + gc * hf.cellSize;
      pos[li * 3 + 1] = hf.heights[gi] ?? 0;
      pos[li * 3 + 2] = hf.originZ + gr * hf.cellSize;
      computeCellNormal(hf, gr, gc, nrm, li * 3);
      uvs[li * 2] = gc * invW;
      uvs[li * 2 + 1] = gr * invL;
    }
  }

  const idxCount = bounds.wCells * bounds.lCells * 6;
  const idx = vCount <= 65535 ? new Uint16Array(idxCount) : new Uint32Array(idxCount);
  const qCols = hf.cols - 1;
  let k = 0;
  for (let lr = 0; lr < bounds.lCells; lr += 1) {
    const gr = bounds.r0 + lr;
    for (let lc = 0; lc < bounds.wCells; lc += 1) {
      const gc = bounds.c0 + lc;
      const nw = lr * vc + lc;
      const ne = nw + 1;
      const sw = nw + vc;
      const se = sw + 1;
      if (hf.nwSe[gr * qCols + gc] === 1) {
        idx[k] = nw; idx[k + 1] = sw; idx[k + 2] = se;
        idx[k + 3] = nw; idx[k + 4] = se; idx[k + 5] = ne;
      } else {
        idx[k] = nw; idx[k + 1] = sw; idx[k + 2] = ne;
        idx[k + 3] = ne; idx[k + 4] = sw; idx[k + 5] = se;
      }
      k += 6;
    }
  }

  const geo = new BufferGeometry();
  const posAttr = new BufferAttribute(pos, 3);
  const nrmAttr = new BufferAttribute(nrm, 3);
  geo.setAttribute("position", posAttr);
  geo.setAttribute("normal", nrmAttr);
  geo.setAttribute("uv", new BufferAttribute(uvs, 2));
  geo.setIndex(idx instanceof Uint16Array ? new Uint16BufferAttribute(idx, 1) : new Uint32BufferAttribute(idx, 1));
  geo.computeBoundingSphere();

  const mesh = new Mesh(geo, mat);
  mesh.name = `heightfield_chunk_${String(bounds.r0)}_${String(bounds.c0)}`;
  mesh.castShadow = shadow.cast;
  mesh.receiveShadow = shadow.receive;
  return { mesh, c0: bounds.c0, r0: bounds.r0, wCells: bounds.wCells, lCells: bounds.lCells, pos, nrm, posAttr, nrmAttr };
}

interface CellRegion {
  readonly minC: number;
  readonly maxC: number;
  readonly minR: number;
  readonly maxR: number;
}

function refreshChunkRegion(hf: Heightfield, rec: ChunkRecord, reg: CellRegion): boolean {
  const cEnd = rec.c0 + rec.wCells;
  const rEnd = rec.r0 + rec.lCells;
  if (reg.maxC < rec.c0 || reg.minC > cEnd || reg.maxR < rec.r0 || reg.minR > rEnd) return false;
  const vc = rec.wCells + 1;
  const lc0 = Math.max(0, reg.minC - rec.c0);
  const lc1 = Math.min(rec.wCells, reg.maxC - rec.c0);
  const lr0 = Math.max(0, reg.minR - rec.r0);
  const lr1 = Math.min(rec.lCells, reg.maxR - rec.r0);
  for (let lr = lr0; lr <= lr1; lr += 1) {
    const gr = rec.r0 + lr;
    for (let lc = lc0; lc <= lc1; lc += 1) {
      const gc = rec.c0 + lc;
      const li = lr * vc + lc;
      rec.pos[li * 3 + 1] = hf.heights[gr * hf.cols + gc] ?? 0;
      computeCellNormal(hf, gr, gc, rec.nrm, li * 3);
    }
  }
  rec.posAttr.needsUpdate = true;
  rec.nrmAttr.needsUpdate = true;
  rec.mesh.geometry.computeBoundingSphere();
  if (rec.mesh.geometry.boundingBox !== null) rec.mesh.geometry.computeBoundingBox();
  return true;
}

export function makeHeightfieldMesh(hf: Heightfield, options: HeightfieldMeshOptions = {}): HeightfieldMesh {
  const chunkCells = Math.max(4, Math.min(256, Math.floor(options.chunkCells ?? 32)));
  const ownedMaterial = options.material === undefined;
  const mat: Material = options.material ?? new MeshStandardMaterial({ color: 0x808882, roughness: 0.9, metalness: 0.02 });
  const shadow = { cast: options.castShadow === true, receive: options.receiveShadow !== false };

  const root = new Group();
  root.name = "heightfield";
  const records: ChunkRecord[] = [];
  for (let r0 = 0; r0 < hf.rows - 1; r0 += chunkCells) {
    const lCells = Math.min(chunkCells, hf.rows - 1 - r0);
    for (let c0 = 0; c0 < hf.cols - 1; c0 += chunkCells) {
      const wCells = Math.min(chunkCells, hf.cols - 1 - c0);
      const rec = buildChunk(hf, mat, { c0, r0, wCells, lCells }, shadow);
      root.add(rec.mesh);
      records.push(rec);
    }
  }

  const heightTexData = new Float32Array(hf.heights);
  const heightMap = new DataTexture(heightTexData, hf.cols, hf.rows, RedFormat, FloatType);
  heightMap.magFilter = NearestFilter;
  heightMap.minFilter = NearestFilter;
  heightMap.generateMipmaps = false;
  heightMap.needsUpdate = true;

  return {
    root,
    chunks: records.map((r) => r.mesh),
    heightMap,
    updateRegion(x0: number, z0: number, x1: number, z1: number): number {
      if (!Number.isFinite(x0) || !Number.isFinite(z0) || !Number.isFinite(x1) || !Number.isFinite(z1)) {
        throw new RangeError("updateRegion coordinates must be finite");
      }
      const loX = Math.min(x0, x1);
      const hiX = Math.max(x0, x1);
      const loZ = Math.min(z0, z1);
      const hiZ = Math.max(z0, z1);
      // Expand by 1 cell on each side so boundary vertex normals stay seamless across chunk borders!
      const minC = Math.max(0, Math.floor((loX - hf.originX) / hf.cellSize) - 1);
      const maxC = Math.min(hf.cols - 1, Math.ceil((hiX - hf.originX) / hf.cellSize) + 1);
      const minR = Math.max(0, Math.floor((loZ - hf.originZ) / hf.cellSize) - 1);
      const maxR = Math.min(hf.rows - 1, Math.ceil((hiZ - hf.originZ) / hf.cellSize) + 1);
      for (let r = minR; r <= maxR; r += 1) {
        const rowOff = r * hf.cols;
        for (let c = minC; c <= maxC; c += 1) heightTexData[rowOff + c] = hf.heights[rowOff + c] ?? 0;
      }
      heightMap.needsUpdate = true;
      const region: CellRegion = { minC, maxC, minR, maxR };
      let touched = 0;
      for (const rec of records) {
        if (refreshChunkRegion(hf, rec, region)) touched += 1;
      }
      return touched;
    },
    dispose(): void {
      for (const rec of records) rec.mesh.geometry.dispose();
      if (ownedMaterial) mat.dispose();
      heightMap.dispose();
      root.clear();
    },
  };
}
