import { describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defineApp } from "kairos/cli/app";
import { buildWebTarget, DEV_OPTIMIZE_DEPS, startWebDev } from "../src/cli/web.ts";

const MAIN_PATH = resolve(import.meta.dir, "../src/cli/main.ts");

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR ?? join(homedir(), ".cache/ci-tmp/kairos-engine");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = makeTempDir(prefix);
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function runMain(args: ReadonlyArray<string>, cwd?: string): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  const proc = Bun.spawnSync([MAIN_PATH, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    ...(cwd === undefined ? {} : { cwd }),
  });
  return {
    exitCode: proc.exitCode ?? -1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function assertCleanError(res: { readonly exitCode: number; readonly stderr: string }, message: string): void {
  expect(res.exitCode).toBe(1);
  expect(res.stderr).toContain(message);
  expect(res.stderr).not.toMatch(/^\s+at /mu);
}

async function readStdoutUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  marker: string,
  deadlineMs: number,
  decoder = new TextDecoder(),
  acc = "",
): Promise<string> {
  if (acc.includes(marker)) return acc;
  if (Date.now() > deadlineMs) throw new Error(`Timed out waiting for "${marker}"; stdout=${acc}`);
  const chunk = await reader.read();
  if (chunk.done) return acc;
  const next = acc + decoder.decode(chunk.value, { stream: true });
  return readStdoutUntil(reader, marker, deadlineMs, decoder, next);
}

describe("kairos/cli/app", () => {
  test("defineApp validates config via Schema and rejects unsafe paths", () => {
    const app = defineApp({ title: "Sandbox", entry: "./src/main.ts" });
    expect(app).toEqual({ title: "Sandbox", entry: "src/main.ts", lang: "en", outDir: "dist", port: 5173 });
    expect("targets" in app).toBe(false);
    expect(DEV_OPTIMIZE_DEPS.include).toEqual([
      "three/webgpu",
      "three/tsl",
      "three/addons/tsl/display/BloomNode.js",
      "three/addons/tsl/display/FXAANode.js",
      "three/addons/utils/SkeletonUtils.js",
    ]);

    const custom = defineApp({ title: "  Custom  ", entry: "src/app.ts", lang: "pt-BR", outDir: "./build/out/", port: 4100 });
    expect(custom).toEqual({ title: "Custom", entry: "src/app.ts", lang: "pt-BR", outDir: "build/out", port: 4100 });

    expect(() => defineApp({ title: "   ", entry: "src/main.ts" })).toThrow(RangeError);
    expect(() => defineApp({ title: "Bad", entry: "//evil.com/x.js" })).toThrow(RangeError);
    expect(() => defineApp({ title: "Bad", entry: "../escape.ts" })).toThrow(RangeError);
    expect(() => defineApp({ title: "Bad", entry: "src/main.ts", outDir: ".." })).toThrow(RangeError);
    expect(() => defineApp({ title: "Bad", entry: "src/main.ts", outDir: "." })).toThrow(RangeError);
    expect(() => defineApp({ title: "Bad", entry: "src/main.ts", outDir: "././." })).toThrow(RangeError);
    expect(() => defineApp({ title: "Bad", entry: "src/main.ts", port: 0 })).toThrow();
    expect(() => defineApp({ title: "Bad", entry: "src/main.ts", port: 70000 })).toThrow();
  });
});

