// kairos/cli/app — Schema-validated kairos.config.ts contract (`defineApp`) for web target.

import { Schema } from "effect";

const KairosAppConfigSchema = Schema.Struct({
  title: Schema.NonEmptyString,
  entry: Schema.NonEmptyString,
  lang: Schema.optional(Schema.NonEmptyString),
  outDir: Schema.optional(Schema.NonEmptyString),
  port: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
});

export type KairosAppInput = typeof KairosAppConfigSchema.Encoded;

export interface ResolvedAppConfig {
  readonly title: string;
  readonly entry: string;
  readonly lang: string;
  readonly outDir: string;
  readonly port: number;
}

const decodeAppConfig = Schema.decodeUnknownSync(KairosAppConfigSchema);

function normalizeSafeRelPath(raw: string, label: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("/") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed)
  ) {
    throw new RangeError(`Unsafe ${label} path: "${raw}"`);
  }
  const parts: string[] = [];
  for (const seg of trimmed.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") throw new RangeError(`Unsafe ${label} path: "${raw}"`);
    parts.push(seg);
  }
  if (parts.length === 0) throw new RangeError(`Unsafe ${label} path: "${raw}"`);
  return parts.join("/");
}

export function parseAppConfig(config: unknown): ResolvedAppConfig {
  const parsed = decodeAppConfig(config);
  const title = parsed.title.trim();
  if (title.length === 0) throw new RangeError("KairosAppConfig title must not be empty");
  const entry = normalizeSafeRelPath(parsed.entry, "entry");
  if (/[?#]/u.test(entry)) throw new RangeError(`entry is served as a URL and cannot contain "?" or "#": "${entry}"`);
  const outDir = normalizeSafeRelPath(parsed.outDir ?? "dist", "outDir");
  const lang = (parsed.lang ?? "en").trim();
  if (lang.length === 0) throw new RangeError("KairosAppConfig lang must not be empty");
  return {
    title,
    entry,
    lang,
    outDir,
    port: parsed.port ?? 5173,
  };
}

export function defineApp(config: KairosAppInput): ResolvedAppConfig {
  return parseAppConfig(config);
}
