# translate-rss

海外ニュースのRSS/AtomフィードをローカルのOllamaで日本語に翻訳し、RSS 2.0としてCloudflare Pagesへ公開する小さなCLIです。WebサーバーやDBは使いません。

## 必要環境

- Node.js 20以上、npm
- [Ollama](https://ollama.com/) と翻訳に使うモデル
- Cloudflare Pagesプロジェクト（公開する場合）

## セットアップ

```bash
npm install
cp .env.example .env
ollama pull gemma3:12b
```

`.env` にモデル名を設定します。認証情報を含む `.env` はGit管理されません。

```dotenv
OLLAMA_HOST=http://localhost:11434
OLLAMA_MODEL=gemma3:12b
OLLAMA_TRANSLATION_TIMEOUT_MS=120000
RSS_FETCH_TIMEOUT_MS=60000
MAX_ITEMS_PER_FEED=50
CLOUDFLARE_ACCOUNT_ID=
CLOUDFLARE_API_TOKEN=
CLOUDFLARE_PAGES_PROJECT=
```

`feeds.json` に、翻訳・再配布してよいことを確認済みのフィードを登録します。`output` はディレクトリを含まない `.xml` ファイル名にしてください。

```json
[
  {
    "name": "Example News",
    "url": "https://example.com/rss.xml",
    "output": "example.xml"
  }
]
```

## 実行

取得・翻訳して `public/*.xml` を生成します。

```bash
npm run translate
```

各フィードのXMLに加えて、全記事を公開日時の新しい順に統合した `public/all.xml` を生成します。
統合フィードでは元フィード名を記事のカテゴリとして保持します。個別フィードの処理後に
`public/` に存在する個別XMLを読み直して統合するため、今回失敗したフィードに前回の正常なXMLが
残っていれば、その内容も `all.xml` に含まれます。

あわせて `public/index.html` を生成し、統合フィードと `public/` に存在するすべての個別フィードへの
リンクを一覧表示します。

同じGUID（なければURL等）かつタイトル・概要が同じ記事は `.cache/translations.json` の翻訳を再利用します。概要中のHTMLは構造破損を避けるためプレーンテキスト化します。
24時間を超える未来の公開日時は、イベント開催日などが `pubDate` に設定されたものとみなし、
キャッシュに記録された初回翻訳日時へ置き換えます。

RSS取得のタイムアウトは `RSS_FETCH_TIMEOUT_MS`、1記事のOllama翻訳のタイムアウトは
`OLLAMA_TRANSLATION_TIMEOUT_MS` でミリ秒単位に調整できます。エラーにはフィード取得・Ollama翻訳・
RSS生成のどの段階で失敗したかが表示されます。
1フィードから処理する最大記事数は `MAX_ITEMS_PER_FEED` で指定し、既定値は50件です。

個別フィードが取得・解析・翻訳・生成に失敗した場合、そのフィードの既存RSSは維持して後続フィードの
処理を続けます。`npm run translate` は警告を出して終了コード1となります。`npm run update` は、
既存の個別RSSを含めた統合フィードとindexの生成に成功していれば、警告付きでdeployを続行します。

Ollamaが停止中または数秒以内に応答しない場合は、フィード取得・キャッシュ更新・RSS更新をせず、成功終了します。

## Cloudflare Pages

Cloudflare DashboardでPagesプロジェクトを作成し、Direct Uploadを利用します。API Tokenには対象Pagesプロジェクトのデプロイに必要な最小限の権限を付け、`.env` の `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_PAGES_PROJECT` を設定します。トークンをリポジトリへ保存しないでください。

生成済みの `public/` だけをデプロイ:

```bash
npm run deploy
```

Ollama確認、取得・翻訳・生成がすべて成功した場合だけデプロイ:

```bash
npm run update
```

公開後は、全ニュースを購読する場合
`https://<project>.pages.dev/all.xml` をInoreaderへ登録します。個別フィードも
`https://<project>.pages.dev/example.xml` のように購読できます。
`https://<project>.pages.dev/` をブラウザで開くと、すべてのRSS URLを確認できます。

## cron

絶対パスでNode/npmを実行できる環境にしたうえで、1日4回実行する例:

```cron
0 0,6,12,18 * * * cd /path/to/translate-rss && npm run update >> update.log 2>&1
```

1日3回なら次のようにできます。

```cron
0 0,8,16 * * * cd /path/to/translate-rss && npm run update >> update.log 2>&1
```

Ollama停止中の回は何も変更せずにスキップし、次回のcronで再試行します。

## 検証

```bash
npm run typecheck
npm test
```
