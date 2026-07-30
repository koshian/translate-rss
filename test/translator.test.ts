import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Parser from "rss-parser";
import { translateFeeds } from "../src/translator.js";

const fixture = new URL("./fixtures/feed.xml", import.meta.url);

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "translate-rss-"));
  const configFile = path.join(root, "feeds.json");
  const cacheFile = path.join(root, ".cache", "translations.json");
  const publicDir = path.join(root, "public");
  await writeFile(configFile, JSON.stringify([{
    name: "Fixture News",
    url: "https://news.example/feed.xml",
    output: "fixture.xml"
  }]));
  const xml = await readFile(fixture, "utf8");
  const parser = new Parser();
  return {
    root,
    configFile,
    cacheFile,
    publicDir,
    fetchFeed: async () => parser.parseString(xml)
  };
}

test("parses fixture, translates HTML as text, writes parseable RSS, and then hits cache", async () => {
  const env = await setup();
  let calls = 0;
  const translate = async (title: string, description: string) => {
    calls++;
    assert.equal(title, "Company & product launch");
    assert.equal(description, "A new product launched.");
    return { title: "会社が製品を発表", description: "新製品が発表されました。" };
  };
  const options = { ...env, host: "http://unused", model: "mock", translate };
  await translateFeeds(options);
  await translateFeeds(options);
  assert.equal(calls, 1);

  const output = await readFile(path.join(env.publicDir, "fixture.xml"), "utf8");
  const parsed = await new Parser().parseString(output);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0]?.guid, "article-1");
  assert.equal(parsed.items[0]?.link, "https://news.example/articles/1");
  assert.equal(parsed.items[0]?.title, "会社が製品を発表");
  const combined = await new Parser().parseString(
    await readFile(path.join(env.publicDir, "all.xml"), "utf8")
  );
  assert.equal(combined.items[0]?.title, "会社が製品を発表");
  const index = await readFile(path.join(env.publicDir, "index.html"), "utf8");
  assert.match(index, /href="all\.xml"/);
  assert.match(index, /href="fixture\.xml"/);
  assert.match(index, /Fixture News（日本語翻訳）/);
});

test("changed source content causes a cache miss", async () => {
  const env = await setup();
  let calls = 0;
  await translateFeeds({
    ...env,
    host: "http://unused",
    model: "mock",
    translate: async () => {
      calls++;
      return { title: "訳題", description: `訳文${calls}` };
    }
  });
  const parser = new Parser();
  const changed = (await readFile(fixture, "utf8")).replace("new product", "updated product");
  await translateFeeds({
    ...env,
    host: "http://unused",
    model: "mock",
    fetchFeed: async () => parser.parseString(changed),
    translate: async () => {
      calls++;
      return { title: "訳題", description: `訳文${calls}` };
    }
  });
  assert.equal(calls, 2);
});

test("identifies feed-fetch errors separately from translation errors", async () => {
  const fetchEnv = await setup();
  await assert.rejects(
    translateFeeds({
      ...fetchEnv,
      host: "http://unused",
      model: "mock",
      fetchFeed: async () => { throw new Error("timed out"); },
      translate: async () => ({ title: "", description: "" })
    }),
    /\[Fixture News\] RSS fetch\/parse failed.*timed out/
  );

  const translationEnv = await setup();
  await assert.rejects(
    translateFeeds({
      ...translationEnv,
      host: "http://unused",
      model: "mock",
      translate: async () => { throw new Error("operation aborted"); }
    }),
    /\[Fixture News\] Ollama translation failed for item article-1.*operation aborted/
  );
});

test("normalizes object-shaped RSS categories", async () => {
  const env = await setup();
  const source = await env.fetchFeed();
  source.items[0]!.categories = [
    { _: "Privacy", $: { domain: "https://example.test/privacy" } }
  ] as unknown as string[];
  await translateFeeds({
    ...env,
    host: "http://unused",
    model: "mock",
    fetchFeed: async () => source,
    translate: async () => ({ title: "訳題", description: "訳文" })
  });
  const output = await readFile(path.join(env.publicDir, "fixture.xml"), "utf8");
  const parsed = await new Parser().parseString(output);
  assert.deepEqual(parsed.items[0]?.categories, ["Privacy"]);
});

