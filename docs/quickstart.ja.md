# セルフホスト手順（日本語）

自分専用の Garmin Connect MCP サーバーを Cloudflare Workers にデプロイし、Claude などの MCP クライアントから使うまでの手順です。英語の全体像と設計は [README](../README.md) を参照してください。

対象は、Garmin Connect アカウントと Cloudflare アカウントを自分で持っている個人です。アプリのソースコードを編集する必要はありません。

## 構成

```
MCP クライアント ──OAuth 2.1──▶ garmin-mcp Worker ─┬─ /authorize  Cloudflare Access で保護（自分のメールのみ）
                                                   ├─ /token, /register, /.well-known/*
                                                   └─ /mcp        MCP サーバー
                                                                  └─▶ Garmin Personal API
```

- Worker は自分の Cloudflare アカウントに 1 つだけ置きます。複数人で共有するサービスではありません。
- Garmin の Personal API キーは Worker の秘密情報として保存し、MCP クライアントには渡しません。
- `/authorize` だけを Cloudflare Access で守ります。`/mcp` を Access で守ると、MCP クライアントの OAuth 接続が壊れます。

## 前提

| 項目 | 内容 |
|---|---|
| Garmin Connect | Personal API キーを発行できるアカウント |
| Cloudflare | 無料アカウント。Workers / KV / Zero Trust Free の範囲で動く |
| ローカル | Node 26 と pnpm（リポジトリの `.node-version` と `packageManager` に合わせる） |
| ターミナル | PowerShell でも bash でもよい |

## 1. リポジトリと依存関係

```bash
git clone https://github.com/tonbiattack/garmin-mcp.git
cd garmin-mcp
pnpm install
```

`pnpm check` が通ることを確認しておくと、ローカル環境の問題を早く切り分けられます。

## 2. Garmin Personal API キーを発行する

