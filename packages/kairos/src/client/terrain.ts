// kairos/client/terrain — Seamless chunked WebGPU/TSL terrain renderer for Talus 4.1 heightfields & continuous rivers (0 seams, T480 & ThreeRT-ready!).

import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DataTexture,
  FloatType,
  Group,
  Mesh,
  MeshStandardNodeMaterial,
  NearestFilter,
  RedFormat,
  Uint16BufferAttribute,
  Uint32BufferAttribute,
} from "three/webgpu";
import { attribute, color, mix, normalWorld, positionWorld, smoothstep } from "three/tsl";
import type { Heightfield } from "../sim/terrain.ts";

export interface TerrainPalette {
  readonly grass?: number;
  readonly forest?: number;
  readonly rock?: number;
  readonly sand?: number;
  readonly snow?: number;
  readonly riverbed?: number;
  readonly water?: number;
}

export interface TerrainChunksOptions {
  /** Intervals per chunk side (default `32` -> `33x33` vertices per chunk; adjacent chunks share boundary vertices & full-grid normals = 0 seams!). */
  readonly chunkCells?: number;
  /** Normalized river strength threshold `[0, 1]` above which continuous water surface renders (default `0.45`; weaker channels still tint moist banks). */
  readonly riverFrom?: number;
  /** Water surface elevation above river bed in metres (default `Math.max(0.35, cellSize * 0.04)`). */
  readonly riverDepth?: number;
  readonly palette?: TerrainPalette;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
}

export interface TerrainChunks {
  readonly root: Group;
  readonly chunks: ReadonlyArray<Mesh>;
  readonly water: Mesh | undefined;
  /** Exact 1-texel-per-vertex `RedFormat`/`FloatType`/`NearestFilter` height DataTexture (zero half-float terracing, ready for ThreeRT Adaptive Tessellation!). */
  readonly heightMap: DataTexture;
  dispose(): void;
}

function computeWholeGridNormals(hf: Heightfield): Float32Array {
  const { cols, rows, cellSize, heights } = hf;
  const out = new Float32Array(cols * rows * 3);
  for (let r = 0; r < rows; r += 1) {
    const r0 = Math.max(0, r - 1);
    const r1 = Math.min(rows - 1, r + 1);
    const dzSpan = Math.max(1, r1 - r0) * cellSize;
    for (let c = 0; c < cols; c += 1) {
      const c0 = Math.max(0, c - 1);
      const c1 = Math.min(cols - 1, c + 1);
      const dxSpan = Math.max(1, c1 - c0) * cellSize;
      const dhDx = ((heights[r * cols + c1] ?? 0) - (heights[r * cols + c0] ?? 0)) / dxSpan;
      const dhDz = ((heights[r1 * cols + c] ?? 0) - (heights[r0 * cols + c] ?? 0)) / dzSpan;
      const inv = 1 / Math.sqrt(dhDx * dhDx + 1 + dhDz * dhDz);
      const o = (r * cols + c) * 3;
      out[o] = -dhDx * inv;
      out[o + 1] = inv;
      out[o + 2] = -dhDz * inv;
    }
  }
  return out;
}

function buildChunkGeometry(
  hf: Heightfield,
  normals: Float32Array,
  bounds: { readonly c0: number; readonly r0: number; readonly wCells: number; readonly lCells: number },
): BufferGeometry {
  const vc = bounds.wCells + 1;
  const vr = bounds.lCells + 1;
  const vCount = vc * vr;
  const pos = new Float32Array(vCount * 3);
  const nrm = new Float32Array(vCount * 3);
  const uvs = new Float32Array(vCount * 2);
  const riv = new Float32Array(vCount);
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
      nrm[li * 3] = normals[gi * 3] ?? 0;
      nrm[li * 3 + 1] = normals[gi * 3 + 1] ?? 1;
      nrm[li * 3 + 2] = normals[gi * 3 + 2] ?? 0;
      uvs[li * 2] = gc * invW;
      uvs[li * 2 + 1] = gr * invL;
      riv[li] = hf.rivers[gi] ?? 0;
    }
  }

  const idxCount = bounds.wCells * bounds.lCells * 6;
  const idx = vCount <= 65535 ? new Uint16Array(idxCount) : new Uint32Array(idxCount);
  const qCols = hf.cols - 1;
  const cur = { k: 0 };
  for (let lr = 0; lr < bounds.lCells; lr += 1) {
    const gr = bounds.r0 + lr;
    for (let lc = 0; lc < bounds.wCells; lc += 1) {
      const gc = bounds.c0 + lc;
      const nw = lr * vc + lc;
      const ne = nw + 1;
      const sw = nw + vc;
      const se = sw + 1;
      // Match sim/terrain.ts per-quad `nwSe` diagonal 1:1 (CCW up-facing winding: X east, Z south)!
      if (hf.nwSe[gr * qCols + gc] === 1) {
        idx[cur.k] = nw; idx[cur.k + 1] = sw; idx[cur.k + 2] = se;
        idx[cur.k + 3] = nw; idx[cur.k + 4] = se; idx[cur.k + 5] = ne;
      } else {
        idx[cur.k] = nw; idx[cur.k + 1] = sw; idx[cur.k + 2] = ne;
        idx[cur.k + 3] = ne; idx[cur.k + 4] = sw; idx[cur.k + 5] = se;
      }
      cur.k += 6;
    }
  }

  const geo = new BufferGeometry();
  geo.setAttribute("position", new BufferAttribute(pos, 3));
  geo.setAttribute("normal", new BufferAttribute(nrm, 3));
  geo.setAttribute("uv", new BufferAttribute(uvs, 2));
  geo.setAttribute("river", new BufferAttribute(riv, 1));
  geo.setIndex(idx instanceof Uint16Array ? new Uint16BufferAttribute(idx, 1) : new Uint32BufferAttribute(idx, 1));
  geo.computeBoundingSphere();
  return geo;
}

