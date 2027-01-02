import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Schema } from "effect";

const PKG_DIR = resolve(import.meta.dir, "..");
const SRC_DIR = join(PKG_DIR, "src");

const PkgSchema = Schema.Struct({
  sideEffects: Schema.Literal(false),
  exports: Schema.Record(Schema.String, Schema.String),
});
const decodePkg = Schema.decodeUnknownSync(PkgSchema);

const EXPECTED_EXPORTS = [
  "./sim",
  "./client",
  "./sound",
  "./three",
  "./pixi",
  "./net",
  "./testing",
  "./testing/three",
  "./testing/pixi",
  "./app",
] as const;

const ZERO_BACKEND_ENTRIES = ["./sim", "./client", "./sound", "./net", "./testing", "./app"] as const;
const THREE_ONLY_ENTRIES = ["./three", "./testing/three"] as const;
const PIXI_ONLY_ENTRIES = ["./pixi", "./testing/pixi"] as const;

const IMPORT_SPEC_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gu;

function walkReachableSpecifiers(entryAbs: string): ReadonlySet<string> {
  const visitedFiles = new Set<string>();
  const externalSpecs = new Set<string>();
  const stack: string[] = [entryAbs];

  while (stack.length > 0) {
    const file = stack.pop();
    if (file === undefined || visitedFiles.has(file) || !existsSync(file)) continue;
    visitedFiles.add(file);
    const code = readFileSync(file, "utf8");
    for (const m of code.matchAll(IMPORT_SPEC_RE)) {
      const spec = m[1] ?? m[2];
      if (spec === undefined) continue;
      if (spec.startsWith(".")) {
        const next = resolve(dirname(file), spec);
        if (existsSync(next)) stack.push(next);
        else if (existsSync(`${next}.ts`)) stack.push(`${next}.ts`);
      } else {
        externalSpecs.add(spec);
      }
    }
  }
  return externalSpecs;
}

function collectAllSrcFiles(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) collectAllSrcFiles(full, out);
    else if (ent.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function walkReachableFiles(entryAbs: string): ReadonlySet<string> {
  const visitedFiles = new Set<string>();
  const stack: string[] = [entryAbs];
  while (stack.length > 0) {
    const file = stack.pop();
    if (file === undefined || visitedFiles.has(file) || !existsSync(file)) continue;
    visitedFiles.add(file);
    const code = readFileSync(file, "utf8");
    for (const m of code.matchAll(IMPORT_SPEC_RE)) {
      const spec = m[1] ?? m[2];
      if (spec === undefined || !spec.startsWith(".")) continue;
      const next = resolve(dirname(file), spec);
      if (existsSync(next)) stack.push(next);
      else if (existsSync(`${next}.ts`)) stack.push(`${next}.ts`);
    }
  }
  return visitedFiles;
}

const isThreeSpec = (s: string): boolean => s === "three" || s.startsWith("three/");
const isPixiSpec = (s: string): boolean => s === "pixi.js" || s.startsWith("pixi.js/");

function walkRuntimeReachableFiles(entryAbs: string): ReadonlySet<string> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const visitedFiles = new Set<string>();
  const stack: string[] = [entryAbs];
  while (stack.length > 0) {
    const file = stack.pop();
    if (file === undefined || visitedFiles.has(file) || !existsSync(file)) continue;
    visitedFiles.add(file);
    const code = readFileSync(file, "utf8");
    for (const imp of transpiler.scanImports(code)) {
      if (!imp.path.startsWith(".")) continue;
      const next = resolve(dirname(file), imp.path);
      if (existsSync(next)) stack.push(next);
      else if (existsSync(`${next}.ts`)) stack.push(`${next}.ts`);
    }
  }
  return visitedFiles;
}

describe("Mechanical v0.20.1 Entrypoint Isolation & Zero-Vendor Guard", () => {
  const pkg = decodePkg(JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")));

  test("package.json exposes exactly the 10 crystal-clear entrypoints with sideEffects: false and zero export *", () => {
    const keys = Object.keys(pkg.exports).toSorted();
    expect(keys).toEqual([...EXPECTED_EXPORTS].toSorted());
    for (const rel of Object.values(pkg.exports)) {
      const abs = resolve(PKG_DIR, rel);
      expect(existsSync(abs)).toBe(true);
      const src = readFileSync(abs, "utf8");
      expect(src).not.toMatch(/export\s+\*\s+from/u);
    }
  });

  test("pure entrypoints reach 0 three / 0 pixi.js; three & pixi never cross-leak (including type-only imports!)", () => {
    for (const key of ZERO_BACKEND_ENTRIES) {
      const target = pkg.exports[key];
      if (target === undefined) throw new Error(`Missing export ${key}`);
      const specs = Array.from(walkReachableSpecifiers(resolve(PKG_DIR, target)));
      expect(specs.filter(isThreeSpec), `${key} must not reach three`).toEqual([]);
      expect(specs.filter(isPixiSpec), `${key} must not reach pixi.js`).toEqual([]);
    }
    for (const key of THREE_ONLY_ENTRIES) {
      const target = pkg.exports[key];
      if (target === undefined) throw new Error(`Missing export ${key}`);
      const specs = Array.from(walkReachableSpecifiers(resolve(PKG_DIR, target)));
      expect(specs.filter(isPixiSpec), `${key} must not reach pixi.js`).toEqual([]);
    }
    for (const key of PIXI_ONLY_ENTRIES) {
      const target = pkg.exports[key];
      if (target === undefined) throw new Error(`Missing export ${key}`);
      const specs = Array.from(walkReachableSpecifiers(resolve(PKG_DIR, target)));
      expect(specs.filter(isThreeSpec), `${key} must not reach three`).toEqual([]);
    }
  });

  test("zero vendor names (Talus, ThreeRT, Alchemy, Blender) exist anywhere inside packages/kairos/src/", () => {
    const vendorRe = /\b(?:talus|threert|alchemy|blender)\b/iu;
    const violations: string[] = [];
    for (const file of collectAllSrcFiles(SRC_DIR)) {
      const text = readFileSync(file, "utf8");
      const m = vendorRe.exec(text);
      if (m !== null) violations.push(`${file}: matched "${m[0]}"`);
    }
    expect(violations).toEqual([]);
  });

  test("thin-client bundles (kairos/client, kairos/sound, kairos/three, kairos/pixi, net/view_client) have ZERO runtime imports from src/sim/** or net/_codec.ts", () => {
    const viewFiles = walkReachableFiles(join(SRC_DIR, "net/view_client.ts"));
    expect(viewFiles.has(join(SRC_DIR, "net/_codec.ts"))).toBe(false);
    expect(viewFiles.has(join(SRC_DIR, "sim/world.ts"))).toBe(false);

    const simDirPrefix = `${join(SRC_DIR, "sim")}/`;
    for (const rel of ["entries/client.ts", "entries/sound.ts", "entries/three.ts", "entries/pixi.ts", "net/view_client.ts"]) {
      const runtimeFiles = Array.from(walkRuntimeReachableFiles(join(SRC_DIR, rel)));
      const simHits = runtimeFiles.filter((f) => f.startsWith(simDirPrefix));
      expect(simHits, `${rel} must have 0 runtime imports from src/sim/**`).toEqual([]);
      expect(runtimeFiles.includes(join(SRC_DIR, "net/_codec.ts")), `${rel} must not import net/_codec.ts at runtime`).toBe(false);
    }
  });
});
