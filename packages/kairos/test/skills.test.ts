import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate, Schema } from "effect";
import oxlintPlugin from "../../oxlint/src/plugin.ts";
import { createKairosOxlintConfig } from "../../oxlint/src/preset.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const PKG_DIR = resolve(import.meta.dir, "..");
const SKILLS_DIR = join(REPO_ROOT, "skills");
const EXPECTED_SKILLS = [
  "kairos-game",
  "kairos-client",
  "kairos-testing",
  "kairos-look",
  "kairos-vfx",
  "kairos-2d",
  "kairos-net",
  "kairos-blender",
  "kairos-talus",
  "kairos-deploy",
] as const;

const PackageExportsSchema = Schema.Struct({
  exports: Schema.Record(Schema.String, Schema.String),
});
const decodePackageExports = Schema.decodeUnknownSync(PackageExportsSchema);

interface ExtractedBlock {
  readonly skill: string;
  readonly index: number;
  readonly relPath: string;
  readonly code: string;
}

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

function extractTsBlocks(skill: string, markdown: string): ReadonlyArray<ExtractedBlock> {
  const blocks: ExtractedBlock[] = [];
  const fenceRe = /^```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)^```/gmu;
  for (const match of markdown.matchAll(fenceRe)) {
    const lang = (match[1] ?? "").trim();
    if (lang !== "ts" && lang !== "typescript") {
      throw new Error(`Unsupported code fence "\`\`\`${lang}" in skills/${skill}/SKILL.md (only \`\`\`ts allowed)`);
    }
    const body = match[2] ?? "";
    const idx = blocks.length;
    const relPath =
      skill === "kairos-game" && idx === 0
        ? `src/sim/${skill}-${String(idx)}.ts`
        : skill === "kairos-testing"
          ? `test/${skill}-${String(idx)}.test.ts`
          : `src/client/${skill}-${String(idx)}.ts`;
    blocks.push({ skill, index: idx, relPath, code: body });
  }
  return blocks;
}

function extractEntrypointClaims(text: string): ReadonlyArray<{ readonly subpath: string; readonly symbol: string }> {
  const found: Array<{ readonly subpath: string; readonly symbol: string }> = [];
  const lineRe = /^-\s*`(kairos\/[a-z0-9/_-]+)`:\s*(.+)$/gmu;
  for (const lineMatch of text.matchAll(lineRe)) {
    const subpath = lineMatch[1];
    const rest = lineMatch[2];
    if (subpath === undefined || rest === undefined) continue;
    const beforeDash = rest.split("—")[0] ?? rest;
    for (const symMatch of beforeDash.matchAll(/`([A-Za-z_$][A-Za-z0-9_$]*)`/gu)) {
      const symbol = symMatch[1];
      if (symbol !== undefined) found.push({ subpath, symbol });
    }
  }
  return found;
}

function extractOxlintRuleClaims(text: string): ReadonlyArray<string> {
  const found: string[] = [];
  const re = /`kairos\/([a-z0-9-]+)`/gu;
  for (const match of text.matchAll(re)) {
    const rule = match[1];
    if (rule !== undefined && rule.includes("-")) found.push(rule);
  }
  return found;
}

function parseFrontmatter(markdown: string): { readonly name?: string; readonly description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(markdown);
  if (match?.[1] === undefined) return {};
  const nameMatch = /^name:\s*(.+)$/mu.exec(match[1]);
  const descMatch = /^description:\s*(.+)$/mu.exec(match[1]);
  return {
    ...(nameMatch?.[1] === undefined ? {} : { name: nameMatch[1].trim() }),
    ...(descMatch?.[1] === undefined ? {} : { description: descMatch[1].trim() }),
  };
}

