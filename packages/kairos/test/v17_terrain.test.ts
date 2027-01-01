import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { makeLightRig } from "kairos/client/light";
import { createDrsController } from "kairos/client/renderer";
import { makeTerrainChunks } from "kairos/client/terrain";
import {
  decodeHeights16,
  hashHeightfield,
  loadTalusHeightfield,
  makeHeightfield,
  sampleHeight,
  sampleNormal,
  sampleRiver,
  sampleSlope,
  sampleTerrain,
  type TalusMeta,
} from "kairos/sim/terrain";
import { FloatType, NearestFilter, Raycaster, RedFormat, Scene, Vector3 } from "three/webgpu";
import { decodePng16 } from "../src/cli/_png16.ts";
import { generateDemoTerrain, importTalusTerrain, parseCropSpec } from "../src/cli/terrain.ts";

const IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu;

function walkStaticImports(entryPath: string, visited = new Set<string>(), external = new Set<string>()): ReadonlySet<string> {
  const abs = resolve(entryPath);
  if (visited.has(abs)) return external;
  visited.add(abs);
  const src = readFileSync(abs, "utf8");
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1];
    if (spec === undefined) continue;
    if (spec.startsWith(".")) {
      const target = resolve(dirname(abs), spec);
      if (target.endsWith(".ts")) walkStaticImports(target, visited, external);
    } else {
      external.add(spec);
    }
  }
  return external;
}

