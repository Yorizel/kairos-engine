import { defineConfig } from "oxlint";
import { createKairosOxlintConfig } from "./packages/oxlint/src/preset.ts";

const base = createKairosOxlintConfig({ pluginSpecifier: "./packages/oxlint/src/plugin.ts" });

export default defineConfig({
  ...base,
  overrides: [
    ...base.overrides.filter((o) => !o.files.includes("**/src/client/**/*.ts")),
    {
      files: ["**/packages/kairos/src/net/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: ["three", "pixi.js", "vite", "fs", "path", "os", "crypto"],
            patterns: ["node:*", "three/*", "pixi.js/*", "../client/*", "../client-2d/*", "../cli/*", "kairos/client/*", "kairos/client-2d/*", "kairos/cli/*"],
          },
        ],
        "kairos/no-nondeterministic-sim": "error",
      },
    },
    {
      files: ["**/packages/kairos/src/net/lan.ts", "**/packages/kairos/src/net/do.ts"],
      rules: {
        "kairos/no-nondeterministic-sim": "off",
      },
    },
    {
      files: ["**/packages/kairos/src/testing/motion.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: ["three", "pixi.js"],
            patterns: ["three/*", "pixi.js/*", "../client/*", "../client-2d/*", "kairos/client/*", "kairos/client-2d/*"],
          },
        ],
      },
    },
    {
      files: ["**/packages/kairos/src/**/*.ts"],
      rules: {
        "kairos/no-domain-jargon": "error",
      },
    },
  ],
});
