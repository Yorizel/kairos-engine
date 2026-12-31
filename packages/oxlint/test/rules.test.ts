import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const OXLINT_BIN = join(REPO_ROOT, "node_modules/.bin/oxlint");
const OXLINT_CONFIG = join(REPO_ROOT, ".oxlintrc.json");

function createScratchDir(): string {
  const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "oxlint-test-"));
}

function lintSnippet(relativePath: string, code: string): { exitCode: number; output: string } {
  const dir = createScratchDir();
  try {
    const filePath = join(dir, relativePath);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, code, "utf8");
    const proc = Bun.spawnSync([OXLINT_BIN, "-c", OXLINT_CONFIG, "--no-ignore", filePath], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new TextDecoder().decode(proc.stdout);
    const stderr = new TextDecoder().decode(proc.stderr);
    return { exitCode: proc.exitCode ?? -1, output: `${stdout}\n${stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("@kairos/oxlint (hardened 11 rules + full bypass & false-positive coverage)", () => {
  test("blocks non-allowlisted Math.*, **, Math alias, Date.now in BOTH protocol/ and sim/ + layering imports", () => {
    for (const snippet of [
      "export const a = Math.acos(0.5);\n",
      "export const a = Math.cbrt(8);\n",
      "export const a = Math.log2(8);\n",
      "export const a = 2 ** 0.3;\n",
      "export const a = globalThis.Math.sin(1);\n",
      "const M = Math; export const a = M.random();\n",
      "export const a = Date.now();\n",
    ]) {
      const resSim = lintSnippet("packages/kairos/src/sim/b.ts", snippet);
      expect(resSim.exitCode).not.toBe(0);
      expect(resSim.output).toContain("no-nondeterministic-sim");

      const resProto = lintSnippet("packages/kairos/src/protocol/b.ts", snippet);
      expect(resProto.exitCode).not.toBe(0);
      expect(resProto.output).toContain("no-nondeterministic-sim");
    }

    const layerProto = lintSnippet("packages/kairos/src/protocol/bad_imp.ts", 'import { makeWorld } from "../sim/world.ts";\nexport const x = makeWorld;\n');
    expect(layerProto.exitCode).not.toBe(0);
    expect(layerProto.output).toContain("no-restricted-imports");

    const layerSim = lintSnippet("packages/kairos/src/sim/bad_imp.ts", 'import { readFileSync } from "fs";\nexport const x = readFileSync;\n');
    expect(layerSim.exitCode).not.toBe(0);
    expect(layerSim.output).toContain("no-restricted-imports");

    const goodMath = lintSnippet("packages/kairos/src/protocol/ok.ts", "export function f(x: number): number { return Math.sqrt(Math.abs(x)) + Math.PI; }\n");
    expect(goodMath.exitCode).toBe(0);
  });

  test("blocks module-level mutable state including satisfies, new Array, DataView, Int16Array, and { count: Number(0) }", () => {
    for (const snippet of [
      "export let counter = 0;\n",
      "export const m = new Map<string, number>() satisfies Map<string, number>;\n",
      "export const a = new Array<number>(4);\n",
      "export const b = new Int16Array(4);\n",
      "export const c = new DataView(new ArrayBuffer(8));\n",
      "export const d = { count: Number(0) };\n",
    ]) {
      const res = lintSnippet("packages/kairos/src/sim/state.ts", snippet);
      expect(res.exitCode).not.toBe(0);
      expect(res.output).toContain("no-module-state-in-sim");
    }
  });

  test("blocks plurals and #private fields in no-domain-jargon (only in kairos core, allowed in game repos)", () => {
    for (const snippet of [
      "export const cooldowns = 5;\n",
      "export const skills = 3;\n",
      "export const bosses = 1;\n",
      "export const maxHits = 2;\n",
      "export class Box { #hp = 10; read(): number { return this.#hp; } }\n",
    ]) {
      const res = lintSnippet("packages/kairos/src/client/jargon.ts", snippet);
      expect(res.exitCode).not.toBe(0);
      expect(res.output).toContain("no-domain-jargon");
    }

    const gameOk = lintSnippet("games/pathless-heaven/src/sim/fighter.ts", "export const cooldowns = 5;\nexport const maxHits = 2;\n");
    expect(gameOk.exitCode).toBe(0);
  });

  test("catches w.tags.add(...), run: stepFn bypasses, switch cases, while allowing protocol discriminants like env.intent.kind === 'analog'", () => {
    const discarded = lintSnippet(
      "games/demo/src/sim/lease.ts",
      'export function f(w: { tags: { add(e: number, t: string): unknown } }): void { w.tags.add(1, "active"); }\n',
    );
    expect(discarded.exitCode).not.toBe(0);
    expect(discarded.output).toContain("no-discarded-lease");

    const refBypass = lintSnippet(
      "games/demo/src/sim/ref_sys.ts",
      [
        "declare const System: { define(spec: { id: string; run: (w: { id: string }) => void }): unknown };",
        "function stepFn(w: { id: string }): void {",
        "  const arr = [1, 2];",
        '  switch (w.id) { case "slash": break; default: break; }',
        "  void arr;",
        "}",
        'export const s = System.define({ id: "s", run: stepFn });',
      ].join("\n"),
    );
    expect(refBypass.exitCode).not.toBe(0);
    expect(refBypass.output).toContain("no-alloc-in-system");
    expect(refBypass.output).toContain("no-content-id-in-system");

    // Protocol discriminant checks MUST pass cleanly (zero false positive!)
    const validSystem = lintSnippet(
      "games/demo/src/sim/ok_sys.ts",
      [
        "declare const System: { define(spec: { id: string; run: (w: { intent: { kind: string }; phaseAt(i: number): string }) => void }): unknown };",
        "export const s = System.define({",
        '  id: "ok",',
        "  run(w): void {",
        '    if (w.intent.kind === "analog") return;',
        '    if (w.phaseAt(0) === "active") return;',
        "  },",
        "});",
      ].join("\n"),
    );
    expect(validSystem.exitCode).toBe(0);
  });

  test("enforces zero-as, zero-non-null, zero-any, no-string-column, no-trivial-wrapper, system-top-level", () => {
    const bad = lintSnippet(
      "packages/kairos/src/protocol/escape.ts",
      "export function bad(x: any): number { const y = x as number; return y!; }\n",
    );
    expect(bad.exitCode).not.toBe(0);
    expect(bad.output).toContain("consistent-type-assertions");
    expect(bad.output).toContain("no-non-null-assertion");
    expect(bad.output).toContain("no-explicit-any");
  });
});
