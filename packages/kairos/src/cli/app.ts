// kairos/cli/app — Schema-validated kairos.config.ts contract (`defineApp`) for web target.

import { Schema } from "effect";
import { lit } from "../protocol/ids.ts";

export const BUILD_TARGETS = lit(["web"]);
export type BuildTarget = (typeof BUILD_TARGETS)[number];

export const KairosAppConfigSchema = Schema.Struct({
  title: Schema.NonEmptyString,
  entry: Schema.NonEmptyString,
  outDir: Schema.optional(Schema.NonEmptyString),
  port: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  targets: Schema.optional(Schema.Array(Schema.Literals(BUILD_TARGETS))),
});

export type KairosAppConfig = typeof KairosAppConfigSchema.Type;

export interface ResolvedAppConfig {
  readonly title: string;
  readonly entry: string;
  readonly outDir: string;
  readonly port: number;
  readonly targets: ReadonlyArray<BuildTarget>;
}

const decodeAppConfig = Schema.decodeUnknownSync(KairosAppConfigSchema);

function normalizeSafeRelPath(raw: string, label: string): string {
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
  if (
    cleaned.length === 0 ||
    cleaned.startsWith("/") ||
    cleaned.includes("..") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(cleaned)
  ) {
    throw new RangeError(`Unsafe ${label} path: "${raw}"`);
  }
  return cleaned;
}

export function defineApp(config: unknown): ResolvedAppConfig {
  const parsed = decodeAppConfig(config);
  const entry = normalizeSafeRelPath(parsed.entry, "entry");
  const outDir = normalizeSafeRelPath(parsed.outDir ?? "dist", "outDir");
  const targets = parsed.targets ?? lit(["web"]);
  if (targets.length === 0) throw new RangeError("KairosAppConfig requires at least one build target");
  return {
    title: parsed.title.trim(),
    entry,
    outDir,
    port: parsed.port ?? 5173,
    targets,
  };
}