describe("kairos/cli/web", () => {
  test("builds web target with .kairos-build marker, rebuilds safely, and never touches user source files", async () => {
    await withTempDir("kairos-web-build-", async (dir) => {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/main.ts"), "export const boot = 1; console.log(boot);\n", "utf8");

      const cfg = defineApp({ title: "Test App", entry: "src/main.ts", lang: "pt-BR" });
      const outDir = await buildWebTarget(dir, cfg);
      expect(existsSync(join(outDir, "index.html"))).toBe(true);
      expect(existsSync(join(outDir, ".kairos-build"))).toBe(true);
      expect(existsSync(join(dir, "index.html"))).toBe(false);
      const html = readFileSync(join(outDir, "index.html"), "utf8");
      expect(html).toContain("<title>Test App</title>");
      expect(html).toContain('<html lang="pt-BR">');
      expect(html).toContain('<link rel="icon" href="data:," />');
      expect(html).toContain(":where(#app){");
      expect(html).toContain("pointer-events:none");
      expect(html).toContain("body{isolation:isolate}");
      expect(html).toContain("z-index:-1");

      // Second build is allowed by the marker, drops stale output and keeps copying public/
      writeFileSync(join(outDir, "stale.txt"), "old", "utf8");
      mkdirSync(join(dir, "public"), { recursive: true });
      writeFileSync(join(dir, "public/model.glb"), "glb", "utf8");
      const outDir2 = await buildWebTarget(dir, cfg);
      expect(outDir2).toBe(outDir);
      expect(existsSync(join(outDir2, ".kairos-build"))).toBe(true);
      expect(existsSync(join(outDir2, "stale.txt"))).toBe(false);
      expect(existsSync(join(outDir2, "model.glb"))).toBe(true);

      // Existing empty directory is also allowed
      const emptyCfg = defineApp({ title: "Empty Out", entry: "src/main.ts", outDir: "empty-dist" });
      mkdirSync(join(dir, "empty-dist/web"), { recursive: true });
      const emptyOut = await buildWebTarget(dir, emptyCfg);
      expect(existsSync(join(emptyOut, ".kairos-build"))).toBe(true);
    });
  });

  test("rejects unsafe outDir paths, non-empty unmarked directories, and escaping/aliasing symlinks without touching files", async () => {
    await withTempDir("kairos-web-safe-", async (dir) => {
      await withTempDir("kairos-outside-", async (outsideDir) => {
        mkdirSync(join(dir, "src/sub"), { recursive: true });
        writeFileSync(join(dir, "src/sub/main.ts"), "export const ok = 1;\n", "utf8");
        writeFileSync(join(outsideDir, "precious.txt"), "keep-me", "utf8");

        // Reject outDir that contains entry, is ancestor of entryDir, or is inside entryDir
        await Promise.all(
          ["src", "src/sub", "src/sub/nested"].map((badOut) =>
            expect(
              buildWebTarget(dir, { title: "Bad", entry: "src/sub/main.ts", lang: "en", outDir: badOut, port: 5173 }),
            ).rejects.toThrow(RangeError),
          ),
        );
        expect(existsSync(join(dir, "src/sub/main.ts"))).toBe(true);

        // Refuse to empty non-empty outDir without .kairos-build marker and leave user files untouched
        const unmarked = join(dir, "user-out/web");
        mkdirSync(unmarked, { recursive: true });
        writeFileSync(join(unmarked, "notes.txt"), "do-not-delete", "utf8");
        await expect(
          buildWebTarget(dir, defineApp({ title: "Unmarked", entry: "src/sub/main.ts", outDir: "user-out" })),
        ).rejects.toThrow(RangeError);
        expect(readFileSync(join(unmarked, "notes.txt"), "utf8")).toBe("do-not-delete");

        // Reject symlink escaping project root (both outDir and outDir/web)
        symlinkSync(outsideDir, join(dir, "escaped-dist"));
        await expect(
          buildWebTarget(dir, defineApp({ title: "Escaped", entry: "src/sub/main.ts", outDir: "escaped-dist" })),
        ).rejects.toThrow(RangeError);

        mkdirSync(join(dir, "escaped-leaf"), { recursive: true });
        symlinkSync(outsideDir, join(dir, "escaped-leaf/web"));
        await expect(
          buildWebTarget(dir, defineApp({ title: "EscapedLeaf", entry: "src/sub/main.ts", outDir: "escaped-leaf" })),
        ).rejects.toThrow(RangeError);
        expect(readFileSync(join(outsideDir, "precious.txt"), "utf8")).toBe("keep-me");

        // Reject symlink aliasing entry source directory
        symlinkSync(join(dir, "src"), join(dir, "src-link"));
        await expect(
          buildWebTarget(dir, defineApp({ title: "SrcLink", entry: "src/sub/main.ts", outDir: "src-link" })),
        ).rejects.toThrow(RangeError);
        expect(existsSync(join(dir, "src/sub/main.ts"))).toBe(true);

        // Reject broken/dangling symlink
        symlinkSync(join(outsideDir, "does-not-exist"), join(dir, "dangling-dist"));
        await expect(
          buildWebTarget(dir, defineApp({ title: "Dangling", entry: "src/sub/main.ts", outDir: "dangling-dist" })),
        ).rejects.toThrow(RangeError);
        expect(existsSync(join(outsideDir, "does-not-exist"))).toBe(false);

        mkdirSync(join(dir, "dangling-leaf"));
        const leaf = join(dir, "dangling-leaf/web");
        symlinkSync(join(outsideDir, "does-not-exist"), leaf);
        // An output inside public/ would copy itself forever; "..x" is a normal folder name, not a parent step.
        mkdirSync(join(dir, "public"));
        writeFileSync(join(dir, "public/a.txt"), "a", "utf8");
        // A marker that is a directory is not ours, and an output that is a file cannot be emptied.
        mkdirSync(join(dir, "fake/web/.kairos-build"), { recursive: true });
        mkdirSync(join(dir, "file-out"));
        writeFileSync(join(dir, "file-out/web"), "mine", "utf8");
        await Promise.all(
          ["dangling-leaf", "public", "public/out", "src/sub/..evil", "fake", "file-out"].map((outDir) =>
            expect(buildWebTarget(dir, defineApp({ title: "Bad", entry: "src/sub/main.ts", outDir }))).rejects.toThrow(RangeError),
          ),
        );
        expect(lstatSync(leaf).isSymbolicLink()).toBe(true);
        expect(readdirSync(join(dir, "public"))).toEqual(["a.txt"]);
        expect(readFileSync(join(dir, "file-out/web"), "utf8")).toBe("mine");
        const dotted = await buildWebTarget(dir, defineApp({ title: "Dots", entry: "src/sub/main.ts", outDir: "..build" }));
        expect(existsSync(join(dotted, "a.txt"))).toBe(true);
      });
    });
  });

  test("a dev server that cannot listen closes itself and lets the process exit", async () => {
    await withTempDir("kairos-listen-", async (dir) => {
      const script = `import { startWebDev } from ${JSON.stringify(resolve(import.meta.dir, "../src/cli/web.ts"))};
        await startWebDev(${JSON.stringify(dir)}, { title: "T", entry: "main.ts", outDir: "dist", port: 70000 }).catch((e) => console.log("caught", e.code));`;
      const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
      expect(await proc.exited).toBe(0);
      expect(await new Response(proc.stdout).text()).toContain("caught");
    });
  });

  test("a failed build keeps the last good output and never blocks the next build", async () => {
    await withTempDir("kairos-failed-build-", async (dir) => {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/main.ts"), 'import "./does-not-exist.ts";\n', "utf8");
      const cfg = defineApp({ title: "Retry App", entry: "src/main.ts" });

      await expect(buildWebTarget(dir, cfg)).rejects.toThrow();
      expect(existsSync(join(dir, "dist/web/.kairos-build"))).toBe(false);

      // Fix the entry and rebuild immediately -> must succeed!
      writeFileSync(join(dir, "src/main.ts"), "export const recovered = 42; console.log(recovered);\n", "utf8");
      const outDir = await buildWebTarget(dir, cfg);
      expect(existsSync(join(outDir, "index.html"))).toBe(true);
      expect(existsSync(join(outDir, ".kairos-build"))).toBe(true);

      // A failed rebuild leaves the last good output intact
      writeFileSync(join(dir, "src/main.ts"), 'import "./broken-again.ts";\n', "utf8");
      await expect(buildWebTarget(dir, cfg)).rejects.toThrow();
      expect(existsSync(join(outDir, "index.html"))).toBe(true);

      writeFileSync(join(dir, "src/main.ts"), "export const recoveredTwice = 99; console.log(recoveredTwice);\n", "utf8");
      const outDir2 = await buildWebTarget(dir, cfg);
      expect(existsSync(join(outDir2, "index.html"))).toBe(true);
      expect(existsSync(join(outDir2, ".kairos-build"))).toBe(true);
    });
  });

  test("dedupes both three and effect in both buildWebTarget and startWebDev", async () => {
    await withTempDir("kairos-dedupe-", async (dir) => {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "node_modules/three"), { recursive: true });
      mkdirSync(join(dir, "node_modules/effect"), { recursive: true });
      mkdirSync(join(dir, "node_modules/dep/node_modules/three"), { recursive: true });
      mkdirSync(join(dir, "node_modules/dep/node_modules/effect"), { recursive: true });

      writeFileSync(join(dir, "node_modules/three/package.json"), '{"name":"three","type":"module","main":"index.js"}');
      writeFileSync(join(dir, "node_modules/three/index.js"), 'export const threeOrigin = "ROOT_THREE_TOKEN";\n');
      writeFileSync(join(dir, "node_modules/effect/package.json"), '{"name":"effect","type":"module","main":"index.js"}');
      writeFileSync(join(dir, "node_modules/effect/index.js"), 'export const effectOrigin = "ROOT_EFFECT_TOKEN";\n');

      writeFileSync(
        join(dir, "node_modules/dep/package.json"),
        '{"name":"dep","type":"module","main":"index.js"}',
      );
      writeFileSync(
        join(dir, "node_modules/dep/index.js"),
        'import { threeOrigin } from "three"; import { effectOrigin } from "effect"; export const depPair = [threeOrigin, effectOrigin];\n',
      );
      writeFileSync(
        join(dir, "node_modules/dep/node_modules/three/package.json"),
        '{"name":"three","type":"module","main":"index.js"}',
      );
      writeFileSync(
        join(dir, "node_modules/dep/node_modules/three/index.js"),
        'export const threeOrigin = "NESTED_THREE_TOKEN";\n',
      );
      writeFileSync(
        join(dir, "node_modules/dep/node_modules/effect/package.json"),
        '{"name":"effect","type":"module","main":"index.js"}',
      );
      writeFileSync(
        join(dir, "node_modules/dep/node_modules/effect/index.js"),
        'export const effectOrigin = "NESTED_EFFECT_TOKEN";\n',
      );

      writeFileSync(
        join(dir, "src/main.ts"),
        'import { threeOrigin } from "three"; import { effectOrigin } from "effect"; import { depPair } from "dep"; console.log(threeOrigin, effectOrigin, depPair);\n',
      );

      const cfg = defineApp({ title: "Dedupe App", entry: "src/main.ts" });
      const outDir = await buildWebTarget(dir, cfg);
      const assetsDir = join(outDir, "assets");
      const jsFiles = readdirSync(assetsDir).filter((f) => f.endsWith(".js"));
      expect(jsFiles.length).toBeGreaterThan(0);
      const bundle = jsFiles.map((f) => readFileSync(join(assetsDir, f), "utf8")).join("\n");
      expect(bundle).toContain("ROOT_THREE_TOKEN");
      expect(bundle).toContain("ROOT_EFFECT_TOKEN");
      expect(bundle).not.toContain("NESTED_THREE_TOKEN");
      expect(bundle).not.toContain("NESTED_EFFECT_TOKEN");

      // Also verify dev server serves virtual HTML and dedupes both three & effect!
      const devCfg = defineApp({ title: "Dedupe Dev", entry: "src/main.ts", port: 5491 });
      const server = await startWebDev(dir, devCfg);
      try {
        const htmlRes = await fetch(server.url);
        expect(htmlRes.status).toBe(200);
        const htmlText = await htmlRes.text();
        expect(htmlText).toContain("<title>Dedupe Dev</title>");
        expect(htmlText).toContain('<script type="module" src="/src/main.ts"></script>');

        const depRes = await fetch(new URL("/node_modules/dep/index.js", server.url));
        expect(depRes.status).toBe(200);
        const depJs = await depRes.text();
        expect(depJs).not.toContain("dep/node_modules/three");
        expect(depJs).not.toContain("dep/node_modules/effect");
      } finally {
        await server.close();
      }
    });
  });
});

