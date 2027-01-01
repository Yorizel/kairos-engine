// Internal unified CLI entry module loader (deduplicated across preview, doctor, shot, bench, audio & config).

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate } from "effect";

export async function loadEntryModule(filePath: string, errorMessage: string): Promise<Record<string, unknown>> {
  const loaded: unknown = await import(pathToFileURL(resolve(filePath)).href);
  if (!Predicate.isObject(loaded)) throw new RangeError(errorMessage);
  return { ...loaded };
}
