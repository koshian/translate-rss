import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Feed } from "feed";
import Parser from "rss-parser";
import { atomicWrite, readCache, readFeedConfig } from "./files.js";
import { translate as ollamaTranslate } from "./ollama.js";
import type { CacheEntry, FeedConfig, Translation, TranslationCache } from "./types.js";

type ParsedItem = Parser.Item & {
  id?: string;
  summary?: string;
  author?: string;
  creator?: string;
  categories?: string[];
  enclosure?: { url?: string; type?: string; length?: string | number };
};

type ParsedFeed = Parser.Output<ParsedItem> & {
  copyright?: string;
};

interface TranslatedItem {
  original: ParsedItem;
  itemId: string;
  translated: Translation;
  publishedDate?: Date;
}

interface CombinedItem extends TranslatedItem {
  sourceId: string;
  sourceName: string;
  siteLink: string;
}

export interface TranslateOptions {
  configFile?: string;
  cacheFile?: string;
  publicDir?: string;
  host: string;
  model: string;
  fetchTimeoutMs?: number;
  translationTimeoutMs?: number;
  maxItemsPerFeed?: number;
  fetchFeed?: (url: string) => Promise<ParsedFeed>;
  translate?: (title: string, description: string) => Promise<Translation>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shortLabel(value: string): string {
  return value.length > 80 ? `${value.slice(0, 77)}...` : value;
}

function categoryName(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (
    typeof value === "object" &&
    value !== null &&
    "_" in value &&
    typeof value._ === "string"
  ) {
    return value._.trim() || undefined;
  }
  return undefined;
}

function textValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join(" ");
  if (typeof value === "object" && value !== null) {
    if ("_" in value) return textValue(value._);
    return Object.entries(value)
      .filter(([key]) => key !== "$")
      .map(([, child]) => textValue(child))
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

function plainText(value: unknown): string {
  return textValue(value)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function stableId(item: ParsedItem): string {
  const value = item.guid || item.id || item.link;
  if (value) return value;
  return createHash("sha256")
    .update(`${item.title ?? ""}\n${item.pubDate ?? item.isoDate ?? ""}`)
    .digest("hex");
}

function cacheKey(sourceId: string, itemId: string): string {
  return createHash("sha256").update(`${sourceId}\0${itemId}`).digest("hex");
}

function rssDate(item: ParsedItem): Date | undefined {
  const raw = item.isoDate || item.pubDate;
  if (!raw) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.valueOf()) ? undefined : date;
}

function safePublishedDate(
  item: ParsedItem,
  firstTranslatedAt: string,
  feedName: string,
  itemId: string
): Date | undefined {
  const date = rssDate(item);
  if (!date) return undefined;
  const futureToleranceMs = 24 * 60 * 60 * 1000;
  if (date.valueOf() <= Date.now() + futureToleranceMs) return date;
  const fallback = new Date(firstTranslatedAt);
  console.warn(
    `[${feedName}] Future date for item ${itemId} (${date.toISOString()}); ` +
    `using first-seen date ${fallback.toISOString()}`
  );
  return fallback;
}

function addFeedItem(
  feed: Feed,
  item: TranslatedItem,
  id: string,
  siteLink: string,
  sourceName?: string
): void {
  const { original, translated } = item;
  const categories = (original.categories as unknown[] | undefined)
    ?.map(categoryName)
    .filter((name): name is string => Boolean(name)) ?? [];
  if (sourceName) categories.unshift(sourceName);
  feed.addItem({
    title: translated.title,
    id,
    link: original.link || siteLink,
    description: translated.description,
    content: translated.description,
    date: item.publishedDate || rssDate(original) || new Date(0),
    author: (original.creator || original.author)
      ? [{ name: original.creator || original.author || "" }]
      : undefined,
    category: categories.map((name) => ({ name })),
    enclosure: original.enclosure?.url ? {
      url: original.enclosure.url,
      type: original.enclosure.type,
      length: original.enclosure.length ? Number(original.enclosure.length) : undefined
    } : undefined
  });
}

function buildRss(config: FeedConfig, source: ParsedFeed, items: TranslatedItem[]): string {
  const siteLink = source.link || config.url;
  const feed = new Feed({
    title: `${config.name} (日本語翻訳)`,
    description: source.description ? `${plainText(source.description)} (日本語翻訳)` : `${config.name} の日本語翻訳フィード`,
    id: siteLink,
    link: siteLink,
    language: "ja",
    updated: new Date(),
    copyright: source.copyright || ""
  });
  for (const item of items) {
    addFeedItem(feed, item, item.itemId, siteLink);
  }
  return feed.rss2();
}

function buildCombinedRss(items: CombinedItem[]): string {
  const sorted = [...items].sort(
    (left, right) =>
      (rssDate(right.original)?.valueOf() ?? 0) - (rssDate(left.original)?.valueOf() ?? 0)
  );
  const siteLink = sorted[0]?.siteLink || "https://localhost/";
  const feed = new Feed({
    title: "海外ニュース (日本語翻訳・統合)",
    description: "設定された海外ニュースフィードの日本語翻訳を時系列でまとめたフィード",
    id: "urn:translate-rss:combined",
    link: siteLink,
    language: "ja",
    updated: sorted[0] ? rssDate(sorted[0].original) || new Date() : new Date()
  });
  for (const item of sorted) {
    addFeedItem(
      feed,
      item,
      createHash("sha256").update(`${item.sourceId}\0${item.itemId}`).digest("hex"),
      item.siteLink,
      item.sourceName
    );
  }
  return feed.rss2();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildIndexHtml(configs: FeedConfig[]): string {
  const links = [
    { name: "すべてのニュース（統合フィード）", output: "all.xml" },
    ...configs.map((config) => ({
      name: `${config.name}（日本語翻訳）`,
      output: config.output
    }))
  ];
  const list = links
    .map(({ name, output }) =>
      `      <li><a href="${escapeHtml(encodeURI(output))}">${escapeHtml(name)}</a></li>`
    )
    .join("\n");
  return `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>日本語翻訳RSS</title>
  </head>
  <body>
    <h1>日本語翻訳RSS</h1>
    <ul>
${list}
    </ul>
  </body>
</html>
`;
}

async function buildAggregatesFromPublic(
  configs: FeedConfig[],
  publicDir: string,
  parser: Parser<Record<string, never>, ParsedItem>
): Promise<{ xml: string; index: string; itemCount: number; feedCount: number }> {
  const combinedItems: CombinedItem[] = [];
  const availableConfigs: FeedConfig[] = [];
  for (const config of configs) {
    const file = path.join(publicDir, config.output);
    let xml: string;
    try {
      xml = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let source: ParsedFeed;
    try {
      source = await parser.parseString(xml);
    } catch (error) {
      console.error(
        `[${config.name}] Existing ${file} could not be parsed and was excluded from aggregates: ` +
        errorMessage(error)
      );
      continue;
    }
    availableConfigs.push(config);
    const siteLink = source.link || config.url;
    combinedItems.push(...source.items.map((original) => ({
      original,
      itemId: stableId(original),
      translated: {
        title: plainText(original.title || ""),
        description: plainText(
          original.contentSnippet || original.content || original.summary || ""
        )
      },
      sourceId: config.url,
      sourceName: config.name,
      siteLink
    })));
  }
  const xml = buildCombinedRss(combinedItems);
  await parser.parseString(xml);
  return {
    xml,
    index: buildIndexHtml(availableConfigs),
    itemCount: combinedItems.length,
    feedCount: availableConfigs.length
  };
}

export async function translateFeeds(
  options: TranslateOptions
): Promise<{ failedFeeds: number }> {
  if (!options.model) throw new Error("OLLAMA_MODEL is required");
  const configs = await readFeedConfig(options.configFile);
  const cacheFile = options.cacheFile || ".cache/translations.json";
  const publicDir = options.publicDir || "public";
  const cache = await readCache(cacheFile);
  const fetchTimeoutMs = options.fetchTimeoutMs ?? 60_000;
  const translationTimeoutMs = options.translationTimeoutMs ?? 120_000;
  const maxItemsPerFeed = options.maxItemsPerFeed ?? 50;
  const parser = new Parser<Record<string, never>, ParsedItem>({ timeout: fetchTimeoutMs });
  const fetchFeed = options.fetchFeed || ((url: string) => parser.parseURL(url));
  const translateItem = options.translate ||
    ((title, description) =>
      ollamaTranslate(options.host, options.model, title, description, translationTimeoutMs));
  const generated: Array<{
    name: string;
    itemCount: number;
    hits: number;
    translatedCount: number;
    output: string;
    xml: string;
  }> = [];
  const feedErrors: Error[] = [];

  for (const config of configs) {
    try {
      console.log(`[${config.name}] Fetching ${config.url} (timeout: ${fetchTimeoutMs}ms)`);
      let source: ParsedFeed;
      try {
        source = await fetchFeed(config.url);
      } catch (error) {
        throw new Error(
          `[${config.name}] RSS fetch/parse failed for ${config.url}: ${errorMessage(error)}`,
          { cause: error }
        );
      }
      console.log(`[${config.name}] Fetched and parsed ${source.items.length} items`);
      const sourceItems = source.items.slice(0, maxItemsPerFeed);
      if (source.items.length > sourceItems.length) {
        console.log(
          `[${config.name}] Processing the first ${sourceItems.length} items ` +
          `(MAX_ITEMS_PER_FEED=${maxItemsPerFeed})`
        );
      }
      const translatedItems: TranslatedItem[] = [];
      let hits = 0;
      let translatedCount = 0;
      for (const item of sourceItems) {
        const itemId = stableId(item);
        const originalTitle = plainText(item.title || "");
        const originalDescription = plainText(item.contentSnippet || item.content || item.summary || "");
        const key = cacheKey(config.url, itemId);
        const cached = cache[key];
        let translated: Translation;
        if (
          cached &&
          cached.originalTitle === originalTitle &&
          cached.originalDescription === originalDescription
        ) {
          hits++;
          translated = { title: cached.translatedTitle, description: cached.translatedDescription };
        } else {
          console.log(
            `[${config.name}] Translating ${translatedItems.length + 1}/${sourceItems.length}: ` +
            `${shortLabel(originalTitle || itemId)} (timeout: ${translationTimeoutMs}ms)`
          );
          try {
            translated = await translateItem(originalTitle, originalDescription);
          } catch (error) {
            throw new Error(
              `[${config.name}] Ollama translation failed for item ${itemId}: ${errorMessage(error)}`,
              { cause: error }
            );
          }
          if (!translated.title && originalTitle) throw new Error(`Empty translated title: ${itemId}`);
          cache[key] = {
            sourceId: config.url,
            itemId,
            originalTitle,
            originalDescription,
            translatedTitle: translated.title,
            translatedDescription: translated.description,
            translatedAt: new Date().toISOString()
          } satisfies CacheEntry;
          // Keep completed work even if a later item or RSS generation fails.
          await atomicWrite(cacheFile, `${JSON.stringify(cache, null, 2)}\n`);
          translatedCount++;
        }
        const entry = cache[key];
        if (!entry) throw new Error(`Translation cache entry missing after translation: ${itemId}`);
        translatedItems.push({
          original: item,
          itemId,
          translated,
          publishedDate: safePublishedDate(item, entry.translatedAt, config.name, itemId)
        });
      }
      let xml: string;
      try {
        xml = buildRss(config, source, translatedItems);
        await parser.parseString(xml);
      } catch (error) {
        throw new Error(`[${config.name}] RSS generation/validation failed: ${errorMessage(error)}`, {
          cause: error
        });
      }
      const output = path.join(publicDir, config.output);
      generated.push({
        name: config.name,
        itemCount: sourceItems.length,
        hits,
        translatedCount,
        output,
        xml
      });
    } catch (error) {
      const rawError = error instanceof Error ? error : new Error(String(error));
      const feedError = rawError.message.startsWith(`[${config.name}]`)
        ? rawError
        : new Error(`[${config.name}] Processing failed: ${rawError.message}`, {
            cause: rawError
          });
      feedErrors.push(feedError);
      console.error(`${feedError.message}`);
      console.error(`[${config.name}] Skipping this feed; continuing with the remaining feeds.`);
    }
  }
  for (const result of generated) {
    await atomicWrite(result.output, result.xml);
    console.log(
      `[${result.name}] ${result.itemCount} items: ${result.hits} cached, ` +
      `${result.translatedCount} translated`
    );
    console.log(`Generated ${result.output}`);
  }
  try {
    const aggregates = await buildAggregatesFromPublic(configs, publicDir, parser);
    const combinedOutput = path.join(publicDir, "all.xml");
    await atomicWrite(combinedOutput, aggregates.xml);
    console.log(
      `[Combined Feed] Combined and sorted ${aggregates.itemCount} items from ` +
      `${aggregates.feedCount} feeds`
    );
    console.log(`Generated ${combinedOutput}`);
    const indexOutput = path.join(publicDir, "index.html");
    await atomicWrite(indexOutput, aggregates.index);
    console.log(`Generated ${indexOutput}`);
  } catch (error) {
    throw new Error(`Aggregate RSS/index generation failed: ${errorMessage(error)}`, {
      cause: error
    });
  }
  if (feedErrors.length > 0) {
    console.warn(
      `${feedErrors.length} feed(s) failed; aggregates were generated from available files:\n` +
      feedErrors.map((error) => `- ${error.message}`).join("\n")
    );
  }
  return { failedFeeds: feedErrors.length };
}
