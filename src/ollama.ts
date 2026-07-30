import type { Translation } from "./types.js";

const schema = {
  type: "object",
  properties: {
    title: { type: "string" },
    description: { type: "string" }
  },
  required: ["title", "description"],
  additionalProperties: false
};

async function ollamaFetch(host: string, pathname: string, init: RequestInit, timeoutMs: number) {
  return fetch(new URL(pathname, host), {
    ...init,
    signal: AbortSignal.timeout(timeoutMs)
  });
}

export async function isOllamaAvailable(host: string, timeoutMs = 3000): Promise<boolean> {
  try {
    const response = await ollamaFetch(host, "/api/tags", {}, timeoutMs);
    return response.ok;
  } catch {
    return false;
  }
}

export async function translate(
  host: string,
  model: string,
  title: string,
  description: string,
  timeoutMs = 120_000
): Promise<Translation> {
  const prompt = [
    "以下のニュース記事のタイトルと概要を、自然で読みやすい日本語に翻訳してください。",
    "情報の追加、削除、要約、解説は行わず、原文の意味を忠実に保持してください。",
    "人名、会社名、製品名、技術名などの固有名詞は、必要に応じて原語表記を維持してください。",
    "翻訳結果だけを指定されたJSON形式で返してください。",
    "",
    `タイトル: ${title}`,
    `概要: ${description}`
  ].join("\n");
  const response = await ollamaFetch(host, "/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      stream: false,
      format: schema,
      options: { temperature: 0 }
    })
  }, timeoutMs);
  if (!response.ok) throw new Error(`Ollama translation failed: HTTP ${response.status}`);
  const body = await response.json() as { message?: { content?: string } };
  if (!body.message?.content) throw new Error("Ollama returned no translation");
  let value: unknown;
  try {
    value = JSON.parse(body.message.content);
  } catch {
    throw new Error("Ollama returned invalid JSON");
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("title" in value) ||
    !("description" in value) ||
    typeof value.title !== "string" ||
    typeof value.description !== "string"
  ) {
    throw new Error("Ollama returned an invalid translation result");
  }
  return { title: value.title.trim(), description: value.description.trim() };
}