1. [Garmin Connect](https://connect.garmin.com/) に Web でログインする。
2. **Settings → Personal API**（[Personal API Key ページ](https://connect.garmin.com/app/settings/personalApiToken)）を開く。
3. **Create Key** を選び、利用規約を読んで同意する。
4. 有効期限（30 / 90 / 180 / 365 日）を選んで作成する。
5. 表示されたキーをコピーして、パスワードと同じ扱いで保管する。**表示は一度だけ**です。

注意:

- 有効なキーは 1 アカウントにつき 1 つだけです。作り直すときは古いキーを削除します。
- 期限切れの約 1 週間前に Garmin からメールが届きます。期限が切れるとサーバーは Garmin に接続できなくなります。
- 公式ページ（[Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api)、[FAQ](https://developer.garmin.com/gc-developer-program/personal/personal-faq/)）に追加費用の記載はありません（2026-11 時点）。料金や条件は変わる可能性があるため、契約前に公式ページを確認してください。

## 3. Cloudflare にログインする

[Cloudflare](https://dash.cloudflare.com/sign-up) で無料アカウントを作成し、ターミナルからログインします。

```bash
pnpm wrangler login
```

ブラウザが開けない環境（SSH、コンテナなど）ではデバイスコード方式を使います。

```bash
pnpm wrangler login --device
```

`pnpm wrangler whoami` でアカウントが表示されれば成功です。ブラウザのコールバックが `localhost` に届かず固まる場合は、README の [Troubleshooting](../README.md#troubleshooting) にあるスコープ指定付きのコマンドを使ってください。

## 4. Cloudflare Access アプリケーションを作る

`/authorize` は、自分のメールアドレスに届くワンタイムコードで保護します。パスワードは使いません。

1. Cloudflare ダッシュボードで **Zero Trust** を開く。初回は Zero Trust の有効化が必要です。
   - **Free プランでも請求先住所とカード情報の入力が必要でした**（2026-11-29 時点）。$0 の Free でも支払い方法の登録を求められます。チームドメイン（`<random>.cloudflareaccess.com`）は自動発行されました。
2. **Integrations → Identity providers** を開き、**One-time PIN** が **ADDED** になっているか確認する。無ければ **Add new identity provider** で追加する。
   - 新しい組織では Cloudflare IdP が既定で入り、OTP も追加済みのことがあります。公式手順は [One-time PIN login](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/)。
3. **Access controls → Applications → Create new application** を選び、**Self-hosted and private** → **Continue** と進む。
4. **Public hostnames** で **Switch to custom input** を選び、ホスト名とパスを 1 つの欄に入力する。
   - 例: `garmin-mcp.<あなたの workers.dev サブドメイン>.workers.dev/authorize`
   - `workers.dev` のホスト名やパスも Access の保護対象にできる（[Workers の Access ドキュメント](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)）。
   - **Add public hostname** を押して追加する。
5. **Access policies** で **Create new policy** を押し、次を設定して **Save policy**。
   - **Policy name:** 任意（例: `Owner`）
   - **Action:** **Allow**
   - **Include:** **Emails** → 自分のメールアドレス
6. **Authentication** で One-time PIN が有効になっていることを確認する。**Apply instant authentication** をオンにできるとログイン画面を省略できる。
7. アプリ名（例: `garmin-mcp`）と **Session duration**（24 hours など）を設定し、**Create** を押す。
8. 作成後、アプリの **Overview** に表示される **Application Audience (AUD) tag** を控える。これが `ACCESS_AUD` になる。

Google Drive 同期も使う場合は、同じ Access アプリに次の public hostname を追加します（追加しないと同期画面は 403 になります）。

- `garmin-mcp.<サブドメイン>.workers.dev/sync`
- `garmin-mcp.<サブドメイン>.workers.dev/oauth/google`

同期の設定は [Google Drive 同期](google-drive-sync.ja.md) を参照してください。

うまくいかない場合:

- `workers.dev` のホスト名を Domain に入れられない環境では、独自ドメインを Workers の **Custom Domain** に割り当て、そのホスト名の `/authorize` を Access で保護する方法が確実です。
- **Worker 全体を Access で保護しないでください。** Worker 単位の保護は `/mcp` や `/token` もログイン必須にし、MCP クライアントの OAuth 接続を壊します。必ずホスト名 + パス単位の self-hosted アプリにします。

## 5. デプロイする

`.env` を作り、2 つの値を入れます。

```bash
cp .env.example .env
```

```dotenv
GARMIN_API_KEY=<手順 2 のキー>
ACCESS_AUD=<手順 4 の AUD タグ>
```

デプロイします。両方の秘密情報を同時にアップロードします。

```bash
pnpm wrangler deploy --secrets-file .env
```

- 初回デプロイ時に KV 名前空間が自動作成されます（[Wrangler の automatic provisioning](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning)）。この環境では ID の `wrangler.jsonc` への書き戻しは行われませんでしたが、2 回目以降のデプロイでは `inherited` として同じ KV が使われました。書き戻された場合はアカウント固有の ID なので、コミットするかは任意です。
- `ACCESS_AUD` が正しく設定されるまで `/authorize` は 403 を返します。先にデプロイして URL を確認し、その後 Access アプリを作る順番でも構いません。
- 表示された URL の末尾に `/mcp` を付けたものが MCP の接続先です。

```text
https://garmin-mcp.<サブドメイン>.workers.dev/mcp
```

`https://garmin-mcp.<サブドメイン>.workers.dev/` を開くと、名前・バージョン・MCP URL を含む JSON が返ります（ヘルスチェック用）。

## 6. MCP クライアントから接続する

初回接続時はブラウザで `/authorize` が開きます。メールに届くコードを入力し、表示されたアプリ名と送信先を確認して **Allow** を押します。

- **Claude（web）:** [claude.ai](https://claude.ai) の **Settings → Connectors → Add custom connector** に MCP URL を入力。
- **Claude Code:**

  ```bash
  claude mcp add --transport http garmin https://garmin-mcp.<サブドメイン>.workers.dev/mcp
  ```

  その後 `/mcp` から認証する。
- **その他のクライアント（Cursor、VS Code など）:** OAuth と Streamable HTTP に対応したクライアントなら同じ URL を追加できる。

### 互換性マトリクス

| クライアント | 接続方法 | 状態（2026-11 時点） |
|---|---|---|
| Claude web | カスタムコネクタ | 検証済み（このリポジトリの README に E2E の記載） |
| Claude デスクトップ / モバイル | web で追加したコネクタ | 未検証（同一アカウントに同期されるとの記載のみ） |
| Claude Code | `claude mcp add` | ローカル接続は開発で使用。リモートの E2E は未検証 |
| ChatGPT Business / Enterprise / Edu（web） | カスタム MCP サーバー | 公式には対応。実機 E2E は未検証 |
| ChatGPT Pro（web） | カスタム MCP（read/fetch のみ） | 公式 FAQ に記載。未検証 |
| ChatGPT Plus | – | 公式の対応一覧に無い（非対応） |
| ChatGPT モバイル（Android / iOS） | – | 非対応（公式に「web only」「mobile: No」） |
| Cursor / VS Code など | Streamable HTTP + OAuth | 未検証 |

ChatGPT のプラン別要件と制約は [ChatGPT connector compatibility](chatgpt-connector.md) にまとめています。モバイルでの ChatGPT 接続は公式に非対応なので、約束しないでください。

## 7. 費用の目安

| 項目 | 無料枠 | 超えた場合 |
|---|---|---|
| Workers | 1 日 100,000 リクエスト、1 実行あたり CPU 10 ms | Workers Paid（$5/月〜） |
| Workers KV | 1 日 100,000 読み取り、1,000 書き込み、1 GB | 読み取り $0.50/百万、書き込み $5.00/百万 など |
| Cloudflare Access（Zero Trust Free） | 50 ユーザーまで | Zero Trust の有料プラン |
| Garmin Personal API | 公式ページに追加費用の記載なし | Garmin の条件に従う |

- 出典: [Workers の制限](https://developers.cloudflare.com/workers/platform/limits/)、[Workers の料金](https://developers.cloudflare.com/workers/platform/pricing/)、[KV の制限](https://developers.cloudflare.com/kv/platform/limits/)、[KV の料金](https://developers.cloudflare.com/kv/platform/pricing/)、[Cloudflare の料金一覧](https://www.cloudflare.com/plans/)。
- 1 ユーザーの利用は無料枠に収まる想定です。ただし FIT ファイルのデコードは Free プランの 10 ms CPU を超えることがあります。README の実測では 157 ms の FIT デコードが成功していますが、CPU 制限で失敗する場合は Workers Paid を検討してください。
- 費用と無料枠は変更される可能性があります。契約前に公式ページを確認してください。

## 8. 認証情報の保管場所

| 情報 | ローカル | 本番 | 注意 |
|---|---|---|---|
| `GARMIN_API_KEY` | `.env`（git 対象外） | Worker secret | 表示は一度だけ。期限あり。パスワード同等に扱う |
| `ACCESS_AUD` | `.env`（ローカルは `local-dev`） | Worker secret | 秘密ではないがアカウント固有 |
| OAuth クライアント・同意・トークン | – | KV（ハッシュ化・暗号化して保存） | トークンはクライアントにのみ渡る |
| Cloudflare のログイン情報 | wrangler の認証ファイル | – | `pnpm wrangler logout` で削除できる |

- `.env` は `.gitignore` の対象です。`git status` に現れてもコミットしないでください。
- Garmin のキーや OAuth トークンを、ログ・Issue・スクリーンショット・会話に貼らないでください。
- このリポジトリは MIT ライセンスです。クレジット表示は保持してください。

## 9. 更新する

自分の fork（`origin`）を追いかける場合:

```bash
git pull --ff-only
pnpm install
pnpm check
pnpm run deploy
```

元リポジトリ（upstream）の変更を取り込む場合は、upstream を remote に追加してから `git fetch upstream` → `git merge upstream/main` → `pnpm check` → デプロイ、の順で行います。

- `pnpm run deploy` は secrets と KV を保持します。`GARMIN_API_KEY` を変えていなければ `--secrets-file` は不要です。
- `wrangler.jsonc` に自分の KV ID が書き戻されている場合、upstream の変更と競合することがあります。自分の ID を残してください。
- デプロイ前に `pnpm check` を通し、必要なら `pnpm wrangler deploy --dry-run` でビルドだけ確認できます。

## 10. 認証情報のローテーションと失効

- **Garmin キーの更新:** Garmin Connect で新しいキーを作成（古いキーは削除）し、`pnpm wrangler secret put GARMIN_API_KEY` で更新する。Garmin トークンのキャッシュはキーのハッシュに紐づくため、次回リクエストから新しいキーが使われる。
- **全クライアントを切断:** ダッシュボードで `garmin-mcp-oauth-kv` を空にする。各クライアントは再認証が必要になる。
- **許可ユーザーの変更:** Access アプリのポリシーを編集する。接続済みクライアントはトークンの期限まで動き続ける。
- **漏えいが疑われるとき:** Garmin キーを削除して再発行 → secret を更新 → KV をクリア → Access のポリシーとログを確認。必要なら Cloudflare のログインを `pnpm wrangler logout` で破棄する。

## 11. fork と upstream の使い分け

- 一般に有用な修正（バグ、ツールの改善、ドキュメントの誤り）は upstream に PR を出す。
- fork に置くもの: 日本語ドキュメント、自分の運用設定、実験的な機能、upstream では受け入れられない互換性変更。
- fork 固有の変更は、upstream の更新を取り込みやすいよう小さく保つ。大きな変更を upstream に戻せる形で分ける。
- このリポジトリの変更は MIT ライセンスで公開する。第三者のコードを同梱する場合はライセンスを確認する。

## 12. トラブルシューティング

| 症状 | 確認すること |
|---|---|
| `/authorize` が 403 | Access アプリの Domain と Path が `/authorize` に一致しているか。`ACCESS_AUD` がアプリの AUD と一致しているか |
| メールにコードが届かない | 迷惑メールを確認。`noreply@notify.cloudflare.com` を許可。コードは 10 分で失効する |
| クライアントが 401 になる | アクセストークンの期限切れ。クライアントから再認証する |
| ツールが「Garmin rejected the Personal API key」 | キーの期限切れ・削除。新しいキーを作り `pnpm wrangler secret put GARMIN_API_KEY` |
| `wrangler login` が固まる | `pnpm wrangler login --device` を使う |
| `wrangler dev` が `SQLITE_BUSY` | 同じ `.wrangler/state` を 2 つが使っている。`--persist-to` で分ける |
| FIT デコードで CPU 制限 | Workers Paid を検討するか、`sampleSeconds` / `window` で範囲を絞る |
| Garmin が 429 を返す | レート制限。少し待つか、範囲を小さくする |

## この手順の検証状況

2026-11-29 時点で、このリポジトリの作業環境で実際に確認しました。

- `pnpm check`（型チェック + 42 テスト）が成功。
- `pnpm wrangler deploy` が成功（バンドル約 2.4 MB / gzip 約 383 KB）。KV 名前空間は初回デプロイで自動作成され、2 回目以降は同じ KV が `inherited` として使われた。
- デプロイ後の公開 URL で `/` が 200、`/mcp` が 401 と OAuth メタデータを返した。
- Cloudflare Access アプリを `garmin-mcp.<subdomain>.workers.dev/authorize` に作成し、One-time PIN とメールアドレスの Allow ポリシーを設定した。
- `ACCESS_AUD` を Worker secret に設定した後、`/authorize` が `https://<team>.cloudflareaccess.com/cdn-cgi/access/login/...` へ 302 リダイレクトされ、Access に保護されていることを確認した。`/mcp` は 401 のまま公開されている。
- Garmin の実キーでの API 疎通とデータ取得は [Garmin Personal API のドキュメント](garmin-personal-api.md) に記録した。

未実施: Access のワンタイムコードを使ったログイン完了と、同意画面の実操作（メールに届くコードが必要なため）。クライアント接続時に一度確認してください。