describe("kairos/cli/main", () => {
  test("stays importable without running, preserves shebang and executable bit, and handles --help/-h", async () => {
    const mod = await import("../src/cli/main.ts");
    expect(mod).toBeDefined();

    const firstLine = readFileSync(MAIN_PATH, "utf8").split("\n")[0];
    expect(firstLine).toBe("#!/usr/bin/env bun");
    expect((statSync(MAIN_PATH).mode & 0o111) !== 0).toBe(true);

    for (const [args, usage] of [
      [["--help"], "kairos <subcommand> [flags]"],
      [["-h"], "kairos <subcommand> [flags]"],
      [["dev", "--help"], "kairos dev [flags]"],
      [["build", "-h"], "kairos build [flags]"],
    ] satisfies ReadonlyArray<readonly [string[], string]>) {
      const res = runMain(args);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain(usage);
      expect(res.stderr).toBe("");
    }
  });

  test("emits clean errors on stderr with exit code 1 and no raw stack for usage/config errors", async () => {
    assertCleanError(runMain(["unknown"]), 'Unknown subcommand "unknown"');
    assertCleanError(runMain(["build", "--target", "native"]), "Invalid value for flag --target");
    assertCleanError(runMain(["dev", "--port", "99999"]), "between 1 and 65535");

    await withTempDir("kairos-cli-errors-", async (dir) => {
      // Missing kairos.config.ts
      assertCleanError(runMain(["build", "--root", dir]), "Missing ");

      // Invalid default export (plain object failing Schema)
      writeFileSync(join(dir, "kairos.config.ts"), "export default { title: '', entry: 123 };\n", "utf8");
      assertCleanError(runMain(["build", "--root", dir]), "Invalid kairos.config.ts: ");

      // Missing default export
      writeFileSync(join(dir, "kairos.config.ts"), "export const nope = 1;\n", "utf8");
      assertCleanError(runMain(["build", "--root", dir]), "Invalid kairos.config.ts: ");
    });
  });

  test("runs build --target web and dev with graceful SIGINT shutdown via the real CLI binary", async () => {
    await withTempDir("kairos-cli-e2e-", async (dir) => {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/main.ts"), "export const ok = 1; console.log(ok);\n", "utf8");
      writeFileSync(
        join(dir, "kairos.config.ts"),
        'export default { title: "CLI E2E", entry: "src/main.ts" };\n',
        "utf8",
      );

      const buildRes = runMain(["build", "--target", "web", "--root", dir]);
      expect(buildRes.exitCode).toBe(0);
      expect(buildRes.stdout).toContain("[kairos] built web target ->");
      expect(existsSync(join(dir, "dist/web/index.html"))).toBe(true);
      expect(existsSync(join(dir, "dist/web/.kairos-build"))).toBe(true);

      // Start `kairos dev`, wait for ready line, then send SIGINT: the server scope closes and the exit code is the conventional 130
      const proc = Bun.spawn([MAIN_PATH, "dev", "--root", dir, "--port", "5492"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        const reader = proc.stdout.getReader();
        const output = await readStdoutUntil(reader, "[kairos] dev running at", Date.now() + 10_000);
        reader.releaseLock();
        expect(output).toContain("[kairos] dev running at");

        proc.kill("SIGINT");
        const exitCode = await proc.exited;
        expect(exitCode).toBe(130);
        expect(() => Bun.serve({ port: 5492, fetch: () => new Response() }).stop(true)).not.toThrow();
      } finally {
        if (proc.exitCode === null) proc.kill("SIGKILL");
      }
    });
  });
});
