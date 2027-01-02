import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { createKairosOxlintConfig } from "../src/preset.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const OXLINT_BIN = join(REPO_ROOT, "node_modules/.bin/oxlint");
const PLUGIN_ABS = join(REPO_ROOT, "packages/oxlint/src/plugin.ts");

interface CaseSpec {
  readonly name: string;
  readonly path: string;
  readonly code: string;
  readonly expectRule?: string;
}

interface ParsedDiagnostic {
  readonly code: string;
  readonly filename: string;
  readonly message: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function parseDiagnostics(raw: string): ParsedDiagnostic[] {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || !Array.isArray(parsed.diagnostics)) return [];
  const out: ParsedDiagnostic[] = [];
  for (const item of parsed.diagnostics) {
    if (isRecord(item) && typeof item.code === "string" && typeof item.filename === "string" && typeof item.message === "string") {
      out.push({ code: item.code, filename: item.filename, message: item.message });
    }
  }
  return out;
}

function runBatch(cases: ReadonlyArray<CaseSpec>): void {
  const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "oxlint-test-"));
  try {
    const fileMap = new Map<string, CaseSpec>();
    const files: string[] = [];
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i];
      if (!c) continue;
      const rel = join(`c${String(i)}`, c.path);
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, c.code, "utf8");
      files.push(abs);
      fileMap.set(abs, c);
    }
    const baseCfg = createKairosOxlintConfig({ pluginSpecifier: PLUGIN_ABS, strict: true });
    const cfgPath = join(dir, ".oxlintrc.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        ...baseCfg,
        overrides: [
          ...baseCfg.overrides,
          { files: ["**/packages/kairos/src/**/*.ts"], rules: { "kairos/no-domain-jargon": "error" } },
        ],
      }),
      "utf8",
    );
    const proc = Bun.spawnSync([OXLINT_BIN, "-c", cfgPath, "--no-ignore", "-f", "json", ...files], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new TextDecoder().decode(proc.stdout);
    const diags = parseDiagnostics(stdout);
    const byFile = new Map<string, ParsedDiagnostic[]>();
    for (const d of diags) {
      const abs = resolve(REPO_ROOT, d.filename);
      const list = byFile.get(abs);
      if (list) list.push(d);
      else byFile.set(abs, [d]);
    }
    for (const [abs, spec] of fileMap) {
      const hits = byFile.get(abs) ?? [];
      if (spec.expectRule === undefined) {
        expect(hits, `${spec.name} should pass without diagnostics`).toEqual([]);
      } else {
        const matched = hits.some((d) => d.code.includes(spec.expectRule ?? ""));
        expect(matched, `${spec.name} should trigger ${spec.expectRule}, got: ${JSON.stringify(hits)}`).toBe(true);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SYS_DECL = `declare function defineSystem(spec: { id: string; run: (view: {
  id: string;
  intent: { kind: string };
  phaseAt(i: number): string;
  cues: { emit(spec: unknown): void };
  commands: { spawn(id: string, opts: unknown): void; addTag(e: number, t: string, opts?: unknown): void; despawn(e: number): void };
  intents: { push(env: unknown): void };
  addTag(e: number, t: string, opts?: unknown): unknown;
  query(spec: unknown): unknown;
  queryContacts(vol: unknown, mask: number): unknown;
  tags: { add(e: number, t: string): unknown };
  column(a: unknown, b?: unknown): unknown;
  read(f: unknown): unknown;
  write(f: unknown): { set(s: number, v: number): void };
}) => void }): unknown;
declare function defineRoutine(spec: object, fn: (view: { id: string; read(f: unknown): unknown; write(f: unknown): { set(s: number, v: number): void } }) => void): unknown;\n`;

describe("@kairos/oxlint (all 12 rules + bypasses + false-positive coverage)", () => {
  test("no-nondeterministic-sim blocks Math, **, Date, Reflect, aliases, destructuring, Temporal.Now, Intl, locale methods in protocol/ & sim/", () => {
    const failSnippets: ReadonlyArray<readonly [string, string]> = [
      ["Math.acos", "export const a = Math.acos(0.5);\n"],
      ["Math.cbrt", "export const a = Math.cbrt(8);\n"],
      ["Math.log2", "export const a = Math.log2(8);\n"],
      ["globalThis.Math.sin", "export const a = globalThis.Math.sin(1);\n"],
      ["computed window Math random", 'export const a = window["Math"]["random"]();\n'],
      ["template self Math tan", "export const a = self[`Math`][`tan`](1);\n"],
      ["dynamic Math[k]", 'const k = "random"; export const a = Math[k as never];\n'],
      ["** operator", "export const a = 2 ** 0.3;\n"],
      ["**= operator", "export function f(x: number): number { let y = x; y **= 2; return y; }\n"],
      ["Date.now", "export const a = Date.now();\n"],
      ["new Date()", "export const a = new Date();\n"],
      ["Date()", "export const a = Date();\n"],
      ["new globalThis.Date()", "export const a = new globalThis.Date();\n"],
      ["window['Date']()", 'export const a = window["Date"]();\n'],
      ["performance.now", "export const a = performance.now();\n"],
      ["globalThis.performance.timeOrigin", "export const a = globalThis.performance.timeOrigin;\n"],
      ["crypto.randomUUID", "export const a = crypto.randomUUID();\n"],
      ["crypto.getRandomValues", "export const f = (b: Uint8Array): Uint8Array => crypto.getRandomValues(b);\n"],
      ["import node:crypto", 'import { randomUUID } from "node:crypto";\nexport const x = randomUUID;\n'],
      ["Bun.nanoseconds", "declare const Bun: { nanoseconds(): number }; export const a = Bun.nanoseconds();\n"],
      ["process.hrtime", "declare const process: { hrtime(): unknown }; export const a = process.hrtime();\n"],
      ["Temporal.Now.instant", "declare const Temporal: { Now: { instant(): unknown } }; export const a = Temporal.Now.instant();\n"],
      ["globalThis Temporal['Now']", 'declare const Temporal: { Now: { instant(): unknown } }; export const a = (globalThis as never as { Temporal: typeof Temporal }).Temporal["Now"].instant();\n'],
      ["Intl.Collator", "export const a = new Intl.Collator();\n"],
      ["globalThis['Intl']", 'export const a = globalThis["Intl"]["NumberFormat"];\n'],
      ["localeCompare", 'export const a = "a".localeCompare("b");\n'],
      ["computed localeCompare", 'export const a = "a"["localeCompare"]("b");\n'],
      ["toLocaleString", "export const a = (1).toLocaleString();\n"],
      ["template toLocaleLowerCase", 'export const a = "A"[`toLocaleLowerCase`]();\n'],
      ["toLocaleUpperCase", 'export const a = "a".toLocaleUpperCase();\n'],
      ["destructured localeCompare", 'export function f(s: string): unknown { const { localeCompare } = s; return localeCompare; }\n'],
      ["Reflect.get(Math, 'random')", 'export const a = Reflect.get(Math, "random");\n'],
      ["computed Reflect['get'] template", "export const a = globalThis.Reflect[`get`](window[`Math`], `random`);\n"],
      ["Reflect.construct(Date, [])", "export const a = Reflect.construct(Date, []);\n"],
      ["Reflect.get(performance, 'now')", 'export const a = Reflect.get(performance, "now");\n'],
      ["Reflect.get(crypto, 'randomUUID')", 'export const a = Reflect.get(crypto, "randomUUID");\n'],
      ["Reflect.get(Temporal, 'Now')", 'declare const Temporal: { Now: object }; export const a = Reflect.get(Temporal, "Now");\n'],
      ["Reflect.get(Intl, 'Collator')", 'export const a = Reflect.get(Intl, "Collator");\n'],
      ["Reflect.apply on Math", "export function f(fn: () => number): number { return Reflect.apply(fn, Math, []); }\n"],
      ["alias Math", "const M = Math; export const a = M;\n"],
      ["alias Date", "const D = Date; export const a = new D();\n"],
      ["alias performance", "const P = performance; export const a = P;\n"],
      ["alias crypto", "const C = crypto; export const a = C;\n"],
      ["alias Temporal", "declare const Temporal: object; const T = Temporal; export const a = T;\n"],
      ["alias Intl", "const I = Intl; export const a = I;\n"],
      ["alias via satisfies", "const D = globalThis.Date satisfies unknown; export const a = D;\n"],
      ["assignment alias Date", "export function f(): unknown { let D: unknown; D = Date; return D; }\n"],
      ["default param alias Date", "export function f(D: unknown = Date): unknown { return D; }\n"],
      ["destructure Math from globalThis", "export function f(): number { const { Math: M } = globalThis; return M.abs(1); }\n"],
      ["alias process", "const p = process; export const a = p;\n"],
      ["alias Reflect", "const R = Reflect; export const a = R;\n"],
      ["Reflect.get(globalThis, 'Math')", 'export const a = Reflect.get(globalThis, "Math");\n'],
      ["destructure Date.now", "const { now } = Date; export const a = now;\n"],
      ["destructure computed Date.now", "const { [`now`]: n } = Date; export const a = n;\n"],
      ["destructure performance.now", "const { now } = performance; export const a = now;\n"],
      ["destructure crypto.randomUUID", "const { randomUUID } = crypto; export const a = randomUUID;\n"],
      ["destructure Math.random", "const { random } = Math; export const a = random;\n"],
      ["rest destructure Math", "const { ...m } = Math; export const a = m;\n"],
      ["destructure Temporal.Now", "declare const Temporal: { Now: object }; const { Now } = Temporal; export const a = Now;\n"],
      ["destructure Intl.Collator", "const { Collator } = Intl; export const a = Collator;\n"],
    ];

    const cases: CaseSpec[] = [];
    for (const [name, code] of failSnippets) {
      cases.push({ name: `sim:${name}`, path: "packages/kairos/src/sim/nondet.ts", code, expectRule: "no-nondeterministic-sim" });
      cases.push({ name: `proto:${name}`, path: "packages/kairos/src/protocol/nondet.ts", code, expectRule: "no-nondeterministic-sim" });
    }
    cases.push(
      {
        name: "allowlisted Math & normal Reflect & toLowerCase pass",
        path: "packages/kairos/src/protocol/ok.ts",
        code: [
          "export function f(x: number, s: string, obj: { readonly v: number }): number {",
          '  const { sqrt, abs } = Math;',
          '  const n = Number(Reflect.get(obj, "v"));',
          '  return sqrt(abs(x)) + Math.PI + Math["floor"](x) + s.toLowerCase().length + n;',
          "}",
        ].join("\n"),
      },
      {
        name: "protocol -> sim import blocked",
        path: "packages/kairos/src/protocol/bad_imp.ts",
        code: 'import { makeWorld } from "../sim/world.ts";\nexport const x = makeWorld;\n',
        expectRule: "no-restricted-imports",
      },
      {
        name: "sim -> fs import blocked",
        path: "packages/kairos/src/sim/bad_imp.ts",
        code: 'import { readFileSync } from "fs";\nexport const x = readFileSync;\n',
        expectRule: "no-restricted-imports",
      },
    );
    runBatch(cases);
  });

  test("no-module-state-in-sim, no-nonfinite-in-sim, no-effect-in-hot-loop: fail & pass cases including bypasses", () => {
    runBatch([
      // no-module-state-in-sim
      { name: "module var", path: "packages/kairos/src/sim/s.ts", code: "export var x = 1;\n", expectRule: "no-var" },
      { name: "prefer-const on unmutated let", path: "packages/kairos/src/sim/s.ts", code: "export function f(): number { let x = 1; return x; }\n", expectRule: "prefer-const" },
      { name: "satisfies Map", path: "packages/kairos/src/sim/s.ts", code: "export const m = new Map<string, number>() satisfies Map<string, number>;\n", expectRule: "no-module-state-in-sim" },
      { name: "new Array", path: "packages/kairos/src/sim/s.ts", code: "export const a = new Array<number>(4);\n", expectRule: "no-module-state-in-sim" },
      { name: "Int16Array", path: "packages/kairos/src/sim/s.ts", code: "export const b = new Int16Array(4);\n", expectRule: "no-module-state-in-sim" },
      { name: "DataView", path: "packages/kairos/src/sim/s.ts", code: "export const c = new DataView(new ArrayBuffer(8));\n", expectRule: "no-module-state-in-sim" },
      { name: "mutable object", path: "packages/kairos/src/sim/s.ts", code: "export const d = { count: Number(0) };\n", expectRule: "no-module-state-in-sim" },
      { name: "module array", path: "packages/kairos/src/sim/s.ts", code: "export const a = [1, 2];\n", expectRule: "no-module-state-in-sim" },
      { name: "mutable static field", path: "packages/kairos/src/sim/s.ts", code: "export class C { static count = 0; }\n", expectRule: "no-module-state-in-sim" },
      {
        name: "module state passing",
        path: "packages/kairos/src/sim/ok_s.ts",
        code: [
          "export const MAX = 10;",
          "export const Ns = { add: (a: number, b: number): number => a + b };",
          "export class C { static readonly ID = 1; readonly v = 0; }",
          "export function f(): number { const local = { n: 0 }; const arr = [1]; local.n += arr.length; return local.n; }",
        ].join("\n"),
      },

      { name: "default-exported Map", path: "packages/kairos/src/sim/s.ts", code: "export default new Map<string, number>();\n", expectRule: "no-module-state-in-sim" },
      { name: "static readonly Map", path: "packages/kairos/src/sim/s.ts", code: "export class C { static readonly store = new Map<string, number>(); readonly v = 0; }\n", expectRule: "no-module-state-in-sim" },
      { name: "Array() without new", path: "packages/kairos/src/sim/s.ts", code: "export const buf = Array<number>(4);\n", expectRule: "no-module-state-in-sim" },

      // no-nonfinite-in-sim
      { name: "default param destructures Number", path: "packages/kairos/src/sim/nf.ts", code: "export function f({ POSITIVE_INFINITY: inf } = Number): number { return inf; }\n", expectRule: "no-nonfinite-in-sim" },
      { name: "NaN ident", path: "packages/kairos/src/sim/nf.ts", code: "export const x = NaN;\n", expectRule: "no-nonfinite-in-sim" },
      { name: "Infinity ident", path: "packages/kairos/src/sim/nf.ts", code: "export const x = Infinity;\n", expectRule: "no-nonfinite-in-sim" },
      { name: "overflow literal", path: "packages/kairos/src/sim/nf.ts", code: "export const x = 1e309;\n", expectRule: "no-nonfinite-in-sim" },
      { name: "Number.NaN", path: "packages/kairos/src/sim/nf.ts", code: "export const x = Number.NaN;\n", expectRule: "no-nonfinite-in-sim" },
      { name: "template Number.POSITIVE_INFINITY", path: "packages/kairos/src/sim/nf.ts", code: "export const x = Number[`POSITIVE_INFINITY`];\n", expectRule: "no-nonfinite-in-sim" },
      { name: "globalThis.Number.NEGATIVE_INFINITY", path: "packages/kairos/src/sim/nf.ts", code: 'export const x = globalThis["Number"]["NEGATIVE_INFINITY"];\n', expectRule: "no-nonfinite-in-sim" },
      { name: "window.Infinity", path: "packages/kairos/src/sim/nf.ts", code: 'export const x = window["Infinity"];\n', expectRule: "no-nonfinite-in-sim" },
      { name: "destructure self.NaN", path: "packages/kairos/src/sim/nf.ts", code: "export function f(): number { const { NaN: n } = self; return n; }\n", expectRule: "no-nonfinite-in-sim" },
      { name: "destructure window.Infinity", path: "packages/kairos/src/sim/nf.ts", code: "export function f(): number { const { Infinity: inf } = window; return inf; }\n", expectRule: "no-nonfinite-in-sim" },
      {
        name: "finite constants pass",
        path: "packages/kairos/src/sim/ok_nf.ts",
        code: "export const x = 42;\nexport const m = Number.MAX_SAFE_INTEGER;\nexport function f(): number { const rec = { NaN: 1 }; return rec.NaN; }\n",
      },

      // no-effect-in-hot-loop
      { name: "Effect in step()", path: "packages/kairos/src/sim/ef.ts", code: "declare const Effect: { runSync(x: unknown): void };\nexport function step(): void { Effect.runSync(1); }\n", expectRule: "no-effect-in-hot-loop" },
      { name: "Fiber in tick arrow", path: "packages/kairos/src/sim/ef.ts", code: "declare const Fiber: { fork(x: unknown): void };\nexport const tick = (): void => { Fiber.fork(1); };\n", expectRule: "no-effect-in-hot-loop" },
      { name: "Schema.decode in satisfies run", path: "packages/kairos/src/sim/ef.ts", code: "declare const Schema: { decodeSync(x: unknown): void };\nexport const run = ((): void => { Schema.decodeSync(1); }) satisfies () => void;\n", expectRule: "no-effect-in-hot-loop" },
      { name: "computed Effect in template advance", path: "packages/kairos/src/sim/ef.ts", code: 'declare const Effect: { sync(x: unknown): void };\nexport const ns = { [`advance`]: (): void => { Effect["sync"](1); } };\n', expectRule: "no-effect-in-hot-loop" },
      {
        name: "Effect outside hot loop & pure step pass",
        path: "packages/kairos/src/sim/ok_ef.ts",
        code: "declare const Effect: { succeed(x: number): number };\nexport function setup(): number { return Effect.succeed(1); }\nexport function step(x: number): number { return x + 1; }\n",
      },
    ]);
  });

  test("no-domain-jargon catches health/attack/enemy/weapon + plurals + #private without substring false positives", () => {
    const jargonCases: ReadonlyArray<string> = [
      "export const cooldowns = 5;\n",
      "export const skills = 3;\n",
      "export const bosses = 1;\n",
      "export const maxHits = 2;\n",
      "export class Box { #hp = 10; read(): number { return this.#hp; } }\n",
      "export const health = 100;\n",
      "export const healths = 2;\n",
      "export const maxHealth = 100;\n",
      "export const health_bar = 1;\n",
      "export class HealthPool {}\n",
      "export const attack = 10;\n",
      "export const attacks = 3;\n",
      "export const attackSpeed = 2;\n",
      "export const heavy_attack = 1;\n",
      "export const enemy = 1;\n",
      "export const enemies = 4;\n",
      "export const nearestEnemy = 2;\n",
      "export class Tracker { #enemy = 1; read(): number { return this.#enemy; } }\n",
      "export const weapon = 1;\n",
      "export const weapons = 2;\n",
      "export const primary_weapon = 1;\n",
      'export const s = "max_health";\n',
      "export const t = `enemy_count`;\n",
      "export const cb = 'on_hit';\n",
    ];
    const cases: CaseSpec[] = jargonCases.map((code, i) => ({
      name: `jargon-${String(i)}`,
      path: "packages/kairos/src/client/jargon.ts",
      code,
      expectRule: "no-domain-jargon",
    }));
    cases.push(
      {
        name: "non-jargon words containing substrings pass",
        path: "packages/kairos/src/client/clean.ts",
        code: [
          "export const stealth = 1;",
          "export const healthy = 2;",
          "export const unhealthy = 3;",
          "export const attach = 4;",
          "export const attached = 5;",
          "export const weaponry = 6;",
          "export const entityCount = 7;",
          'export const gpu = { powerPreference: "high-performance" };',
          "export const guard = (o: object): object => new Proxy(o, {});",
        ].join("\n"),
      },
      {
        name: "game repos allow domain jargon",
        path: "games/pathless-heaven/src/sim/fighter.ts",
        code: "export const cooldowns = 5;\nexport const maxHealth = 100;\nexport const enemies = 3;\nexport const weapons = 2;\n",
      },
    );
    runBatch(cases);
  });

  test("prefer-const replaces no-let and permits real mutated local let while flagging unmutated let", () => {
    runBatch([
      { name: "unmutated let triggers prefer-const", path: "games/demo/src/l.ts", code: "export function f(): number { let n = 1; return n; }\n", expectRule: "prefer-const" },
      { name: "mutated local let passes", path: "games/demo/src/ok_l.ts", code: "export function f(xs: ReadonlyArray<number>): number { let sum = 0; for (const x of xs) sum += x; return sum; }\n" },
    ]);
  });

  test("no-client-world-write blocks direct World mutations (any variable name via scope/type tracking, sub-facades, destructuring, src/screen/**) while allowing reads, step, intents, ctx.restore & tilemap.attach", () => {
    runBatch([
      { name: "world.write blocked in client", path: "games/demo/src/client/hud.ts", code: "export function f(world: { write(f: unknown): void }): void { world.write(1); }\n", expectRule: "no-client-world-write" },
      { name: "world.commands.spawn blocked in client", path: "games/demo/src/client/hud.ts", code: 'export function f(world: { commands: { spawn(id: string): void } }): void { world.commands.spawn("a"); }\n', expectRule: "no-client-world-write" },
      { name: "world.addTag blocked in client", path: "games/demo/src/client/hud.ts", code: 'export function f(world: { addTag(e: number, t: string): unknown }): void { void world.addTag(1, "x"); }\n', expectRule: "no-client-world-write" },
      { name: "world.despawn blocked in client", path: "games/demo/src/client/hud.ts", code: "export function f(world: { despawn(e: number): void }): void { world.despawn(1); }\n", expectRule: "no-client-world-write" },
      { name: "arbitrary World param name in src/screen/**", path: "games/demo/src/screen/play.tsx", code: 'import type { World } from "kairos/sim";\nexport function f(sim: World): void { sim.spawn(); }\n', expectRule: "no-client-world-write" },
      { name: "aliased World import + destructured write blocked", path: "games/demo/src/screen/play.ts", code: 'import type { World as GameW } from "kairos/sim";\nexport function f(g: GameW): unknown { const { write } = g; return write; }\n', expectRule: "no-client-world-write" },
      { name: "same-file getWorld(): World factory + sub-facade blocked", path: "games/demo/src/client/sub.ts", code: 'import type { World } from "kairos/sim";\ndeclare function getW(): World;\nfunction getWorld(): World { return getW(); }\nexport function f(): void { getWorld().stats.setBase(1, "hp", 10); }\n', expectRule: "no-client-world-write" },
      { name: "interface property typed as World blocked", path: "games/demo/src/client/prop.ts", code: 'import type { World } from "kairos/sim";\ninterface Ctx { readonly game: World }\nexport function f(ctx: Ctx): void { ctx.game.clock.advance(); }\n', expectRule: "no-client-world-write" },
      { name: "FieldHandle write without World type blocked", path: "games/demo/src/client/fh.ts", code: "export function f(sim: { write(x: unknown): void }, Comp: { fields: { x: unknown } }): void { sim.write(Comp.fields.x); }\n", expectRule: "no-client-world-write" },
      { name: "destructured World param blocked", path: "games/demo/src/screen/d1.ts", code: 'import type { World } from "kairos/sim";\nexport function f({ spawn }: World): void { spawn(); }\n', expectRule: "no-client-world-write" },
      { name: "destructured sub-facade stats.setBase blocked", path: "games/demo/src/screen/d2.ts", code: 'import type { World } from "kairos/sim";\nexport function f(g: World): void { const { stats } = g; stats.setBase(1, "hp", 5); }\n', expectRule: "no-client-world-write" },
      { name: "nested destructured stats.setBase blocked", path: "games/demo/src/screen/d3.ts", code: 'import type { World } from "kairos/sim";\nexport function f(g: World): unknown { const { stats: { setBase } } = g; return setBase; }\n', expectRule: "no-client-world-write" },
      { name: "aliased tags & cues & possession sub-facades blocked", path: "games/demo/src/screen/d4.ts", code: 'import type { World } from "kairos/sim";\nexport function f(g: World): void { const t = g.tags; t.add(1, "a"); }\n', expectRule: "no-client-world-write" },
      { name: "aliased possession.release blocked", path: "games/demo/src/screen/d5.ts", code: 'import type { World } from "kairos/sim";\nexport function f(g: World): void { const { possession } = g.intents; possession.release(1); }\n', expectRule: "no-client-world-write" },
      { name: "private class field #g: World blocked", path: "games/demo/src/screen/d6.ts", code: 'import type { World } from "kairos/sim";\nexport class View { readonly #g: World; constructor(g: World) { this.#g = g; } bad(): void { this.#g.spawn(); } }\n', expectRule: "no-client-world-write" },
      { name: "namespace sim.makeWorld().spawn() blocked", path: "games/demo/src/screen/d7.ts", code: 'import * as sim from "kairos/sim";\nexport function f(): void { sim.makeWorld().spawn(); }\n', expectRule: "no-client-world-write" },
      { name: "logical (a ?? b).spawn() blocked", path: "games/demo/src/screen/d8.ts", code: 'import type { World } from "kairos/sim";\nexport function f(a: World | undefined, b: World): void { (a ?? b).spawn(); }\n', expectRule: "no-client-world-write" },
      { name: "ReturnType<typeof makeWorld> blocked", path: "games/demo/src/screen/d9.ts", code: 'import { makeWorld } from "kairos/sim";\nexport function f(w: ReturnType<typeof makeWorld>): void { w.spawn(); }\n', expectRule: "no-client-world-write" },
      { name: "actions.advance blocked", path: "games/demo/src/screen/d10a.ts", code: 'import type { World } from "kairos/sim";\nexport function f(g: World): void { g.actions.advance(1 as never); }\n', expectRule: "no-client-world-write" },
      { name: "actions.expire blocked", path: "games/demo/src/screen/d10b.ts", code: 'import type { World } from "kairos/sim";\nexport function f(g: World): void { g.actions.expire(1 as never); }\n', expectRule: "no-client-world-write" },
      { name: "actions.recordWindowTarget blocked", path: "games/demo/src/screen/d10c.ts", code: 'import type { World } from "kairos/sim";\nexport function f(g: World): void { g.actions.recordWindowTarget(1 as never, 0, 2 as never); }\n', expectRule: "no-client-world-write" },
      { name: "actions.load blocked", path: "games/demo/src/screen/d10d.ts", code: 'import type { World } from "kairos/sim";\nexport function f(g: World, other: World): void { g.actions.load(other.save().actions, () => undefined, () => undefined); }\n', expectRule: "no-client-world-write" },
      { name: "shadowed namespace param sim.defineSystem does NOT exempt World writes", path: "games/demo/src/screen/p15e.ts", code: 'import * as sim from "kairos/sim";\nexport function f(sim: { defineSystem(s: { run(w: sim.World): void }): void }): void { void sim; sim.defineSystem({ run(w) { w.spawn(); } }); }\n', expectRule: "no-client-world-write" },
      { name: "P1 #5: conditional (flag ? v : world) inside defineSystem is STILL blocked", path: "games/demo/src/screen/p15a.ts", code: `${SYS_DECL}import type { World } from "kairos/sim";\ndeclare const world: World; declare const flag: boolean;\nexport const s = defineSystem({ id: "c", run(v) { (flag ? v : world).commands.despawn(1 as never); } });\n`, expectRule: "no-client-world-write" },
      { name: "P1 #5: nullish (v ?? world) with SystemView | undefined is STILL blocked", path: "games/demo/src/screen/p15b.ts", code: 'import type { SystemView, World } from "kairos/sim";\ndeclare const world: World; declare const Pos: { fields: { x: unknown } };\nexport function helper(v: SystemView | undefined): void { (v ?? world).write(Pos.fields.x as never); }\n', expectRule: "no-client-world-write" },
      { name: "P1 #5: SystemView | World union param on referenced run is STILL blocked", path: "games/demo/src/screen/p15c.ts", code: `${SYS_DECL}import type { SystemView, World } from "kairos/sim";\nfunction bad(v: SystemView | World): void { (v as World).spawn(); }\nexport const s = defineSystem({ id: "u", run: bad as never });\n`, expectRule: "no-client-world-write" },
      { name: "P1 #5: local homonymous defineSystem does NOT grant exemption", path: "games/demo/src/screen/p15d.ts", code: 'function defineSystem(spec: { run(w: { spawn(): void }): void }): unknown { return spec; }\nexport const s = defineSystem({ run(w) { w.spawn(); } });\n', expectRule: "no-client-world-write" },
      { name: "P2 #3: aliased defineSystem as system, sim.defineRoutine & run({ commands }) pass", path: "games/demo/src/screen/p23_ok.ts", code: 'import { defineSystem as system } from "kairos/sim";\nimport * as sim from "kairos/sim";\ndeclare const Pos: { fields: { x: never } }; declare const s: never; declare const e: never;\nexport const r = sim.defineRoutine({}, (v) => { v.write(Pos.fields.x).set(s, 1); });\nexport const s1 = system({ id: "a", run({ commands }) { commands.despawn(e); } });\n' },
      { name: "visual ECS defineSystem/defineRoutine/ViewFor writes pass in src/screen/motion.ts", path: "games/demo/src/screen/motion.ts", code: `${SYS_DECL}type ViewFor<T> = { write(f: unknown): { set(s: number, v: number): void }; commands: { despawn(e: number): void; addTag(e: number, t: string): void }; readonly ref?: T };\ndeclare const Pos: { fields: { x: unknown } };\nfunction stepCards(v: { write(f: unknown): { set(s: number, v: number): void }; commands: { despawn(e: number): void } }): void { v.write(Pos.fields.x).set(0, 1); v.commands.despawn(1); }\nexport const r = defineRoutine({}, (w) => { w.write(Pos.fields.x).set(0, 2); });\nexport const s1 = defineSystem({ id: "m1", run(w) { w.write(Pos.fields.x).set(0, 3); w.commands.despawn(1); w.commands.addTag(1, "hover"); } });\nexport const s2 = defineSystem({ id: "m2", run: stepCards });\nexport function helper(v: ViewFor<typeof r>): void { v.write(Pos.fields.x).set(0, 4); v.commands.despawn(1); }\n` },
      { name: "closing over outer World inside defineSystem is STILL blocked", path: "games/demo/src/screen/motion_cheat.ts", code: `${SYS_DECL}import type { World } from "kairos/sim";\ndeclare const outerWorld: World;\nexport const s = defineSystem({ id: "cheat", run() { outerWorld.spawn(); } });\n`, expectRule: "no-client-world-write" },
      { name: "imperative makeWorld().spawn() in same src/screen/motion.ts file is STILL blocked", path: "games/demo/src/screen/motion_imp.ts", code: `${SYS_DECL}import { makeWorld } from "kairos/sim";\nexport const s = defineSystem({ id: "m", run() {} });\nexport function boot(): void { const w = makeWorld(); w.spawn(); }\n`, expectRule: "no-client-world-write" },
      { name: "destructured Ctx prop typed as World blocked", path: "games/demo/src/screen/d11.ts", code: 'import type { World } from "kairos/sim";\ninterface Ctx { readonly game: World }\nexport function f({ game }: Ctx): void { game.spawn(); }\n', expectRule: "no-client-world-write" },
      { name: "unrelated destructured key from World passes (no false positive)", path: "games/demo/src/client/fp5.ts", code: 'import type { World } from "kairos/sim";\nexport function f(g: World): void { const { table } = g; void table; }\n' },
      { name: "menu.commands.length on non-World passes (no false positive)", path: "games/demo/src/client/fp1.ts", code: "interface Menu { readonly commands: readonly string[] }\nexport function f(menu: Menu): number { return menu.commands.length; }\n" },
      { name: "cam.setLayers(1) on Camera passes (no false positive)", path: "games/demo/src/client/fp2.ts", code: "interface Camera { setLayers(mask: number): void }\nexport function f(cam: Camera): void { cam.setLayers(1); }\n" },
      { name: "local unrelated interface World passes (no false positive)", path: "games/demo/src/client/fp3.ts", code: "interface World { spawn(): void }\nexport function f(sim: World): void { sim.spawn(); }\n" },
      { name: "property typed as World in CtxA does not taint unrelated CtxB", path: "games/demo/src/client/fp4.ts", code: 'import type { World } from "kairos/sim";\ninterface CtxA { readonly sim: World }\ninterface CtxB { readonly sim: { spawn(): void } }\nexport function f(a: CtxA, b: CtxB): number { b.sim.spawn(); return a.sim.entityCount; }\n' },
      { name: "same-name param in different scopes: Tilemap2d passes while World fails only in its scope", path: "games/demo/src/client/scopes_ok.ts", code: 'import type { World } from "kairos/sim";\ninterface Tilemap2d { attach(r: unknown): void }\nexport function a(s: World): number { return s.entityCount; }\nexport function b(s: Tilemap2d, r: unknown): void { s.attach(r); }\n' },
      { name: "CanvasRenderingContext2D ctx.restore() passes", path: "games/demo/src/client/canvas_ok.ts", code: "export function draw(ctx: { save(): void; restore(): void }): void { ctx.save(); ctx.restore(); }\n" },
      { name: "client reads + tilemap.attach + intents pass", path: "games/demo/src/client/ok_hud.ts", code: "export function f(world: { read(k: number): number; step(): void; stats: { get(e: number, s: string): number }; intents: { push(x: number): void } }, tilemap: { attach(r: number): void }): number { tilemap.attach(1); world.intents.push(1); world.step(); return world.read(1) + world.stats.get(1, 'hp'); }\n" },
    ]);
  });

  test("sim/plugins isolation blocks all non-sim 10-entrypoint imports", () => {
    runBatch([
      { name: "sim -> kairos/three blocked", path: "games/demo/src/plugins/bad1.ts", code: 'import { makeStage } from "kairos/three";\nexport const x = makeStage;\n', expectRule: "no-restricted-imports" },
      { name: "sim -> kairos/pixi blocked", path: "games/demo/src/plugins/bad2.ts", code: 'import { makeStage } from "kairos/pixi";\nexport const x = makeStage;\n', expectRule: "no-restricted-imports" },
      { name: "sim -> kairos/client blocked", path: "games/demo/src/plugins/bad3.ts", code: 'import { makeInput } from "kairos/client";\nexport const x = makeInput;\n', expectRule: "no-restricted-imports" },
      { name: "sim -> kairos/sound blocked", path: "games/demo/src/plugins/bad4.ts", code: 'import { makeSoundBank } from "kairos/sound";\nexport const x = makeSoundBank;\n', expectRule: "no-restricted-imports" },
      { name: "sim -> kairos/net blocked", path: "games/demo/src/plugins/bad5.ts", code: 'import { makeHost } from "kairos/net";\nexport const x = makeHost;\n', expectRule: "no-restricted-imports" },
    ]);
  });

  test("no-string-column, no-discarded-lease, no-trivial-wrapper, system-top-level: fail & pass cases including bypasses", () => {
    runBatch([
      // no-string-column
      { name: "column literal", path: "games/demo/src/a.ts", code: 'export function f(w: { column(a: string, b: string): unknown }): unknown { return w.column("pos", "x"); }\n', expectRule: "no-string-column" },
      { name: "computed column template arg", path: "games/demo/src/a.ts", code: 'export function f(w: { column(a: string, b: string): unknown }): unknown { return w["column"](`pos`, `x`); }\n', expectRule: "no-string-column" },
      { name: "satisfies string arg", path: "games/demo/src/a.ts", code: 'export function f(w: { column(a: string): unknown }): unknown { return w.column("pos" satisfies string); }\n', expectRule: "no-string-column" },
      { name: "typed field handle passes", path: "games/demo/src/ok_a.ts", code: "export function f(w: { column(h: object): unknown; read(h: object): unknown }, h: object): unknown { return [w.column(h), w.read(h)]; }\n" },

      // no-discarded-lease
      { name: "discarded addTag", path: "games/demo/src/b.ts", code: 'export function f(w: { addTag(e: number, t: string): unknown }): void { w.addTag(1, "a"); }\n', expectRule: "no-discarded-lease" },
      { name: "discarded computed addTag", path: "games/demo/src/b.ts", code: 'export function f(w: { addTag(e: number, t: string): unknown }): void { w["addTag"](1, "a"); }\n', expectRule: "no-discarded-lease" },
      { name: "discarded satisfies addTag", path: "games/demo/src/b.ts", code: 'export function f(w: { addTag(e: number, t: string): unknown }): void { w.addTag(1, "a") satisfies unknown; }\n', expectRule: "no-discarded-lease" },
      {
        name: "bound or voided lease passes",
        path: "games/demo/src/ok_b.ts",
        code: [
          "export function f(w: { addTag(e: number, t: string): unknown; other: { add(e: number): void }; commands: { addTag(e: number, t: string): void } }): unknown {",
          '  const lease = w.addTag(1, "a");',
          '  void w.addTag(1, "b");',
          "  w.other.add(1);",
          '  w.commands.addTag(1, "deferred");',
          "  return lease;",
          "}",
        ].join("\n"),
      },

      // no-trivial-wrapper
      { name: "trivial ctor wrapper", path: "games/demo/src/c.ts", code: "class Box { constructor(readonly a: number) {} }\nexport function makeBox(a: number): Box { return new Box(a); }\n", expectRule: "no-trivial-wrapper" },
      { name: "trivial ctor wrapper with satisfies", path: "games/demo/src/c.ts", code: "class Box { constructor(readonly a: number) {} }\nexport function makeBox(a: number): Box { return new Box(a) satisfies Box; }\n", expectRule: "no-trivial-wrapper" },
      { name: "trivial ctor arrow", path: "games/demo/src/c.ts", code: "class Box { constructor(readonly a: number) {} }\nexport const makeBox = (a: number): Box => new Box(a);\n", expectRule: "no-trivial-wrapper" },
      {
        name: "non-trivial factory passes",
        path: "games/demo/src/ok_c.ts",
        code: [
          "class Box { constructor(readonly a: number) {} }",
          "export function makeBox(a: number): Box { if (a < 0) throw new RangeError('neg'); return new Box(a); }",
          "export function makeDefault(): Box { return new Box(1); }",
          "export const boxes = (xs: number[]): Box[] => xs.map((a) => new Box(a));",
        ].join("\n"),
      },

      // system-top-level
      { name: "defineSystem inside fn", path: "games/demo/src/d.ts", code: `${SYS_DECL}export function factory(): unknown { return defineSystem({ id: "x", run() {} }); }\n`, expectRule: "system-top-level" },
      { name: "defineRoutine inside fn", path: "games/demo/src/d.ts", code: `${SYS_DECL}export function factory(): unknown { return defineRoutine({}, () => {}); }\n`, expectRule: "system-top-level" },
      { name: "top-level defineSystem & defineRoutine pass", path: "games/demo/src/ok_d.ts", code: `${SYS_DECL}export const r = defineRoutine({}, () => {});\nexport const s = defineSystem({ id: "x", run() {} });\n` },
    ]);
  });

  test("no-alloc-in-system allows direct/nested view.* object literals and blocks all other allocations & closures", () => {
    const wrapRun = (body: string): string => `${SYS_DECL}export const s = defineSystem({ id: "s", run(view): void {\n${body}\n} });\n`;

    runBatch([
      {
        name: "view.* direct & nested object literals pass (method shorthand)",
        path: "games/demo/src/ok_alloc1.ts",
        code: wrapRun([
          'view.cues.emit({ binding: "b", source: 1, point: { x: 1, y: 2, z: 3 } });',
          'view.commands.spawn("drone", { x: 0, z: 1 });',
          'void view.addTag(1, "active", { ticks: 5 });',
          'view.intents.push({ tick: 1, controller: 1, seq: 0, intent: { kind: "discrete", actionId: "dash", pressed: true } });',
          'void view.addTag(2, "active", view.clock.tick > 3 ? { ticks: 5 } : undefined);',
          'view.queryContacts({ shape: "sphere", center: { x: 0, y: 0, z: 0 }, radius: 2 }, 1);',
        ].join("\n")),
      },
      {
        name: "inline arrow & custom param name pass",
        path: "games/demo/src/ok_alloc2.ts",
        code: `${SYS_DECL}export const s = defineSystem({ id: "s", run: (ctx) => { ctx.cues.emit({ point: { x: 0 } }); } });\n`,
      },
      {
        name: "referenced function declaration with custom param name passes",
        path: "games/demo/src/ok_alloc3.ts",
        code: [
          SYS_DECL,
          'function stepSys(w: Parameters<Parameters<typeof defineSystem>[0]["run"]>[0]): void {',
          '  w.commands.spawn("drone", { x: 1, y: 2 });',
          "}",
          'export const s = defineSystem({ id: "s", run: stepSys });',
        ].join("\n"),
      },
      {
        name: "referenced const arrow with custom param name passes",
        path: "games/demo/src/ok_alloc4.ts",
        code: [
          SYS_DECL,
          'const stepSys = (v: Parameters<Parameters<typeof defineSystem>[0]["run"]>[0]): void => {',
          '  void v.addTag(1, "fresh", { ticks: 3 });',
          "};",
          'export const s = defineSystem({ id: "s", run: stepSys });',
        ].join("\n"),
      },
      {
        name: "allocations outside run() pass",
        path: "games/demo/src/ok_alloc5.ts",
        code: "export function outside(): number[] { const o = { a: 1 }; return [o.a].map((x) => x + 1); }\n",
      },

      // Forbidden allocations inside defineSystem / defineRoutine
      { name: "toSorted inside run", path: "games/demo/src/bad_alloc.ts", code: `declare const xs: number[];\n${wrapRun("void xs.toSorted();")}`, expectRule: "no-alloc-in-system" },
      { name: "Array() inside run", path: "games/demo/src/bad_alloc.ts", code: wrapRun("void Array(4);"), expectRule: "no-alloc-in-system" },
      { name: "new inside run", path: "games/demo/src/bad_alloc.ts", code: wrapRun("const m = new Map<number, number>(); void m;"), expectRule: "no-alloc-in-system" },
      { name: "array literal inside defineRoutine", path: "games/demo/src/bad_alloc.ts", code: `${SYS_DECL}export const r = defineRoutine({}, () => { const a = [1, 2]; void a; });\n`, expectRule: "no-alloc-in-system" },
      { name: "array literal inside view.query arg", path: "games/demo/src/bad_alloc.ts", code: wrapRun("view.query({ all: [1] });"), expectRule: "no-alloc-in-system" },
      { name: "assigned object literal", path: "games/demo/src/bad_alloc.ts", code: wrapRun("const opts = { ticks: 5 }; void view.addTag(1, 'a', opts);"), expectRule: "no-alloc-in-system" },
      { name: "object literal to other function", path: "games/demo/src/bad_alloc.ts", code: `declare function helper(x: unknown): void;\n${wrapRun("helper({ a: 1 });")}`, expectRule: "no-alloc-in-system" },
      { name: "object literal to other object method", path: "games/demo/src/bad_alloc.ts", code: `declare const other: { emit(x: unknown): void };\n${wrapRun("other.emit({ a: 1 });")}`, expectRule: "no-alloc-in-system" },
      { name: "nested literal passed to helper inside view call", path: "games/demo/src/bad_alloc.ts", code: `declare function helper(x: unknown): unknown;\n${wrapRun("view.cues.emit({ p: helper({ x: 1 }) });")}`, expectRule: "no-alloc-in-system" },
      { name: "aliased view member call with object literal", path: "games/demo/src/bad_alloc.ts", code: wrapRun("const c = view.cues; c.emit({ a: 1 });"), expectRule: "no-alloc-in-system" },
      { name: "spread inside view call", path: "games/demo/src/bad_alloc.ts", code: `declare const base: { readonly x: number };\n${wrapRun("view.cues.emit({ ...base });")}`, expectRule: "no-alloc-in-system" },
      { name: "arrow closure inside run", path: "games/demo/src/bad_alloc.ts", code: wrapRun("const fn = (x: number): number => x + 1; void fn;"), expectRule: "no-alloc-in-system" },
      { name: "function decl closure inside run", path: "games/demo/src/bad_alloc.ts", code: wrapRun("function inner(): number { return 1; } void inner();"), expectRule: "no-alloc-in-system" },
      { name: "array .map inside run", path: "games/demo/src/bad_alloc.ts", code: `declare const xs: number[]; declare function inc(n: number): number;\n${wrapRun("void xs.map(inc);")}`, expectRule: "no-alloc-in-system" },
      { name: "computed array ['filter'] inside run", path: "games/demo/src/bad_alloc.ts", code: `declare const xs: number[]; declare function ok(n: number): boolean;\n${wrapRun('void xs["filter"](ok);')}`, expectRule: "no-alloc-in-system" },
      { name: "Object.keys inside run", path: "games/demo/src/bad_alloc.ts", code: `declare const o: Record<string, number>;\n${wrapRun("void Object.keys(o);")}`, expectRule: "no-alloc-in-system" },
      { name: "globalThis Array.from inside run", path: "games/demo/src/bad_alloc.ts", code: `declare const xs: Set<number>;\n${wrapRun('void globalThis.Array["from"](xs);')}`, expectRule: "no-alloc-in-system" },
      {
        name: "referenced run function allocation caught",
        path: "games/demo/src/bad_alloc.ts",
        code: [
          SYS_DECL,
          'function stepFn(w: Parameters<Parameters<typeof defineSystem>[0]["run"]>[0]): void { const arr = [1, 2]; void w; void arr; }',
          'export const s = defineSystem({ id: "s", run: stepFn });',
        ].join("\n"),
        expectRule: "no-alloc-in-system",
      },
    ]);
  });

  test("no-content-id-in-system catches comparisons/switches in defineSystem, defineRoutine, AND helper functions inside src/plugins/**", () => {
    const wrapRun = (body: string): string => `${SYS_DECL}export const s = defineSystem({ id: "s", run(w): void {\n${body}\n} });\n`;

    runBatch([
      { name: "string === inside run", path: "games/demo/src/sim/cid.ts", code: wrapRun('if (w.id === "slash") return;'), expectRule: "no-content-id-in-system" },
      { name: "string === inside defineRoutine", path: "games/demo/src/sim/cid.ts", code: `${SYS_DECL}export const r = defineRoutine({}, (w) => { if (w.id === "slash") return; });\n`, expectRule: "no-content-id-in-system" },
      { name: "string === inside helper in src/plugins/**", path: "games/demo/src/plugins/cid_helper.ts", code: 'export function pickDamage(id: string): number { return id === "fireball" ? 10 : 1; }\n', expectRule: "no-content-id-in-system" },
      { name: "template === inside run", path: "games/demo/src/sim/cid.ts", code: wrapRun("if (w.id === `slash`) return;"), expectRule: "no-content-id-in-system" },
      { name: "satisfies string === inside run", path: "games/demo/src/sim/cid.ts", code: wrapRun('if (w.id === ("slash" satisfies string)) return;'), expectRule: "no-content-id-in-system" },
      { name: "switch case string inside run", path: "games/demo/src/sim/cid.ts", code: wrapRun('switch (w.id) { case "slash": break; default: break; }'), expectRule: "no-content-id-in-system" },
      { name: "switch case template inside run", path: "games/demo/src/sim/cid.ts", code: wrapRun("switch (w.id) { case `slash`: break; default: break; }"), expectRule: "no-content-id-in-system" },
      {
        name: "referenced run switch caught",
        path: "games/demo/src/sim/cid.ts",
        code: [
          SYS_DECL,
          'function stepFn(w: Parameters<Parameters<typeof defineSystem>[0]["run"]>[0]): void { switch (w.id) { case "slash": break; default: break; } }',
          'export const s = defineSystem({ id: "s", run: stepFn });',
        ].join("\n"),
        expectRule: "no-content-id-in-system",
      },
      {
        name: "protocol discriminants & typeof pass",
        path: "games/demo/src/sim/ok_cid.ts",
        code: [
          wrapRun([
            'if (w.intent.kind === "analog") return;',
            'if (w.phaseAt(0) === "active") return;',
            'if (typeof w.id === "string") return;',
            'const phase = w.phaseAt(1); if (phase === "enter") return;',
            'switch (w.intent.kind) { case "discrete": break; default: break; }',
          ].join("\n")),
          'export function outside(id: string): boolean { return id === "slash"; }',
        ].join("\n"),
      },
    ]);
  });

  test("enforces built-in zero-as, zero-non-null, zero-any rules", () => {
    runBatch([
      { name: "as cast", path: "packages/kairos/src/protocol/e1.ts", code: "export function bad(x: unknown): number { return x as number; }\n", expectRule: "consistent-type-assertions" },
      { name: "non-null", path: "packages/kairos/src/protocol/e2.ts", code: "export function bad(x: number | undefined): number { return x!; }\n", expectRule: "no-non-null-assertion" },
      { name: "explicit any", path: "packages/kairos/src/protocol/e3.ts", code: "export function bad(x: any): number { return Number(x); }\n", expectRule: "no-explicit-any" },
    ]);
  });

  test("ViewFor-typed helpers and strict/data rules work cleanly", () => {
    runBatch([
      {
        name: "ViewFor helper allocation caught",
        path: "games/demo/src/sim/helper_alloc.ts",
        code: 'type ViewFor<T> = { readonly id: string; readonly ref?: T };\nexport function helper(v: ViewFor<unknown>): void { const xs = [1, 2]; void v; void xs; }\n',
        expectRule: "no-alloc-in-system",
      },
      {
        name: "ViewFor helper content-id comparison caught",
        path: "games/demo/src/sim/helper_cid.ts",
        code: 'type ViewFor<T> = { readonly id: string; readonly ref?: T };\nexport function helper(v: ViewFor<unknown>): void { if (v.id === "slash") return; }\n',
        expectRule: "no-content-id-in-system",
      },
      {
        name: "Effect inside defineRoutine caught",
        path: "games/demo/src/sim/ef_routine.ts",
        code: `${SYS_DECL}declare const Effect: { runSync(x: unknown): void };\nexport const r = defineRoutine({}, () => { Effect.runSync(1); });\n`,
        expectRule: "no-effect-in-hot-loop",
      },
    ]);

    const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, "oxlint-opt-"));
    try {
      const cfgPath = join(dir, "oxlint.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          jsPlugins: [{ name: "kairos", specifier: join(REPO_ROOT, "packages/oxlint/src/plugin.ts") }],
          rules: {
            "kairos/no-window-index": "error",
            "kairos/no-cue-branch": "error",
            "kairos/data-is-declarative": "error",
          },
        }),
        "utf8",
      );
      const badFile = join(dir, "bad.ts");
      writeFileSync(
        badFile,
        [
          "export function fn(windows: ReadonlyArray<{ key: string }>, cue: string): number {",
          '  const p = "windows.0.toTick";',
          '  if (cue === "vfx.slash") return p.length;',
          "  for (let i = 0; i < windows.length; i += 1) { if (windows[0]?.key) return i; }",
          "  return 0;",
          "}",
        ].join("\n"),
        "utf8",
      );
      const proc = Bun.spawnSync([OXLINT_BIN, "-c", cfgPath, "--no-ignore", "--format", "json", badFile], {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      const diags = parseDiagnostics(new TextDecoder().decode(proc.stdout));
      const codes = new Set(diags.map((d) => d.code));
      expect(codes.has("kairos(no-window-index)")).toBe(true);
      expect(codes.has("kairos(no-cue-branch)")).toBe(true);
      expect(codes.has("kairos(data-is-declarative)")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