describe("Official Kairos v0.19.0 Skills anti-drift verification (10 skills + 10 entrypoints + rules + tsrs + oxlint + runtime)", () => {
  test(
    "all 10 skills pass export/symbol/rule checks, tsrs, strict oxlint, and headless runtime execution",
    async () => {
      const pkgJson = decodePackageExports(JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")));
      const exportMap = pkgJson.exports;
      const validSubpaths = new Set(Object.keys(exportMap).map((k) => k.replace(/^\.\//u, "kairos/")));
      const validRules = new Set(Object.keys(oxlintPlugin.rules));
      const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");

      const allBlocks: ExtractedBlock[] = [];
      const symbolClaims: Array<{ readonly subpath: string; readonly symbol: string }> = [];

      for (const skill of EXPECTED_SKILLS) {
        const skillPath = join(SKILLS_DIR, skill, "SKILL.md");
        expect(existsSync(skillPath)).toBe(true);
        expect(readme).toContain(`skills/${skill}/SKILL.md`);

        const content = readFileSync(skillPath, "utf8");
        const staleMatch = /\bcreateKairosRenderer\b|\bcreateKairos2dRenderer\b|\bmakeInputRouter\b|\bmakeCameraStack\b|\bSystem\.define\b|\bComponent\.define\b|\bbuildModel\b|\bdefineRig\b|\bdefineClip\b|\bThreeRTState\b|\bloadTalusHeightfield\b/u.exec(content);
        if (staleMatch !== null) {
          throw new Error(`Obsolete v0.18 symbol "${staleMatch[0]}" found in skills/${skill}/SKILL.md`);
        }
        const fm = parseFrontmatter(content);
        expect(fm.name).toBe(skill);
        expect((fm.description ?? "").length).toBeGreaterThan(20);

        for (const rule of extractOxlintRuleClaims(content)) {
          if (!validRules.has(rule)) throw new Error(`Unknown @kairos/oxlint rule "kairos/${rule}" in skills/${skill}/SKILL.md`);
        }
        for (const claim of extractEntrypointClaims(content)) {
          if (!validSubpaths.has(claim.subpath)) {
            throw new Error(`Invalid kairos entrypoint "${claim.subpath}" in skills/${skill}/SKILL.md`);
          }
          symbolClaims.push(claim);
        }

        const blocks = extractTsBlocks(skill, content);
        expect(blocks.length).toBeGreaterThan(0);
        for (const b of blocks) allBlocks.push(b);
      }

      // Verify every symbol claimed in Entrypoint Maps is actually exported by that entrypoint!
      const uniqueSubpaths = Array.from(new Set(symbolClaims.map((c) => c.subpath)));
      const loadedPairs = await Promise.all(
        uniqueSubpaths.map(async (subpath): Promise<readonly [string, Record<string, unknown>]> => {
          const rel = exportMap[subpath.replace(/^kairos\//u, "./")];
          if (rel === undefined) throw new Error(`Missing export target for "${subpath}"`);
          const imported: unknown = await import(pathToFileURL(resolve(PKG_DIR, rel)).href);
          if (!Predicate.isObject(imported)) throw new Error(`Non-object module "${subpath}"`);
          return [subpath, { ...imported }];
        }),
      );
      const loadedSubpaths = new Map(loadedPairs);
      for (const { subpath, symbol } of symbolClaims) {
        const mod = loadedSubpaths.get(subpath);
        if (mod === undefined || !Object.hasOwn(mod, symbol)) {
          throw new Error(`Claimed symbol "${symbol}" is not exported by "${subpath}"`);
        }
      }

      const tmpDir = makeTempDir("kairos-skills-check-");
      try {
        const tmpNodeModules = join(tmpDir, "node_modules");
        mkdirSync(tmpNodeModules, { recursive: true });
        symlinkSync(PKG_DIR, join(tmpNodeModules, "kairos"), "dir");
        for (const entry of readdirSync(join(PKG_DIR, "node_modules"))) {
          if (entry === "kairos") continue;
          symlinkSync(join(PKG_DIR, "node_modules", entry), join(tmpNodeModules, entry));
        }

        const paths: Record<string, ReadonlyArray<string>> = {};
        for (const [expKey, expTarget] of Object.entries(exportMap)) {
          paths[expKey.replace(/^\.\//u, "kairos/")] = [resolve(PKG_DIR, expTarget)];
        }

        const writtenFiles: string[] = [];
        for (const block of allBlocks) {
          const absPath = join(tmpDir, block.relPath);
          mkdirSync(dirname(absPath), { recursive: true });
          writeFileSync(absPath, block.code, "utf8");
          writtenFiles.push(block.relPath);
        }

        const tsconfig = {
          extends: join(REPO_ROOT, "tsconfig.base.json"),
          compilerOptions: {
            lib: ["ES2023", "DOM", "DOM.Iterable"],
            types: ["bun"],
            typeRoots: [join(REPO_ROOT, "node_modules/@types"), join(PKG_DIR, "node_modules/@types")],
            paths,
          },
          files: writtenFiles,
        };
        const tsconfigPath = join(tmpDir, "tsconfig.json");
        writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2), "utf8");

        // 1. Type-check EVERY block with effect-tsgo tsrs!
        const tsgoBin = join(REPO_ROOT, "node_modules/.bin/effect-tsgo");
        const tsrs = spawnSync(tsgoBin, ["tsrs", "-p", tsconfigPath, "--noEmit"], {
          cwd: REPO_ROOT,
          encoding: "utf8",
        });
        if (tsrs.status !== 0) {
          throw new Error(`effect-tsgo tsrs failed on skill code blocks:\n${tsrs.stdout}\n${tsrs.stderr}`);
        }

        // 2. Lint EVERY block with strict @kairos/oxlint preset (including sim/ & client/ overrides)!
        const oxlintCfgPath = join(tmpDir, ".oxlintrc.json");
        const cfg = createKairosOxlintConfig({ pluginSpecifier: join(REPO_ROOT, "packages/oxlint/src/plugin.ts"), strict: true });
        // Skills show self-contained setup functions inside client/ examples that spawn/attach a demo entity before presenting!
        cfg.overrides.push({
          files: ["**/src/client/kairos-*.ts"],
          rules: { "kairos/no-client-world-write": "off", "kairos/no-cue-branch": "off" },
        });
        writeFileSync(oxlintCfgPath, JSON.stringify(cfg, null, 2), "utf8");
        const oxlint = spawnSync(
          tsgoBin,
          ["oxlint", "--type-aware", "--deny-warnings", "-c", oxlintCfgPath, ...writtenFiles.map((f) => join(tmpDir, f))],
          { cwd: REPO_ROOT, encoding: "utf8" },
        );
        if (oxlint.status !== 0) {
          throw new Error(`effect-tsgo oxlint failed on skill code blocks:\n${oxlint.stdout}\n${oxlint.stderr}`);
        }

        // 3. Execute EVERY headless example inside Bun!
        const smokeScript = [
          `import { expect } from "bun:test";`,
          `import { createGameWorld } from "./src/sim/kairos-game-0.ts";`,
          `import appDefault from "./src/client/kairos-game-1.ts";`,
          `import { verifyClient3d } from "./src/client/kairos-client-0.ts";`,
          `import { verifyTestingPro } from "./test/kairos-testing-0.test.ts";`,
          `import { verifyLook } from "./src/client/kairos-look-0.ts";`,
          `import { verifyVfxAndSound } from "./src/client/kairos-vfx-0.ts";`,
          `import { verify2dHeadless } from "./src/client/kairos-2d-0.ts";`,
          `import { verifyNetHeadless } from "./src/client/kairos-net-0.ts";`,
          `import { verifyGlbCrowdFlow } from "./src/client/kairos-blender-0.ts";`,
          `import { verifyTerrainRecipes } from "./src/client/kairos-talus-0.ts";`,
          `import { verifyDeployReady } from "./src/client/kairos-deploy-0.ts";`,
          `const w = createGameWorld(7); w.step(); expect(w.entityCount).toBe(2);`,
          `expect(appDefault.title).toBe("My Kairos Game");`,
          `verifyClient3d();`,
          `verifyTestingPro();`,
          `verifyLook();`,
          `verifyVfxAndSound();`,
          `verify2dHeadless();`,
          `verifyNetHeadless();`,
          `verifyGlbCrowdFlow();`,
          `verifyTerrainRecipes();`,
          `await verifyDeployReady();`,
        ].join("\n");
        const smokePath = join(tmpDir, "run-smoke.ts");
        writeFileSync(smokePath, smokeScript, "utf8");
        const smoke = spawnSync(process.execPath, [smokePath], { cwd: tmpDir, encoding: "utf8" });
        if (smoke.status !== 0) {
          throw new Error(`Headless runtime execution of skill examples failed:\n${smoke.stdout}\n${smoke.stderr}`);
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