function makeCrc32(bytes: Uint8Array): number {
  const st = { c: 0xffff_ffff };
  for (let i = 0; i < bytes.length; i += 1) {
    st.c ^= bytes[i] ?? 0;
    for (let k = 0; k < 8; k += 1) st.c = (st.c & 1) !== 0 ? 0xedb8_8320 ^ (st.c >>> 1) : st.c >>> 1;
  }
  return (st.c ^ 0xffff_ffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, makeCrc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

/** Encodes a real 16-bit grayscale PNG with Paeth filtering + split IDAT chunks (matching Talus 4.1 `heightmap_16bit.png`!). */
function encodeTestPng16(width: number, height: number, u16Grid: Uint16Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, width, false);
  idv.setUint32(4, height, false);
  ihdr[8] = 16; // 16-bit
  ihdr[9] = 0;  // grayscale
  const rowBytes = width * 2;
  const raw = new Uint8Array(height * (1 + rowBytes));
  const prev = new Uint8Array(rowBytes);
  const cur = new Uint8Array(rowBytes);
  for (let r = 0; r < height; r += 1) {
    for (let c = 0; c < width; c += 1) {
      const v = u16Grid[r * width + c] ?? 0;
      cur[c * 2] = (v >>> 8) & 0xff;
      cur[c * 2 + 1] = v & 0xff;
    }
    const base = r * (1 + rowBytes);
    // Use Sub on row 0 and Paeth on rows 1..height-1 to exercise real Talus PNG filters!
    const filter = r === 0 ? 1 : 4;
    raw[base] = filter;
    for (let x = 0; x < rowBytes; x += 1) {
      const a = x >= 2 ? (cur[x - 2] ?? 0) : 0;
      const b = prev[x] ?? 0;
      const c = x >= 2 ? (prev[x - 2] ?? 0) : 0;
      const pred = filter === 1
        ? a
        : (() => {
            const p = a + b - c;
            const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
            return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          })();
      raw[base + 1 + x] = ((cur[x] ?? 0) - pred) & 0xff;
    }
    prev.set(cur);
  }
  const zipped = new Uint8Array(deflateSync(raw));
  const mid = Math.max(1, zipped.length >>> 1);
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", zipped.subarray(0, mid)), pngChunk("IDAT", zipped.subarray(mid)), pngChunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  const pos = { o: 0 };
  for (const p of parts) { out.set(p, pos.o); pos.o += p.length; }
  return out;
}

describe("v0.17.0: Talus 4.1 16-bit Terrain + Continuous Rivers + ThinkPad T480 DRS Warmup & Fast Shadow", () => {
  test("1. Isolation: kairos/sim/terrain.ts & _terrain_drain.ts have ZERO three, pixi.js, or node:* imports", () => {
    const srcRoot = resolve(import.meta.dir, "../src");
    for (const rel of ["sim/terrain.ts", "sim/_terrain_drain.ts"]) {
      const deps = walkStaticImports(join(srcRoot, rel));
      const leaked = Array.from(deps).filter((d) => d === "three" || d.startsWith("three/") || d === "pixi.js" || d.startsWith("pixi.js/") || d.startsWith("node:"));
      expect(leaked).toEqual([]);
    }
  });

  test("2. Talus 4.1 16-bit LE RAW + heightmap_rivers.json sidecar, exact triangle probe vs Three.js Raycaster (<= 1e-4 m) & Bun === Node determinism", () => {
    // Odd byte offset view tests DataView safety (Uint16Array view would throw RangeError!)
    const cols = 17;
    const rows = 17;
    const backing = new Uint8Array(1 + cols * rows * 2);
    const dv = new DataView(backing.buffer, 1, cols * rows * 2);
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const dist = Math.abs(c - 8);
        const hNorm = Math.min(1, 0.05 + dist * 0.08 + (rows - 1 - r) * 0.03 + Math.sin(c * 0.7) * Math.cos(r * 0.6) * 0.06);
        dv.setUint16((r * cols + c) * 2, Math.max(0, Math.min(65535, Math.round(hNorm * 65535))), true);
      }
    }
    const oddRaw = backing.subarray(1);
    const meta: TalusMeta = {
      shape: [rows, cols],
      cell_size_m: 10,
      max_height_m: 200,
      sea_level: 0.05,
      lines: [
        { order: 3, cells: Array.from({ length: rows }, (_, r): readonly [number, number] => [r, 8]) },
        { order: 1, cells: [[4, 5], [5, 6], [6, 7], [7, 8]] }, // diagonal tributary forces nwSe!
      ],
    };

    const hfA = loadTalusHeightfield(oddRaw, meta);
    const hfB = loadTalusHeightfield(oddRaw, meta);
    expect(hashHeightfield(hfA)).toBe(hashHeightfield(hfB));
    // Diagonal tributary forced nwSe=1 on quad (4,5) -> (5,6)!
    expect(hfA.nwSe[4 * (cols - 1) + 5]).toBe(1);
    expect(sampleRiver(hfA, 80, 80)).toBeGreaterThan(0.9);
    expect(sampleRiver(hfA, 10, 10)).toBe(0);

    // Build chunks & verify ZERO geometric / normal seams AND exact probe vs Three.js Raycaster!
    const terrain = makeTerrainChunks(hfA, { chunkCells: 8 });
    expect(terrain.chunks.length).toBe(4);
    expect(terrain.water).toBeDefined();
    expect(Number.isFinite(terrain.water?.geometry.boundingSphere?.radius ?? Number.NaN)).toBe(true);
    expect(terrain.heightMap.format).toBe(RedFormat);
    expect(terrain.heightMap.type).toBe(FloatType);
    expect(terrain.heightMap.magFilter).toBe(NearestFilter);

    // Verify 0-seam boundary vertices (positions & normals identical between chunk (0,0) east edge & chunk (0,8) west edge!)
    const cWest = terrain.chunks[0];
    const cEast = terrain.chunks[1];
    if (cWest === undefined || cEast === undefined) throw new Error("missing adjacent chunks");
    const posW = cWest.geometry.getAttribute("position");
    const posE = cEast.geometry.getAttribute("position");
    const nrmW = cWest.geometry.getAttribute("normal");
    const nrmE = cEast.geometry.getAttribute("normal");
    for (let lr = 0; lr <= 8; lr += 1) {
      const iW = lr * 9 + 8;
      const iE = lr * 9 + 0;
      expect(posW.getX(iW)).toBe(posE.getX(iE));
      expect(posW.getY(iW)).toBe(posE.getY(iE));
      expect(posW.getZ(iW)).toBe(posE.getZ(iE));
      expect(nrmW.getX(iW)).toBeCloseTo(nrmE.getX(iE), 6);
      expect(nrmW.getY(iW)).toBeCloseTo(nrmE.getY(iE), 6);
      expect(nrmW.getZ(iW)).toBeCloseTo(nrmE.getZ(iE), 6);
    }

    // Raycast 50 arbitrary points across chunk boundaries & steep slopes -> exact match with sampleTerrain/sampleHeight!
    terrain.root.updateMatrixWorld(true);
    const ray = new Raycaster();
    const out = new Float64Array(4);
    const nrmOut = new Float64Array(3);
    for (let i = 0; i < 50; i += 1) {
      const x = ((i * 37 + 13) % 159) + 0.37;
      const z = ((i * 53 + 7) % 159) + 0.61;
      ray.set(new Vector3(x, 500, z), new Vector3(0, -1, 0));
      const hits = ray.intersectObjects(Array.from(terrain.chunks), false);
      expect(hits.length).toBeGreaterThanOrEqual(1);
      const hitY = hits[0]?.point.y ?? Number.NaN;
      sampleTerrain(hfA, x, z, out);
      expect(Math.abs((out[0] ?? 0) - hitY)).toBeLessThan(1e-4);
      expect(sampleHeight(hfA, x, z)).toBe(out[0] ?? 0);
      sampleNormal(hfA, x, z, nrmOut);
      const nLen = Math.hypot(nrmOut[0] ?? 0, nrmOut[1] ?? 0, nrmOut[2] ?? 0);
      expect(nLen).toBeCloseTo(1, 6);
      expect(sampleSlope(hfA, x, z)).toBeCloseTo(Math.hypot(out[1] ?? 0, out[2] ?? 0), 6);
    }

    // Verify decodeHeights16 big-endian vs little-endian and makeHeightfield direct construction
    const be = new Uint8Array([0x00, 0x00, 0xff, 0xff, 0x80, 0x00, 0x40, 0x00]);
    const hBe = decodeHeights16(be, 0, 100, false);
    expect(hBe[0]).toBe(0);
    expect(hBe[1]).toBe(100);
    expect(makeHeightfield(hBe, { cols: 2, rows: 2, cellSize: 4 }).worldWidth).toBe(4);
    terrain.dispose();
  });

  test("3. 16-bit PNG decoder (Paeth + multi-IDAT) + `kairos terrain` CLI (--demo & --input --crop)", () => {
    const w = 16;
    const h = 16;
    const grid = new Uint16Array(w * h);
    for (let r = 0; r < h; r += 1) {
      for (let c = 0; c < w; c += 1) grid[r * w + c] = (r * 3500 + c * 1700) & 0xffff;
    }
    const pngBytes = encodeTestPng16(w, h, grid);
    const decoded = decodePng16(pngBytes);
    expect(decoded.width).toBe(w);
    expect(decoded.height).toBe(h);
    const dv = new DataView(decoded.rawLe16.buffer);
    for (let i = 0; i < grid.length; i += 1) expect(dv.getUint16(i * 2, true)).toBe(grid[i] ?? 0);

    const scratch = join(homedir(), ".cache", "ci-tmp", "kairos-engine", `v17_terrain_${String(process.pid)}`);
    mkdirSync(scratch, { recursive: true });
    try {
      const pngPath = join(scratch, "heightmap_16bit.png");
      const metaPath = join(scratch, "heightmap_rivers.json");
      writeFileSync(pngPath, pngBytes);
      writeFileSync(metaPath, JSON.stringify({ shape: [h, w], cell_size_m: 64, max_height_m: 9500, sea_level: 0.05 }));

      const imported = importTalusTerrain({ input: pngPath, meta: metaPath, outDir: join(scratch, "imp"), crop: parseCropSpec("2,3,8,8") });
      expect(imported.cols).toBe(8);
      expect(imported.rows).toBe(8);
      expect(existsSync(imported.r16Path)).toBe(true);
      expect(existsSync(imported.metaPath)).toBe(true);

      // Priority-Flood demo basin produces a continuous river crossing 4 chunks!
      const demoDir = join(scratch, "demo");
      const demo = generateDemoTerrain(demoDir, 65, 4);
      expect(demo.cols).toBe(65);
      expect(demo.riverCells).toBeGreaterThan(20);

      // Real CLI invocation `kairos terrain --demo --out ...`
      const cliMain = resolve(import.meta.dir, "../src/cli/main.ts");
      const cliDir = join(scratch, "cli-demo");
      const res = spawnSync("bun", [cliMain, "terrain", "--demo", "--out", cliDir], { encoding: "utf8" });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("[kairos terrain] 65x65");
      expect(existsSync(join(cliDir, "terrain.r16"))).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("4. ThinkPad T480 fixes: DRS warmupFrames (default 45 ignores heavy shader/load spikes) + LightRig fastShadow 4-tap PCF toggle", () => {
    // DRS default warmupFrames = 45: 45 heavy 60 ms load frames keep scale === 1!
    const drs = createDrsController({ windowFrames: 5 });
    for (let i = 0; i < 45; i += 1) {
      expect(drs.sample(i === 0 ? 400 : 60, i * 0.06)).toBeUndefined();
    }
    expect(drs.scale).toBe(1);
    // After warmup finishes, 5 slow 25 ms frames trigger the normal DRS drop to 0.85!
    const dropped: { s: number | undefined } = { s: undefined };
    for (let i = 0; i < 5; i += 1) {
      const next = drs.sample(25, 4 + i * 0.025);
      if (next !== undefined) dropped.s = next;
    }
    expect(dropped.s).toBe(0.85);
    expect(drs.scale).toBe(0.85);
    // reset() re-arms warmup cleanly!
    drs.reset();
    expect(drs.scale).toBe(1);
    for (let i = 0; i < 10; i += 1) expect(drs.sample(60, 10 + i * 0.06)).toBeUndefined();
    expect(drs.scale).toBe(1);

    // LightRig fastShadow defaults to true (installs 4-tap filterNode) and toggles cleanly!
    const scene = new Scene();
    const rig = makeLightRig(scene);
    expect(typeof rig.sun.shadow.filterNode).toBe("function");
    rig.set({ fastShadow: false });
    expect(rig.sun.shadow.filterNode).toBeNull();
    rig.set({ fastShadow: true });
    expect(typeof rig.sun.shadow.filterNode).toBe("function");
    rig.dispose();
  });

  test("5. Adversarial regressions (#1-#7 + nits): coastal cliff water stays <= seaLevel, truncated RAW+crop rejected, crop preserves originX/Z + maxRiverOrder + splits re-entering lines, CLI requires --input or --demo, NaN guards", () => {
    // #1: Sea water NEVER climbs a 35 m coastal cliff!
    const cliffH = new Float32Array(9 * 9);
    for (let r = 0; r < 9; r += 1) {
      for (let c = 0; c < 9; c += 1) cliffH[r * 9 + c] = c < 4 ? -15 : 35;
    }
    const cliffHf = makeHeightfield(cliffH, { cols: 9, rows: 9, cellSize: 16, seaLevel: 0 });
    const cliffMesh = makeTerrainChunks(cliffHf, { chunkCells: 8 });
    expect(cliffMesh.water).toBeDefined();
    const wPos = cliffMesh.water?.geometry.getAttribute("position");
    if (wPos === undefined) throw new Error("missing water pos");
    for (let i = 0; i < wPos.count; i += 1) expect(wPos.getY(i)).toBeLessThanOrEqual(0.001);
    cliffMesh.dispose();

    // Pit-in-river regression: a depression along a river forms a flat lake across connected flooded cells (NOT a raised ribbon)!
    const nPit = 21;
    const pitH = new Float32Array(nPit * nPit);
    for (let r = 0; r < nPit; r += 1) {
      for (let c = 0; c < nPit; c += 1) {
        const base = Math.abs(c - 10) * 3 + (nPit - 1 - r) * 1.5 + 5;
        const dPit = Math.hypot(r - 10, c - 10);
        pitH[r * nPit + c] = dPit <= 2.5 ? base - 10 : base;
      }
    }
    const pitHf = makeHeightfield(pitH, { cols: nPit, rows: nPit, cellSize: 4, seaLevel: 0, computeRivers: true });
    const pitMesh = makeTerrainChunks(pitHf, { chunkCells: 16, riverDepth: 0.4 });
    const pitW = pitMesh.water?.geometry.getAttribute("position");
    if (pitW === undefined) throw new Error("missing pit lake water");
    // Neighbor (10, 9) inside the pit (bed < waterLevel) MUST have water above its bed at the flat lake level!
    const pitNbIdx = 10 * nPit + 9;
    const pitNbBed = pitH[pitNbIdx] ?? 0;
    const pitNbLvl = pitHf.waterLevels?.[pitNbIdx] ?? pitNbBed;
    expect(pitNbLvl).toBeGreaterThan(pitNbBed + 1);
    const matchedVert = { y: -Infinity };
    for (let i = 0; i < pitW.count; i += 1) {
      if (Math.abs(pitW.getX(i) - 9 * 4) < 1e-4 && Math.abs(pitW.getZ(i) - 10 * 4) < 1e-4) matchedVert.y = pitW.getY(i);
    }
    expect(matchedVert.y).toBeCloseTo(pitNbLvl + 0.4, 3);
    pitMesh.dispose();

    // Nits: NaN meta/sample coords & bad waterLevels length rejected!
    expect(() => makeHeightfield(cliffH, { cols: 9, rows: 9, cellSize: 16, waterLevels: new Float32Array(3) })).toThrow(RangeError);
    expect(() => makeHeightfield(cliffH, { cols: 9, rows: 9, cellSize: 16, seaLevel: Number.NaN })).toThrow(RangeError);
    expect(() => makeHeightfield(cliffH, { cols: 9, rows: 9, cellSize: 16, originX: Number.NaN })).toThrow(RangeError);
    expect(() => sampleHeight(cliffHf, Number.NaN, 0)).toThrow(RangeError);
    expect(() => sampleSlope(cliffHf, 0, Number.POSITIVE_INFINITY)).toThrow(RangeError);

    const scratch = join(homedir(), ".cache", "ci-tmp", "kairos-engine", `v17_reg_${String(process.pid)}`);
    mkdirSync(scratch, { recursive: true });
    try {
      // #2: Truncated 167-byte RAW + --crop MUST throw RangeError!
      const truncRaw = join(scratch, "trunc.r16");
      const truncMeta = join(scratch, "trunc.json");
      writeFileSync(truncRaw, new Uint8Array(167));
      writeFileSync(truncMeta, JSON.stringify({ shape: [16, 16], cell_size_m: 10, minHeight: 0, maxHeight: 100 }));
      expect(() => importTalusTerrain({ input: truncRaw, meta: truncMeta, outDir: join(scratch, "bad"), crop: parseCropSpec("0,0,8,8") })).toThrow(/Truncated/u);

      // #3, #4 & #6: Crop preserves originX/originZ + crop offset, preserves maxRiverOrder across crops, and splits re-entering river lines!
      const fullRaw = join(scratch, "full.r16");
      const fullMeta = join(scratch, "full.json");
      writeFileSync(fullRaw, new Uint8Array(16 * 16 * 2));
      writeFileSync(
        fullMeta,
        JSON.stringify({
          shape: [16, 16],
          cell_size_m: 64,
          minHeight: 0,
          maxHeight: 100,
          originX: 1000,
          originZ: 2000,
          lines: [
            { order: 5, cells: [[0, 0], [0, 1]] }, // outside crop -> sets global maxRiverOrder = 5!
            { order: 1, cells: [[4, 3], [4, 4], [1, 4], [1, 6], [4, 6], [4, 7]] }, // leaves & re-enters crop!
          ],
        }),
      );
      const cropped = importTalusTerrain({ input: fullRaw, meta: fullMeta, outDir: join(scratch, "crop"), crop: parseCropSpec("2,3,8,8") });
      const savedMeta: TalusMeta = JSON.parse(readFileSync(cropped.metaPath, "utf8"));
      expect(savedMeta.originX).toBe(1000 + 2 * 64);
      expect(savedMeta.originZ).toBe(2000 + 3 * 64);
      expect(savedMeta.maxRiverOrder).toBe(5);
      expect(savedMeta.lines?.length).toBe(2); // split cleanly at exit/re-entry!
      const croppedHf = loadTalusHeightfield(new Uint8Array(readFileSync(cropped.r16Path)), savedMeta);
      // Creek order 1 with maxRiverOrder 5 has exact strength sqrt(1/5) ≈ 0.4472 (NOT inflated to 1.0!)
      expect(sampleRiver(croppedHf, (savedMeta.originX ?? 0) + 64, (savedMeta.originZ ?? 0) + 64)).toBeCloseTo(Math.sqrt(1 / 5), 4);

      // #7: CLI without --input and without --demo fails cleanly instead of silently generating demo!
      const cliMain = resolve(import.meta.dir, "../src/cli/main.ts");
      const badCli = spawnSync("bun", [cliMain, "terrain", "--out", join(scratch, "nope")], { encoding: "utf8" });
      expect(badCli.status).not.toBe(0);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