function makeTerrainMaterial(hf: Heightfield, palette: TerrainPalette | undefined): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0.02 });
  const span = Math.max(1, hf.maxHeight - hf.seaLevel);
  const sandTop = hf.seaLevel + Math.min(4, span * 0.08);
  const forestLow = hf.seaLevel + span * 0.22;
  const forestHigh = hf.seaLevel + span * 0.58;
  const snowLow = hf.seaLevel + span * 0.72;
  const snowHigh = hf.seaLevel + span * 0.92;

  const grassCol = color(new Color(palette?.grass ?? 0x567a42));
  const forestCol = color(new Color(palette?.forest ?? 0x355331));
  const rockCol = color(new Color(palette?.rock ?? 0x6b6761));
  const sandCol = color(new Color(palette?.sand ?? 0xc2b28b));
  const snowCol = color(new Color(palette?.snow ?? 0xdde4ec));
  const bedCol = color(new Color(palette?.riverbed ?? 0x3e4844));

  const h = positionWorld.y;
  const flat = normalWorld.y;
  const riverAttr = attribute<"float">("river", "float");

  // Always use ascending edges + `.oneMinus()` so WGSL smoothstep stays well-defined across all GPUs!
  const beachMask = smoothstep(hf.seaLevel - 0.5, sandTop, h).oneMinus();
  const forestMask = smoothstep(forestLow, forestHigh, h);
  const snowMask = smoothstep(snowLow, snowHigh, h).mul(smoothstep(0.62, 0.85, flat));
  const cliffMask = smoothstep(0.58, 0.82, flat).oneMinus();
  const bankMask = smoothstep(0.18, 0.65, riverAttr);

  const baseFlora = mix(grassCol, forestCol, forestMask);
  const withBeach = mix(baseFlora, sandCol, beachMask);
  const withSnow = mix(withBeach, snowCol, snowMask);
  const withCliff = mix(withSnow, rockCol, cliffMask);
  mat.colorNode = mix(withCliff, bedCol, bankMask);
  mat.roughnessNode = mix(0.92, 0.32, smoothstep(0.25, 0.75, riverAttr));
  return mat;
}

function minActiveNeighborWater(ys: Float32Array, active: Uint8Array, cols: number, rows: number, rc: { readonly r: number; readonly c: number }): number | undefined {
  const best: { v: number | undefined } = { v: undefined };
  const r0 = Math.max(0, rc.r - 1);
  const r1 = Math.min(rows - 1, rc.r + 1);
  const c0 = Math.max(0, rc.c - 1);
  const c1 = Math.min(cols - 1, rc.c + 1);
  for (let nr = r0; nr <= r1; nr += 1) {
    for (let nc = c0; nc <= c1; nc += 1) {
      const nIdx = nr * cols + nc;
      if (active[nIdx] !== 1) continue;
      const ny = ys[nIdx] ?? 0;
      if (best.v === undefined || ny < best.v) best.v = ny;
    }
  }
  return best.v;
}

