import "dotenv/config";
import { spawn } from "node:child_process";
import { isOllamaAvailable } from "./ollama.js";
import { translateFeeds } from "./translator.js";

const command = process.argv[2];
const host = process.env.OLLAMA_HOST || "http://localhost:11434";
const model = process.env.OLLAMA_MODEL || "";

function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

async function preflightAndTranslate(): Promise<{
  ollamaAvailable: boolean;
  failedFeeds: number;
}> {
  console.log("Checking Ollama availability...");
  if (!await isOllamaAvailable(host)) {
    console.log("Ollama is unavailable. Skipping this update.");
    return { ollamaAvailable: false, failedFeeds: 0 };
  }
  const result = await translateFeeds({
    host,
    model,
    fetchTimeoutMs: positiveInteger("RSS_FETCH_TIMEOUT_MS", 60_000),
    translationTimeoutMs: positiveInteger("OLLAMA_TRANSLATION_TIMEOUT_MS", 120_000),
    maxItemsPerFeed: positiveInteger("MAX_ITEMS_PER_FEED", 50)
  });
  return { ollamaAvailable: true, failedFeeds: result.failedFeeds };
}

async function deploy(): Promise<void> {
  const project = process.env.CLOUDFLARE_PAGES_PROJECT;
  if (!project) throw new Error("CLOUDFLARE_PAGES_PROJECT is required");
  if (!process.env.CLOUDFLARE_ACCOUNT_ID) throw new Error("CLOUDFLARE_ACCOUNT_ID is required");
  if (!process.env.CLOUDFLARE_API_TOKEN) throw new Error("CLOUDFLARE_API_TOKEN is required");
  console.log("Starting Cloudflare Pages deployment...");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.platform === "win32" ? "npx.cmd" : "npx",
      ["wrangler", "pages", "deploy", "public", `--project-name=${project}`],
      { stdio: "inherit", env: process.env }
    );
    child.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`Wrangler exited with code ${code}`)));
  });
  console.log("Deployment completed.");
}

async function main(): Promise<void> {
  if (command === "translate") {
    const result = await preflightAndTranslate();
    if (result.failedFeeds > 0) process.exitCode = 1;
  } else if (command === "deploy") {
    await deploy();
  } else if (command === "update") {
    const result = await preflightAndTranslate();
    if (result.ollamaAvailable) {
      if (result.failedFeeds > 0) {
        console.warn("Some feeds failed, but aggregates are valid. Continuing deployment.");
      }
      await deploy();
    }
  } else {
    throw new Error("Usage: npm run translate | npm run deploy | npm run update");
  }
}

main().catch((error: unknown) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
