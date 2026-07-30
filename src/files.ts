import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FeedConfig, TranslationCache } from "./types.js";

export async function readFeedConfig(file = "feeds.json"): Promise<FeedConfig[]> {
  const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${file} must contain a non-empty array`);
  }
  return parsed.map((value, index) => {
    if (
      typeof value !== "object" ||
      value === null ||
      !("name" in value) ||
      !("url" in value) ||
      !("output" in value) ||
      typeof value.name !== "string" ||
      typeof value.url !== "string" ||
      typeof value.output !== "string"
    ) {
      throw new Error(`Invalid feed configuration at index ${index}`);
    }
    if (path.basename(value.output) !== value.output || !value.output.endsWith(".xml")) {
      throw new Error(`Feed output must be a plain .xml filename: ${value.output}`);
    }
    return { name: value.name, url: value.url, output: value.output };
  });
}

export async function readCache(file: string): Promise<TranslationCache> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as TranslationCache;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export async function atomicWrite(file: string, contents: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  await writeFile(temporary, contents, "utf8");
  await rename(temporary, file);
}
