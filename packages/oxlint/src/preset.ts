// @kairos/oxlint/preset — Shareable Oxlint preset factory for Kairos Engine & consumer games (Full-ECS strict + 10-entrypoint isolation!).

export type OxlintRuleSeverity = "off" | "warn" | "error";
export type OxlintRuleEntry = OxlintRuleSeverity | [OxlintRuleSeverity, ...unknown[]];
export type OxlintBuiltinPlugin = "eslint" | "typescript" | "unicorn" | "oxc" | "import" | "promise";

export interface KairosOxlintOverride {
  files: string[];
  rules: Record<string, OxlintRuleEntry>;
}

export interface KairosOxlintConfig {
  plugins: OxlintBuiltinPlugin[];
  jsPlugins: Array<{ name: string; specifier: string }>;
  categories: Record<"correctness" | "suspicious" | "perf", OxlintRuleSeverity>;
  ignorePatterns: string[];
  rules: Record<string, OxlintRuleEntry>;
  overrides: KairosOxlintOverride[];
}

export interface KairosOxlintPresetOptions {
  readonly pluginSpecifier?: string;
  readonly strict?: boolean;
  /** Additional client/screen glob patterns checked by `kairos/no-client-world-write` (additive to `src/client/**`, `src/client-2d/**`, `src/screen(s)/**`). */
  readonly clientFiles?: ReadonlyArray<string>;
  /** Opt-in thin-client enforcement: forbids importing `plugins/*` inside client/screen files. */
  readonly restrictClientPlugins?: boolean;
}

const NON_SIM_KAIROS_ENTRIES = [
  "kairos/net",
  "kairos/client",
  "kairos/sound",
  "kairos/three",
  "kairos/pixi",
  "kairos/app",
  "kairos/testing",
  "kairos/testing/three",
  "kairos/testing/pixi",
];

export function createKairosOxlintConfig(options: KairosOxlintPresetOptions = {}): KairosOxlintConfig {
  const pluginSpecifier = options.pluginSpecifier ?? "@kairos/oxlint/plugin";
  const strictRules: Record<string, OxlintRuleEntry> = options.strict === true
    ? {
        "kairos/no-window-index": "error",
        "kairos/no-cue-branch": "error",
      }
    : {};

  return {
    plugins: ["eslint", "typescript", "unicorn", "oxc", "import", "promise"],
    jsPlugins: [{ name: "kairos", specifier: pluginSpecifier }],
    categories: { correctness: "error", suspicious: "error", perf: "error" },
    ignorePatterns: ["node_modules", "dist"],
    rules: {
      "typescript/consistent-type-assertions": ["error", { assertionStyle: "never" }],
      "typescript/no-non-null-assertion": "error",
      "typescript/no-explicit-any": "error",
      "typescript/switch-exhaustiveness-check": "error",
      "typescript/consistent-type-imports": ["error", { prefer: "type-imports" }],
      "typescript/no-unnecessary-condition": "error",
      "typescript/require-array-sort-compare": "error",
      "typescript/consistent-return": "off",
      "no-underscore-dangle": ["error", { allow: ["_tag"] }],
      "unicorn/no-new-array": "off",
      "import/no-cycle": ["error", { ignoreTypes: false }],
      "oxc/no-barrel-file": "error",
      "oxc/no-map-spread": "error",
      "oxc/no-accumulating-spread": "error",
      "max-params": ["error", 5],
      "max-lines": ["error", { max: 800, skipBlankLines: true, skipComments: true }],
      "max-depth": ["error", 3],
      complexity: ["error", 15],
      "no-var": "error",
      "prefer-const": "error",
      "kairos/no-string-column": "error",
      "kairos/no-discarded-lease": "error",
      "kairos/no-trivial-wrapper": "error",
      "kairos/system-top-level": "error",
      "kairos/no-alloc-in-system": "error",
      ...strictRules,
    },
    overrides: [
      {
        files: ["**/src/protocol/**/*.ts"],
        rules: {
          "no-console": "error",
          "no-restricted-imports": [
            "error",
            {
              paths: ["three", "pixi.js", "vite", "fs", "path", "os", "crypto", "kairos/sim", ...NON_SIM_KAIROS_ENTRIES],
              patterns: [
                "node:*", "three/*", "pixi.js/*",
                "../sim/*", "../net/*", "../client/*", "../client-2d/*", "../cli/*",
              ],
            },
          ],
          "kairos/no-nondeterministic-sim": "error",
        },
      },
      {
        files: ["**/src/sim/**/*.ts", "**/src/plugins/**/*.ts"],
        rules: {
          "no-console": "error",
          "no-restricted-imports": [
            "error",
            {
              paths: ["three", "pixi.js", "vite", "fs", "path", "os", "crypto", ...NON_SIM_KAIROS_ENTRIES],
              patterns: [
                "node:*", "three/*", "pixi.js/*",
                "../net/*", "../client/*", "../client-2d/*", "../cli/*",
              ],
            },
          ],
          "kairos/no-nondeterministic-sim": "error",
          "kairos/no-module-state-in-sim": "error",
          "kairos/no-nonfinite-in-sim": "error",
          "kairos/no-effect-in-hot-loop": "error",
          "kairos/no-content-id-in-system": "error",
        },
      },
      {
        files: ["**/src/data/**/*.ts", "**/src/content/**/*.ts"],
        rules: {
          "kairos/data-is-declarative": "error",
        },
      },
      {
        files: [
          "**/src/client/**/*.{ts,tsx}",
          "**/src/client-2d/**/*.{ts,tsx}",
          "**/src/screen/**/*.{ts,tsx}",
          "**/src/screens/**/*.{ts,tsx}",
          ...(options.clientFiles ?? []),
        ],
        rules: {
          "typescript/no-unsafe-class-instance-assignment": "off",
          "kairos/no-client-world-write": "error",
          ...(options.restrictClientPlugins === true
            ? { "no-restricted-imports": ["error", { patterns: ["**/plugins", "**/plugins/**"] }] }
            : {}),
        },
      },
      {
        files: ["**/*.test.{ts,tsx}"],
        rules: {
          "max-lines": "off",
          "max-depth": "off",
          complexity: "off",
          "kairos/system-top-level": "off",
          "kairos/no-alloc-in-system": "off",
          "kairos/no-discarded-lease": "off",
          "kairos/no-cue-branch": "off",
          "kairos/no-client-world-write": "off",
        },
      },
    ],
  };
}