function visitFloodNeighbors(
  hf: Heightfield,
  wl: Float32Array,
  st: { readonly ys: Float32Array; readonly active: Uint8Array; readonly queue: number[]; readonly riverDepth: number },
  cur: number,
): void {
  const { cols, rows, heights, seaLevel } = hf;
  const lvl = wl[cur] ?? 0;
  const r = Math.floor(cur / cols);
  const c = cur - r * cols;
  for (let nr = Math.max(0, r - 1); nr <= Math.min(rows - 1, r + 1); nr += 1) {
    for (let nc = Math.max(0, c - 1); nc <= Math.min(cols - 1, c + 1); nc += 1) {
      const j = nr * cols + nc;
      const jLvl = wl[j] ?? 0;
      if (st.active[j] === 1 || jLvl <= (heights[j] ?? 0) + 1e-4 || Math.abs(jLvl - lvl) > 1e-3) continue;
      st.active[j] = 1;
      st.ys[j] = Math.max(seaLevel, jLvl + st.riverDepth);
      st.queue.push(j);
    }
  }
}

function floodRiverDepressions(hf: Heightfield, ys: Float32Array, active: Uint8Array, riverDepth: number): void {
  const wl = hf.waterLevels;
  if (wl === undefined) return;
  const queue: number[] = [];
  for (let i = 0; i < hf.heights.length; i += 1) {
    if (active[i] === 1 && (wl[i] ?? 0) > (hf.heights[i] ?? 0) + 1e-4) queue.push(i);
  }
  const st = { ys, active, queue, riverDepth };
  const head = { idx: 0 };
  while (head.idx < queue.length) {
    visitFloodNeighbors(hf, wl, st, queue[head.idx] ?? 0);
    head.idx += 1;
  }
}

function computeWaterElevations(hf: Heightfield, riverFrom: number, riverDepth: number): { readonly ys: Float32Array; readonly active: Uint8Array } {
  const { cols, rows, seaLevel, heights, rivers, waterLevels } = hf;
  const n = cols * rows;
  const ys = new Float32Array(n);
  const active = new Uint8Array(n);
  // Pass 1: active sea & river vertices (using depression-filled waterLevels when present so rivers stay downhill).
  for (let i = 0; i < n; i += 1) {
    const h = heights[i] ?? 0;
    const isSea = h <= seaLevel;
    const isRiver = (rivers[i] ?? 0) >= riverFrom;
    if (isSea || isRiver) {
      active[i] = 1;
      const bed = waterLevels !== undefined ? (waterLevels[i] ?? h) : h;
      ys[i] = isSea ? seaLevel : Math.max(seaLevel, bed + riverDepth);
    }
  }
  // Flood-fill connected depression basins touched by an active river so pools form flat lakes instead of raised ribbons!
  floodRiverDepressions(hf, ys, active, riverDepth);
  // Pass 2: dry bank/cliff vertices clamp to <= min adjacent active water level so sea/river edges stay flat into steep banks.
  const eps = Math.max(0.05, riverDepth * 0.25);
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const i = r * cols + c;
      if (active[i] === 1) continue;
      const h = heights[i] ?? 0;
      const adj = minActiveNeighborWater(ys, active, cols, rows, { r, c });
      ys[i] = adj === undefined ? h - eps : Math.min(h - eps, adj);
    }
  }
  return { ys, active };
}

function collectWaterQuads(hf: Heightfield, active: Uint8Array): { readonly indices: number[]; readonly used: Uint8Array } {
  const { cols, rows } = hf;
  const qCols = cols - 1;
  const indices: number[] = [];
  const used = new Uint8Array(cols * rows);
  for (let r = 0; r < rows - 1; r += 1) {
    for (let c = 0; c < cols - 1; c += 1) {
      const nw = r * cols + c;
      const ne = nw + 1;
      const sw = nw + cols;
      const se = sw + 1;
      if ((active[nw] ?? 0) + (active[ne] ?? 0) + (active[sw] ?? 0) + (active[se] ?? 0) === 0) continue;
      used[nw] = 1; used[ne] = 1; used[sw] = 1; used[se] = 1;
      if (hf.nwSe[r * qCols + c] === 1) indices.push(nw, sw, se, nw, se, ne);
      else indices.push(nw, sw, ne, ne, sw, se);
    }
  }
  return { indices, used };
}

