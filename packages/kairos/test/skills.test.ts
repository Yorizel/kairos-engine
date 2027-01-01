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
  "kairos-model",
  "kairos-anim",
  "kairos-vfx",
  "kairos-2d",
  "kairos-net",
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

function extractFullKairosSubpaths(text: string): ReadonlyArray<string> {
  // Include `_` so private paths like `kairos/sim/_dag` are caught as invalid exports!
  const found: string[] = [];
  const re = /\bkairos\/[a-z0-9_-]+\/[a-z0-9_-]+\b/gu;
  for (const match of text.matchAll(re)) found.push(match[0]);
  return found;
}

function extractWildcardSubpaths(text: string): ReadonlyArray<string> {
  const found: string[] = [];
  const lineRe = /^-\s*`(kairos\/[a-z0-9_-]+)\/\*`:\s*(.+)$/gmu;
  for (const lineMatch of text.matchAll(lineRe)) {
    const prefix = lineMatch[1];
    const rest = lineMatch[2];
    if (prefix === undefined || rest === undefined) continue;
    for (const itemMatch of rest.matchAll(/`([a-z0-9_-]+)`/gu)) {
      const mod = itemMatch[1];
      if (mod !== undefined) found.push(`${prefix}/${mod}`);
    }
  }
  return found;
}

function extractSubpathSymbolClaims(text: string): ReadonlyArray<{ readonly subpath: string; readonly symbol: string }> {
  const found: Array<{ readonly subpath: string; readonly symbol: string }> = [];
  const lineRe = /^-\s*`(kairos\/[a-z0-9_-]+\/[a-z0-9_-]+)`:\s*(.+)$/gmu;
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
    if (rule !== undefined) found.push(rule);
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

describe("Official Kairos Skills anti-drift verification (exports + symbols + rules + tsrs + oxlint + runtime)", () => {
  test(
    "all 9 skills pass export/symbol/rule checks, tsrs, oxlint, and headless runtime execution",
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
        // Mechanical guard: removed/obsolete symbols must never creep back into official skills!
        const staleMatch = /\bCol\.f32\b|\bRoom\b|\bactionIds\b|\b8[- ]PointLight/u.exec(content);
        if (staleMatch !== null) {
          throw new Error(`Obsolete symbol "${staleMatch[0]}" found in skills/${skill}/SKILL.md`);
        }
        const fm = parseFrontmatter(content);
        expect(fm.name).toBe(skill);
        expect((fm.description ?? "").length).toBeGreaterThan(20);

        const fullSubpaths = extractFullKairosSubpaths(content);
        expect(fullSubpaths.length).toBeGreaterThan(0);
        for (const spec of fullSubpaths) {
          if (!validSubpaths.has(spec)) throw new Error(`Invalid kairos subpath "${spec}" in skills/${skill}/SKILL.md`);
        }
        for (const spec of extractWildcardSubpaths(content)) {
          if (!validSubpaths.has(spec)) throw new Error(`Invalid wildcard subpath "${spec}" in skills/${skill}/SKILL.md`);
        }
        for (const rule of extractOxlintRuleClaims(content)) {
          if (!validRules.has(rule)) throw new Error(`Unknown @kairos/oxlint rule "kairos/${rule}" in skills/${skill}/SKILL.md`);
        }
        for (const claim of extractSubpathSymbolClaims(content)) symbolClaims.push(claim);

        const blocks = extractTsBlocks(skill, content);
        expect(blocks.length).toBeGreaterThan(0);
        for (const b of blocks) allBlocks.push(b);
      }

      // Verify every symbol claimed in Subpath Maps is actually exported by that subpath!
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

      // Write all extracted blocks into a clean temp dir and verify via tsrs, oxlint, AND headless runtime execution!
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

        // 2. Lint EVERY block with the official @kairos/oxlint preset (including sim/ overrides)!
        const oxlintCfgPath = join(tmpDir, ".oxlintrc.json");
        writeFileSync(
          oxlintCfgPath,
          JSON.stringify(createKairosOxlintConfig({ pluginSpecifier: join(REPO_ROOT, "packages/oxlint/src/plugin.ts") }), null, 2),
          "utf8",
        );
        const oxlint = spawnSync(
          tsgoBin,
          ["oxlint", "--type-aware", "--deny-warnings", "-c", oxlintCfgPath, ...writtenFiles.map((f) => join(tmpDir, f))],
          { cwd: REPO_ROOT, encoding: "utf8" },
        );
        if (oxlint.status !== 0) {
          throw new Error(`effect-tsgo oxlint failed on skill code blocks:\n${oxlint.stdout}\n${oxlint.stderr}`);
        }

        // 3. Execute EVERY headless example at runtime inside Bun to prove end-to-end correctness!
        const smokeScript = [
          `import { expect } from "bun:test";`,
          `import { makeInputRouter } from "kairos/client/input";`,
          `import { controllerId } from "kairos/protocol/ids";`,
          `import { denseSlot } from "kairos/sim/columns";`,
          `import { parseAppConfig } from ${JSON.stringify(resolve(PKG_DIR, "src/cli/app.ts"))};`,
          `import { createGameWorld } from "./src/sim/kairos-game-0.ts";`,
          `import appDefault from "./src/client/kairos-game-1.ts";`,
          `import { makeHud } from "./src/client/kairos-client-1.ts";`,
          `import { verifyLookAndSound } from "./src/client/kairos-look-0.ts";`,
          `import { verifyTerrainLook } from "./src/client/kairos-look-1.ts";`,
          `import { model as buildLantern } from "./src/client/kairos-model-0.ts";`,
          `import { model as buildTurret } from "./src/client/kairos-anim-0.ts";`,
          `import { verifyVfxAndAudio } from "./src/client/kairos-vfx-0.ts";`,
          `import { verifySlashVfx } from "./src/client/kairos-vfx-1.ts";`,
          `import { verifyAnimSolvers } from "./src/client/kairos-anim-1.ts";`,
          `import { verify2dHeadless } from "./src/client/kairos-2d-0.ts";`,
          `import { verifyNetHeadless } from "./src/client/kairos-net-0.ts";`,
          `import { verifyLobbyHeadless } from "./src/client/kairos-net-1.ts";`,
          `import { verifySimulation } from "./test/kairos-testing-0.test.ts";`,
          `import { verifyClientHeadless } from "./test/kairos-testing-1.test.ts";`,
          ``,
          `const w = createGameWorld(7);`,
          `w.step();`,
          `expect(w.entityCount).toBe(2);`,
          `const hud = makeHud(w, w.entityAt(denseSlot(0)), makeInputRouter({ controller: controllerId(1) }));`,
          `hud.sync();`,
          `const cfg = parseAppConfig(appDefault);`,
          `expect(cfg.title).toBe("My Kairos Game");`,
          `verifyLookAndSound();`,
          `verifyTerrainLook();`,
          `expect(buildLantern().children.length).toBeGreaterThan(0);`,
          `expect(buildTurret().animations.length).toBe(1);`,
          `verifyVfxAndAudio();`,
          `verifySlashVfx();`,
          `verifyAnimSolvers();`,
          `verify2dHeadless();`,
          `verifyNetHeadless();`,
          `verifyLobbyHeadless();`,
          `await verifySimulation();`,
          `await verifyClientHeadless();`,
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
