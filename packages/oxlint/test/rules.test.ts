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

describe("@kairos/oxlint", () => {
  test("rejects nondeterministic APIs and bypasses in sim/, even under ancestor /test/ dirs", () => {
    const bad = lintSnippet(
      "test/packages/kairos/src/sim/bad.ts",
      [
        'import { randomUUID } from "node:crypto";',
        "const { random } = Math;",
        "export function roll(): number {",
        '  return random() + Math["random"]() + globalThis.Date.now() + new globalThis.Date().getTime() + Date().length + randomUUID().length;',
        "}",
      ].join("\n"),
    );
    expect(bad.exitCode).not.toBe(0);
    expect(bad.output).toContain("no-nondeterministic-sim");

    const good = lintSnippet(
      "packages/kairos/src/sim/good.ts",
      "export function roll(seed: number): number { return (seed * 1664525 + 1013904223) >>> 0; }\n",
    );
    expect(good.exitCode).toBe(0);
  });

  test("rejects mutable bindings, static fields, containers, [] and {} at module top-level in sim/", () => {
    const bad = lintSnippet(
      "packages/kairos/src/sim/state.ts",
      [
        "export let counter = 0;",
        "export const cache = new Map<number, number>();",
        "export const arr = [];",
        "export const obj = {};",
        "export class Holder { static count = 0; }",
        "if (counter === 0) { var hoisted = 1; void hoisted; }",
      ].join("\n"),
    );
    expect(bad.exitCode).not.toBe(0);
    expect(bad.output).toContain("no-module-state-in-sim");

    const good = lintSnippet(
      "packages/kairos/src/sim/pure.ts",
      "export const LIMIT = 64;\nexport const Ns = { add: (a: number, b: number): number => a + b };\n",
    );
    expect(good.exitCode).toBe(0);
  });

  test("rejects NaN, Infinity, globalThis.NaN, destructured Number.NaN, and overflow literals in sim/", () => {
    const bad = lintSnippet(
      "packages/kairos/src/sim/nan.ts",
      [
        "const { NaN: badNan } = Number;",
        'export function limit(): number { return globalThis.NaN + Number["NEGATIVE_INFINITY"] + 1e309 + badNan; }',
      ].join("\n"),
    );
    expect(bad.exitCode).not.toBe(0);
    expect(bad.output).toContain("no-nonfinite-in-sim");

    const good = lintSnippet(
      "packages/kairos/src/sim/finite.ts",
      "export function finite(x: number): boolean { return Number.isFinite(x); }\n",
    );
    expect(good.exitCode).toBe(0);
  });

  test("rejects Effect.* and Schema.decode* in tick/step/onFrame/run hot loops", () => {
    const bad = lintSnippet(
      "packages/kairos/src/sim/loop.ts",
      [
        "declare const Effect: { gen(fn: () => Generator<never, void>): void; succeed<A>(a: A): A };",
        "declare const Schema: { decodeUnknownSync(v: unknown): unknown };",
        "export const sys = { run(): void { Effect.succeed(1); } };",
        "export class Engine {",
        "  step = (input: unknown): void => {",
        "    Schema.decodeUnknownSync(input);",
        "  };",
        '  ["tick"](): void { Effect.gen(function* () {}); }',
        "}",
      ].join("\n"),
    );
    expect(bad.exitCode).not.toBe(0);
    expect(bad.output).toContain("no-effect-in-hot-loop");

    const good = lintSnippet(
      "packages/kairos/src/sim/shell.ts",
      [
        "declare const Effect: { sync<A>(fn: () => A): A };",
        "export function step(x: number): number { return x + 1; }",
        "export function makeService(): number { return Effect.sync(() => step(1)); }",
      ].join("\n"),
    );
    expect(good.exitCode).toBe(0);
  });

  test("rejects genre jargon in packages/kairos core ONLY, allowing it in external game repos", () => {
    const bad = lintSnippet(
      "packages/kairos/src/protocol/bad.ts",
      [
        "export const maxHp = 100;",
        'export const phase = "boss_phase";',
        "export const tmpl = `on_hit`;",
        "export function handleOnHit(): void {}",
      ].join("\n"),
    );
    expect(bad.exitCode).not.toBe(0);
    expect(bad.output).toContain("no-domain-jargon");

    const badClient = lintSnippet(
      "packages/kairos/src/client/bad.ts",
      "export const bossHp = 100;\n",
    );
    expect(badClient.exitCode).not.toBe(0);
    expect(badClient.output).toContain("no-domain-jargon");

    const gameCode = lintSnippet(
      "games/pathless-heaven/src/sim/fighter.ts",
      'export const maxHp = 100;\nexport const bossPhase = "phase_1";\n',
    );
    expect(gameCode.exitCode).toBe(0);

    const good = lintSnippet(
      "packages/kairos/src/protocol/good.ts",
      'export const sectorCoord = 512;\nexport const trigger = "on_event";\n',
    );
    expect(good.exitCode).toBe(0);
  });

  test("enforces built-in zero-as, zero-non-null, and zero-any rules", () => {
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