test("checkpoints successful translations before a later item fails", async () => {
  const env = await setup();
  const source = await env.fetchFeed();
  source.items.push({
    ...source.items[0],
    guid: "article-2",
    title: "Second article"
  });
  let calls = 0;
  await assert.rejects(translateFeeds({
    ...env,
    host: "http://unused",
    model: "mock",
    fetchFeed: async () => source,
    translate: async () => {
      calls++;
      if (calls === 2) throw new Error("second item failed");
      return { title: "訳題", description: "訳文" };
    }
  }));
  const cache = JSON.parse(await readFile(env.cacheFile, "utf8")) as Record<string, unknown>;
  assert.equal(Object.keys(cache).length, 1);
});

test("continues with later feeds and reports failures after writing successful outputs", async () => {
  const env = await setup();
  await writeFile(env.configFile, JSON.stringify([
    {
      name: "Broken Feed",
      url: "https://news.example/broken.xml",
      output: "broken.xml"
    },
    {
      name: "Working Feed",
      url: "https://news.example/working.xml",
      output: "working.xml"
    }
  ]));
  await mkdir(env.publicDir, { recursive: true });
  await writeFile(
    path.join(env.publicDir, "broken.xml"),
    await readFile(fixture, "utf8")
  );
  const workingFeed = await env.fetchFeed();
  await assert.rejects(
    translateFeeds({
      ...env,
      host: "http://unused",
      model: "mock",
      fetchFeed: async (url) => {
        if (url.includes("broken")) throw new Error("Unexpected close tag");
        return workingFeed;
      },
      translate: async () => ({ title: "訳題", description: "訳文" })
    }),
    /1 feed\(s\) failed; deployment was not attempted/
  );
  const output = await readFile(path.join(env.publicDir, "working.xml"), "utf8");
  const parsed = await new Parser().parseString(output);
  assert.equal(parsed.items[0]?.title, "訳題");
  const combined = await new Parser().parseString(
    await readFile(path.join(env.publicDir, "all.xml"), "utf8")
  );
  assert.equal(combined.items.length, 2);
  const index = await readFile(path.join(env.publicDir, "index.html"), "utf8");
  assert.match(index, /href="broken\.xml"/);
  assert.match(index, /href="working\.xml"/);
});

test("combined feed sorts all sources newest first and records the source category", async () => {
  const env = await setup();
  await writeFile(env.configFile, JSON.stringify([
    { name: "Older Source", url: "https://older.example/feed", output: "older.xml" },
    { name: "Newer Source", url: "https://newer.example/feed", output: "newer.xml" }
  ]));
  const base = await env.fetchFeed();
  const older = structuredClone(base);
  older.items[0]!.title = "Older article";
  older.items[0]!.guid = "same-guid";
  older.items[0]!.pubDate = "Tue, 28 Jul 2026 03:00:00 GMT";
  older.items[0]!.isoDate = "2026-07-28T03:00:00.000Z";
  const newer = structuredClone(base);
  newer.items[0]!.title = "Newer article";
  newer.items[0]!.guid = "same-guid";
  newer.items[0]!.pubDate = "Wed, 29 Jul 2026 03:00:00 GMT";
  newer.items[0]!.isoDate = "2026-07-29T03:00:00.000Z";

  await translateFeeds({
    ...env,
    host: "http://unused",
    model: "mock",
    fetchFeed: async (url) => url.includes("older") ? older : newer,
    translate: async (title) => ({ title: `訳: ${title}`, description: "訳文" })
  });

  const combined = await new Parser().parseString(
    await readFile(path.join(env.publicDir, "all.xml"), "utf8")
  );
  assert.deepEqual(combined.items.map((item) => item.title), [
    "訳: Newer article",
    "訳: Older article"
  ]);
  assert.ok(combined.items[0]?.categories?.includes("Newer Source"));
  assert.notEqual(combined.items[0]?.guid, combined.items[1]?.guid);
});
