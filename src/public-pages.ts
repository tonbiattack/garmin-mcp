/**
 * Public pages used by Google's OAuth branding review.
 *
 * Google requires a homepage and a privacy policy URL before an external OAuth
 * app can leave Testing. They are served from the Worker's own origin so the
 * URLs stay inside the approved `workers.dev` domain; neither page contains
 * health data, tokens or infrastructure identifiers.
 */

const STYLE = `
  :root { color-scheme: light dark; }
  body { max-width: 46rem; margin: 3rem auto; padding: 0 1.25rem; font: 16px/1.7 system-ui, sans-serif; }
  h1, h2 { line-height: 1.25; }
  code { font-size: 0.9375em; }
  .muted { opacity: 0.75; }
  a { color: inherit; }
`;

const HOME = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Garmin MCP</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Garmin MCP</h1>
<p>Garmin Connect のデータを読み取り、Markdown / JSON / CSV として自分の Google Drive に同期する、セルフホスト用の MCP サーバーです。</p>

<h2>できること</h2>
<ul>
  <li>アクティビティ、睡眠、HRV、体重、歩数などを Garmin Connect から取得</li>
  <li>日次・週次・月次のサマリーとアクティビティ詳細を Google Drive に保存</li>
  <li>ChatGPT などのツールから Google Drive 経由でデータを参照</li>
</ul>

<h2>プライバシー</h2>
<p>この Worker は利用者本人のデータだけを扱います。Garmin のデータは利用者の Google Drive にのみ保存され、このサーバー上に健康データのデータベースはありません。</p>
<p><a href="/privacy">プライバシーポリシー</a></p>

<h2>セルフホスト</h2>
<p>このページはセルフホストされたインスタンスの公開ページです。セットアップ方法は配布リポジトリの README を参照してください。</p>
<p class="muted">Garmin は Garmin Ltd. の商標です。このプロジェクトは Garmin とは提携していません。</p>
</body>
</html>`;

const PRIVACY = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Garmin MCP プライバシーポリシー</title>
<style>${STYLE}</style>
</head>
<body>
<h1>プライバシーポリシー</h1>
<p class="muted">最終更新: 2026-12-06</p>

<p>本ポリシーは、セルフホストされた Garmin MCP（以下「本アプリ」）が、利用者本人の Garmin Connect および Google Drive のデータをどのように扱うかを説明します。本アプリは利用者本人が自身のために運用するもので、第三者のデータを収集するサービスではありません。</p>

<h2>取得する情報</h2>
<ul>
  <li>Garmin Connect のアクティビティ、睡眠、HRV、体重、歩数、Body Battery など、利用者が明示的に同期を有効にしたデータ</li>
  <li>Google Drive に本アプリが作成するファイル（日次・週次・月次のサマリー、アクティビティ詳細、CSV）</li>
  <li>Cloudflare KV に保存される設定、同期状態、Google OAuth のリフレッシュトークン、Garmin API キー</li>
</ul>

<h2>利用目的</h2>
<p>取得した情報は、利用者本人が Garmin のデータを Google Drive 経由で参照・分析するためだけに利用します。広告、プロファイリング、第三者への販売・提供は行いません。</p>

<h2>保存場所と保持期間</h2>
<ul>
  <li>Garmin の健康データは、利用者の Google Drive 内の非公開フォルダに保存されます。</li>
  <li>OAuth トークンと Garmin API キーは Cloudflare KV に保存され、利用者が連携を解除するか Worker を削除するまで保持されます。</li>
  <li>本アプリは健康データを独自のデータベースやログに保存しません。Cloudflare の実行ログには、障害調査のためリクエストのメタデータが短期間残る場合があります。</li>
</ul>

<h2>第三者サービス</h2>
<p>本アプリは、Garmin Connect API、Google Drive API、Cloudflare Workers / KV を利用します。それぞれのサービスには各社のプライバシーポリシーが適用されます。Google API から取得した情報の利用は、Google API Services User Data Policy（Limited Use 要件を含む）に従います。</p>

<h2>削除と連携解除</h2>
<ul>
  <li>Google Drive の連携は本アプリの設定ページから解除できます。</li>
  <li>Google アカウントの「サードパーティ製アプリ」からアクセスを取り消すこともできます。</li>
  <li>Google Drive のフォルダとファイルは利用者自身で削除できます。</li>
  <li>Worker を削除すると、Cloudflare KV に保存されたトークンと設定も削除されます。</li>
</ul>

<h2>セキュリティ</h2>
<p>本アプリは、Cloudflare Access による利用者本人の認証、OAuth の state 検証、トークンの暗号化された保存など、合理的な安全管理措置を講じます。ただし、セルフホスト環境の安全性は利用者の設定にも依存します。</p>

<h2>お問い合わせ</h2>
<p>本アプリの配布リポジトリの Issue からお問い合わせください。</p>
</body>
</html>`;

/** Returns a public page for the given path, or undefined for other paths. */
export function publicPage(pathname: string): Response | undefined {
  if (pathname === "/home") {
    return new Response(HOME, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" },
    });
  }
  if (pathname === "/privacy") {
    return new Response(PRIVACY, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" },
    });
  }
  return undefined;
}
