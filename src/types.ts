export interface FeedConfig {
  name: string;
  url: string;
  output: string;
}

export interface Translation {
  title: string;
  description: string;
}

export interface CacheEntry {
  sourceId: string;
  itemId: string;
  originalTitle: string;
  originalDescription: string;
  translatedTitle: string;
  translatedDescription: string;
  translatedAt: string;
}

export type TranslationCache = Record<string, CacheEntry>;