function compactWaterGeometry(hf: Heightfield, ys: Float32Array, used: Uint8Array, indices: ReadonlyArray<number>): BufferGeometry {
  const { cols, rows, cellSize } = hf;
  const remap = new Int32Array(cols * rows).fill(-1);
  const vCount = { n: 0 };
  for (let i = 0; i < used.length; i += 1) {
    if (used[i] === 1) { remap[i] = vCount.n; vCount.n += 1; }
  }
  const pos = new Float32Array(vCount.n * 3);
  const nrm = new Float32Array(vCount.n * 3);
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const gi = r * cols + c;
      const li = remap[gi] ?? -1;
      if (li < 0) continue;
      pos[li * 3] = hf.originX + c * cellSize;
      pos[li * 3 + 1] = ys[gi] ?? hf.seaLevel;
      pos[li * 3 + 2] = hf.originZ + r * cellSize;
      nrm[li * 3 + 1] = 1;
    }
  }
  const compactIdx = vCount.n <= 65535 ? new Uint16Array(indices.length) : new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i += 1) compactIdx[i] = remap[indices[i] ?? 0] ?? 0;

  const geo = new BufferGeometry();
  geo.setAttribute("position", new BufferAttribute(pos, 3));
  geo.setAttribute("normal", new BufferAttribute(nrm, 3));
  geo.setIndex(compactIdx instanceof Uint16Array ? new Uint16BufferAttribute(compactIdx, 1) : new Uint32BufferAttribute(compactIdx, 1));
  geo.computeBoundingSphere();
  return geo;
}

function buildWaterMesh(hf: Heightfield, riverFrom: number, riverDepth: number, waterHex: number): Mesh | undefined {
  const { ys, active } = computeWaterElevations(hf, riverFrom, riverDepth);
  const { indices, used } = collectWaterQuads(hf, active);
  if (indices.length === 0) return undefined;
  const geo = compactWaterGeometry(hf, ys, used, indices);
  const mat = new MeshStandardNodeMaterial({
    color: waterHex,
    roughness: 0.14,
    metalness: 0.08,
    transparent: true,
    opacity: 0.84,
    depthWrite: false,
  });
  const mesh = new Mesh(geo, mat);
  mesh.name = "terrain_water";
  mesh.receiveShadow = true;
  return mesh;
}

/** Builds seamless stitched terrain chunks + continuous river/coast water mesh + exact Float32 heightMap DataTexture from a deterministic `Heightfield`. */
export function makeTerrainChunks(hf: Heightfield, options: TerrainChunksOptions = {}): TerrainChunks {
  const chunkCells = Math.max(4, Math.min(256, Math.floor(options.chunkCells ?? 32)));
  const riverFrom = Math.max(0.05, Math.min(0.99, options.riverFrom ?? 0.45));
  const riverDepth = Math.max(0.05, options.riverDepth ?? Math.max(0.35, hf.cellSize * 0.04));

  const root = new Group();
  root.name = "kairos_terrain";
  const normals = computeWholeGridNormals(hf);
  const terrainMat = makeTerrainMaterial(hf, options.palette);
  const chunks: Mesh[] = [];

  for (let r0 = 0; r0 < hf.rows - 1; r0 += chunkCells) {
    const lCells = Math.min(chunkCells, hf.rows - 1 - r0);
    for (let c0 = 0; c0 < hf.cols - 1; c0 += chunkCells) {
      const wCells = Math.min(chunkCells, hf.cols - 1 - c0);
      const geo = buildChunkGeometry(hf, normals, { c0, r0, wCells, lCells });
      const mesh = new Mesh(geo, terrainMat);
      mesh.name = `terrain_chunk_${String(r0)}_${String(c0)}`;
      mesh.castShadow = options.castShadow ?? false;
      mesh.receiveShadow = options.receiveShadow ?? true;
      root.add(mesh);
      chunks.push(mesh);
    }
  }

  const water = buildWaterMesh(hf, riverFrom, riverDepth, options.palette?.water ?? 0x2b6e8f);
  if (water !== undefined) root.add(water);

  // Exact 1-texel-per-vertex Float32 DataTexture with NearestFilter (universally valid on WebGPU without float32-filterable & zero half-float terracing!).
  const heightMap = new DataTexture(new Float32Array(hf.heights), hf.cols, hf.rows, RedFormat, FloatType);
  heightMap.magFilter = NearestFilter;
  heightMap.minFilter = NearestFilter;
  heightMap.generateMipmaps = false;
  heightMap.needsUpdate = true;

  return {
    root,
    chunks,
    water,
    heightMap,
    dispose(): void {
      for (const m of chunks) m.geometry.dispose();
      terrainMat.dispose();
      if (water !== undefined) {
        water.geometry.dispose();
        if (water.material instanceof MeshStandardNodeMaterial) water.material.dispose();
      }
      heightMap.dispose();
      root.clear();
    },
  };
}
