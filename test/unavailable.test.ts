import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";

test("unavailable Ollama exits 0 without changing output or cache", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "translate-rss-unavailable-"));
  await writeFile(path.join(root, "feeds.json"), "[]");
  await writeFile(path.join(root, "sentinel.xml"), "unchanged");
  const cli = path.resolve("src/cli.ts");
  const tsx = import.meta.resolve("tsx");
  const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", tsx, cli, "update"], {
      cwd: root,
      env: {
        ...process.env,
        OLLAMA_HOST: "http://127.0.0.1:1",
        OLLAMA_MODEL: "mock",
        CLOUDFLARE_PAGES_PROJECT: "must-not-deploy"
      }
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, output }));
  });
  assert.equal(result.code, 0);
  assert.match(result.output, /Ollama is unavailable\. Skipping this update\./);
  assert.equal(await readFile(path.join(root, "sentinel.xml"), "utf8"), "unchanged");
  await assert.rejects(readFile(path.join(root, ".cache", "translations.json"), "utf8"));
});
