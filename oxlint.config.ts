import { defineConfig } from "oxlint";
import { createKairosOxlintConfig } from "./packages/oxlint/src/preset.ts";

const base = createKairosOxlintConfig({ pluginSpecifier: "./packages/oxlint/src/plugin.ts" });

export default defineConfig({
  ...base,
  overrides: [
    ...base.overrides.filter((o) => !o.files.includes("**/src/client/**/*.ts")),
    {
      files: ["**/packages/kairos/src/**/*.ts"],
      rules: {
        "kairos/no-domain-jargon": "error",
      },
    },
  ],
});
