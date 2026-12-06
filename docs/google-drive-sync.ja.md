# Garmin → Google Drive 同期（日本語）

Garmin のデータを自分の Google Drive の非公開フォルダへ定期保存し、ChatGPT の Google Drive 連携や他のツールから読めるようにする任意機能です。MCP サーバーはそのまま使えます。

## できること

- 日次の歩数・距離・安静時心拍・ stress・Body Battery・SpO2・睡眠・HRV
- アクティビティの概要、1km スプリット、心拍ゾーン、FIT のセッション/ラップ
- 週次・月次の活動集計
- 初回は過去 90 日（設定可）をバックフィルし、以降は直近を差分更新
- Cloudflare Cron Triggers による 1 時間ごとの自動実行（PC の常時起動不要）
- 手動実行、停止、Google 連携解除

## 重要: フォルダと権限

Google の `drive.file` スコープだけを使います。これは **このアプリが作成したファイルにしかアクセスできない** 最小権限です。

- 初回同期で My Drive に **`Garmin` フォルダを自動作成**し、その中に保存します。
- 既存の任意フォルダを指定することは、`drive.file` だけではできません（Google Picker か広い `drive` スコープが必要）。`GOOGLE_DRIVE_FOLDER_ID` は、このアプリが作成したフォルダを移動した場合などにのみ使えます。
- フォルダは非公開のままです。共有設定は変更しません。

## 1. Google Cloud で OAuth クライアントを作る

1. [Google Cloud Console](https://console.cloud.google.com/) でプロジェクトを作成する。
2. **API とサービス → ライブラリ** で **Google Drive API** を有効にする。
3. **Google Auth Platform → ブランディング** を設定する。
   - User Type: **External**
   - アプリ名・サポートメール・デベロッパー連絡先を入力
   - ホームページ: `https://garmin-mcp.<あなたのサブドメイン>.workers.dev/home`
   - プライバシー ポリシー: `https://garmin-mcp.<あなたのサブドメイン>.workers.dev/privacy`
   - 承認済みドメイン: `garmin-mcp.<あなたのサブドメイン>.workers.dev`
   - スコープは `.../auth/drive.file` のみ
4. **API とサービス → 認証情報 → 認証情報を作成 → OAuth クライアント ID** を選ぶ。
   - アプリケーションの種類: **ウェブ アプリケーション**
   - **承認済みのリダイレクト URI** に次を追加:
     - `https://garmin-mcp.<あなたのサブドメイン>.workers.dev/oauth/google/callback`
     - ローカル開発用: `http://localhost:8788/oauth/google/callback`
5. クライアント ID とクライアント シークレットを控える。

### 7 日で切れる問題を避ける（本番公開）

OAuth 同意画面が **Testing** のままだと、リフレッシュトークンは **7 日で失効** します（[Google の仕様](https://support.google.com/cloud/answer/15549945)）。

**Testing のまま 7 日ごとに再接続する運用は不要です。** 次の一度だけの操作で **In production** に公開してください。

1. 上の手順でホームページとプライバシー ポリシーを設定する（このリポジトリの Worker は `/home` と `/privacy` を公開しています）。
2. **Google Auth Platform → 対象（Audience）** を開く。
3. **アプリを公開** を押す。
4. `/sync/setup` から Google Drive を再接続する。公開前に発行されたトークンは 7 日で切れるため、公開後に取得し直します。

`drive.file` は **非センシティブ** なスコープなので、通常は Google の審査なしで公開できます（[Drive API のスコープ](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)）。公開後も、Google アカウントのパスワード変更、6 か月間未使用、利用者による取消などの場合は再認証が必要です。

本番公開せず Testing のまま使う場合だけ、7 日ごとに `/sync/setup` から再接続してください。

`Disconnect Google Drive` はトークンだけでなく同期状態もリセットするため、再接続後はバックフィルが最初から再開します。Drive 上のファイルは冪等に更新されるので、重複は作りません。

## 2. Cloudflare に secrets を設定する

```bash
pnpm wrangler secret put GOOGLE_CLIENT_ID
pnpm wrangler secret put GOOGLE_CLIENT_SECRET
```

`wrangler.jsonc` の `secrets.required` には入れていません。未設定でも MCP は動き、同期だけが「未設定」になります。

任意で `GOOGLE_DRIVE_FOLDER_ID` を設定できますが、上記のとおりこのアプリが作成したフォルダに限ります。

## 3. Access で同期用パスを保護する

同期の管理画面と Google OAuth は、`/authorize` と同じ Cloudflare Access アプリで保護します。既存の Access アプリに次の **public hostname** を追加してください。

- `garmin-mcp.<subdomain>.workers.dev/sync`（`/sync` と `/sync/*` をカバー）
- `garmin-mcp.<subdomain>.workers.dev/oauth/google`（OAuth の start と callback をカバー）

追加しない場合、Worker は `ctx.access` がないため **403** を返します（フェイルクローズ）。`/mcp` と `/token` は公開のままにしてください。

## 4. デプロイして有効化する

```bash
pnpm check
pnpm wrangler deploy
```

`SYNC_KV` が初回デプロイで自動作成されます。Cron Trigger（毎時 0 分）も一緒に登録されます。

1. `https://garmin-mcp.<subdomain>.workers.dev/sync/setup` を開く（Access の OTP でログイン）。
2. **Connect Google Drive** を押し、Google で許可する。
3. **Enable scheduled sync** を押す。
4. **Run sync now** で初回を開始する。バックフィルは複数回に分かれます。

`/sync` で状態 JSON、`/sync/setup` で操作画面を確認できます。

## 5. 出力されるファイル

```
Garmin/
  README.md
  latest-summary.md
  daily/YYYY-MM-DD.md
  activities/YYYY-MM-DD_<activity-id>.md
  activities/details/<activity-id>.json
  activities/splits/<activity-id>.csv
  weekly/YYYY-Www.md
  monthly/YYYY-MM.md
```

- 各ファイルに日時・タイムゾーン・最終同期日時を記載します。
- ファイル名は決定的で、再実行しても同じファイルを更新します（重複しません）。
- GPS 座標と `locationName` はデフォルトで除外します。含める場合は `SYNC_INCLUDE_GPS=true`。
- タイムライン（record 列）はデフォルトで除外し、`SYNC_INCLUDE_TIMELINE=true` のとき 60 秒バケットで含めます。
- 欠損値は `—` として出力します。

## 6. 設定（wrangler.jsonc の vars）

| 変数 | 既定値 | 意味 |
|---|---|---|
| `SYNC_BACKFILL_DAYS` | `90` | 初回にさかのぼる日数 |
| `SYNC_MAX_DAYS_PER_RUN` | `3` | 1 回の実行で処理する日数 |
| `SYNC_MAX_ACTIVITIES_PER_RUN` | `1` | 1 回で処理するアクティビティ数（FIT デコードを含む） |
| `SYNC_RECENT_DAYS` | `7` | 今日を含む「直近」の日数。この範囲を古いバックフィルより優先する |
| `SYNC_BACKFILL_EVERY` | `4` | 最も古い未同期バックフィルに公平枠を与える間隔（活動の実行回数） |
| `SYNC_SUMMARY_DAYS` | `90` | 週次・月次集計に使う活動の範囲 |
| `SYNC_INCLUDE_GPS` | `false` | GPS を含めるか |
| `SYNC_INCLUDE_TIMELINE` | `false` | FIT の時系列を含めるか |
| `SYNC_DRIVE_FOLDER` | `Garmin` | 自動作成するフォルダ名 |

初期値は Workers の CPU・サブリクエスト制限に合わせて控えめです。有料プランなら `SYNC_MAX_DAYS_PER_RUN` と `SYNC_MAX_ACTIVITIES_PER_RUN` を増やせます。

## 7. 費用と制限

- Workers Free は 1 実行あたり CPU 10ms、サブリクエスト 50 件です。FIT デコードとバックフィルはこれを超えることがあります。
- KV 書き込みは、フォルダキャッシュを変更時だけ書き、`sync:state` をバッチ単位に集約したことで、通常の同期1回あたり約5回になりました。内訳と測定方法は [KV 書き込み削減](kv-writes.ja.md) を参照してください。
- 2026-11-29 の実測: 無料枠で「7 日 / 3 活動」の設定は **`Too many subrequests by single Worker invocation`** で失敗しました。50 件の上限に当たるため、既定値を「3 日 / 1 活動」に下げています。
- 初回の 90 日バックフィルは **今日から遡って** 進み、既定値で日次 3 日ずつ・活動 1 件ずつなので、**30 回以上（日次だけで約 30 時間、活動を含めると数日）**かかります。活動は今日 → 直近（新しい順）→ 古いバックフィル（古い順）の順で、`SYNC_BACKFILL_EVERY` 回に1回は古いバックフィルに公平枠を与えます。最新の日は最初の実行で入るため、`latest-summary.md` は初回から使えます。途中で止まっても、次回の Cron が続きから再開します。
- FIT デコードは Free の 10ms CPU を超えることがあるため、無料枠では活動の同期が CPU 制限で失敗する可能性があります。その場合は Workers Paid（$5/月〜）にしてください。
- Garmin API のレート制限は非公開です。429/5xx は指数バックオフで再試行し、失敗した日・活動は次回に回します。
- Google Drive API の割り当ても通常の個人利用では問題になりません。

## 8. 停止・解除

- **一時停止:** `/sync/setup` の **Disable scheduled sync**。Cron は動きますが、同期はスキップされます。
- **Google 連携解除:** **Disconnect Google Drive**。リフレッシュトークンを Google 側で revoke し、KV のトークンを削除し、同期を停止します。
- **完全削除:** Google Drive の `Garmin` フォルダを削除し、`pnpm wrangler secret delete GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` で secrets を消す。`SYNC_KV` を空にすると状態も消えます。
- 停止しても、既に生成された Drive ファイルは残ります。必要なら手動で削除してください。

## 8.1 心拍ゾーンの扱い

活動 Markdown の心拍ゾーンは、その活動の FIT ファイルに記録された設定（基準・境界値）で分類しています。Garmin の設定は変わることがあるため、`Current Garmin settings:` 行に現在の設定と一致・不一致を併記します。設定を書き換えることはありません。

- FIT のゾーン番号は index 0 が「ゾーン1未満」、index 1〜5 がゾーン1〜5
- 取得できない項目は「不明」と表示し、推測値で埋めません

詳細と切り分け手順は [心拍ゾーンの基準と境界値](heart-rate-zones.ja.md) を参照してください。

## 9. ChatGPT から使う

1. ChatGPT の **Settings → Apps / Plugins** で **Google Drive** を接続する。
2. `Garmin/latest-summary.md` や `Garmin/daily/...` を指定して質問する。
3. 例: 「Google Drive の Garmin フォルダから最新のランニングを見て、1km ラップと心拍を分析して」「先週の走行距離と睡眠をまとめて」。

注意:

- Google Drive アプリの提供状況は **プラン・地域・ワークスペース設定** に依存します。このアカウントでは ChatGPT Plus の **web とスマホアプリ** の両方で、Google Drive 連携から読み取り・分析できることを確認しました（2026-12-01）。別アカウントでは Settings → Apps に Google Drive があるか確認してください。
- Google Drive の索引反映には遅延があります。同期直後のファイルが見えない場合は、少し待つか、ファイルへのリンクを直接貼ってください。
- 生成ファイルは Markdown / JSON / CSV です。ChatGPT が読めない形式だった場合は、Google Docs 変換を検討してください（未実装）。

## 9.1 同期状態と失敗時の扱い

`/sync` の JSON と `/sync/setup` で状態を確認できます。

| フィールド | 意味 |
| --- | --- |
| `lastAttemptAt` | 最後に同期を試みた時刻（失敗・スキップを除く実行開始時刻） |
| `lastSuccessAt` | **全件成功**した最後の時刻。部分成功では更新しない |
| `lastPartialAt` | 一部の項目だけ失敗した最後の時刻 |
| `lastError` | 最後のエラー。部分成功の場合は失敗した項目の先頭 |
| `authRequired` | Google が OAuth grant を拒否した状態。再接続するまで Cron はスキップ |
| `lastAuthErrorAt` | 認証エラーを記録した時刻 |

- `authRequired: true` のときは `/sync/setup` に再接続ボタンが出ます。再接続するまで定期同期は実行しません（毎時の無駄な失敗を避けるため）。
- 部分成功（`status: "partial"`）では `lastSuccessAt` を更新せず、`lastPartialAt` と `lastError` を残します。失敗した日・活動は次回再試行します。
- FIT の取得に失敗した活動は「同期済み」にせず、未同期として次回優先的に再試行します。ファイルは活動IDで冪等なので重複しません。
- 活動は **今日 → 直近 `SYNC_RECENT_DAYS` 日（新しい順）→ それより古い未同期（古い順）→ 同期済み** の順で処理します。1回の上限が1件でも、今日の活動が過去のバックフィルの後ろに隠れません。
- 新しい活動が続いても履歴が止まらないよう、`SYNC_BACKFILL_EVERY` 回に1回は最も古い未同期バックフィルを先頭にします（既定4回）。失敗した活動は同じ優先度の中で後ろに回しますが、候補からは外しません。
- `latest-summary.md` の活動表には `Details` 列（`complete` / `pending`）があり、最近7日・90日・今日の詳細ファイルの完了数と未完了数を表示します。概要が先に書かれ、FIT の詳細・ラップ・スプリットが未完了でも、概要と詳細のどちらが欠けているか分かります。

## 9.2 OAuth の公開状態（Testing / In production）

Google Auth Platform の「対象」には **Testing** と **In production** があります。Testing では、外部ユーザーの refresh token が **7日で失効**します。個人利用でもこの制限を避けるには、アプリを In production に公開します。

- 使用スコープは `https://www.googleapis.com/auth/drive.file` のみです。これはアプリが作成・選択したファイルだけにアクセスする **非機密スコープ** で、Google の審査（verification）は通常不要です。
- 公開には、OAuth ブランディングの「アプリのホームページ」と「プライバシーポリシー」の URL が必要です。この Worker は `/home` と `/privacy` を提供します。
- 2026-12-06 に `Garmin MCP` を In production に公開し、公開ステータスが「本番環境」になったこと、公開後に再接続して手動同期が成功することを実環境で確認しました。
- **7日経過後の実測は未完了です。** 2026-12-13 以降に定期同期が成功しているかを確認してください。7日失効が再発した場合は、次回の Cron が `authRequired: true` にし、`/sync/setup` に再接続バナーが出ます。
- Testing に戻すと7日制限が再発します。公開後も、Google アカウントのパスワード変更、6か月間未使用、ユーザーによる取り消しでは refresh token が失効します。

認証停止の検知:

- `/sync` の JSON に `authRequired`、`lastSuccessAgeHours`、`needsAttention` があります。`needsAttention` は認証エラー、または全件成功が3時間以上ない場合に `true` です。
- `/sync/setup` は、認証エラー時に再接続バナーを、全件成功が3時間以上ない場合に警告を表示します。
- メールや Push の外部通知は実装していません。所有者が `/sync/setup` を開いて確認する運用です。通知が必要な場合は、Cloudflare のアラートや外部 Webhook を別途設定してください。

## 10. トラブルシューティング

| 症状 | 確認すること |
|---|---|
| `/sync/setup` が 403 | Access アプリに `/sync` と `/oauth/google` の public hostname を追加したか。`ACCESS_AUD` が一致しているか |
| Google で `redirect_uri_mismatch` | OAuth クライアントのリダイレクト URI が `https://.../oauth/google/callback` と完全一致しているか |
| `invalid_grant` / 同期が止まる | `/sync` の `authRequired` と `lastError` を確認。`/sync/setup` から再接続する。Testing のままなら7日で失効するため、In production に公開する（`/home` と `/privacy` を設定） |
| フォルダが見つからない | `GOOGLE_DRIVE_FOLDER_ID` はこのアプリが作成したフォルダか。削除した場合は自動再作成される |
| 一部の日・活動が欠ける | レート制限や CPU 制限。次回の Cron が再試行する。`lastError` を確認 |
| 同期が始まらない | `/sync` の `enabled` が true か。Google が connected か。Cron Trigger がデプロイされているか |
| CPU 制限で失敗する | Workers Paid にする。`SYNC_MAX_DAYS_PER_RUN` / `SYNC_MAX_ACTIVITIES_PER_RUN` を下げる |

## 11. この実装の検証状況

- 単体・結合テスト（Garmin と Google Drive をモック）で、日次・活動・週次・月次の出力、冪等更新、GPS 除外、Access ガード、OAuth URL、無効時のスキップ、今日から遡るバックフィルを確認済み。
- 2026-11-29 に実環境で確認:
  - Google Cloud プロジェクト、Google Drive API、External / Testing の同意画面、テストユーザー、Web OAuth クライアントを作成。
  - Worker に Google secrets を登録し、Access アプリに `/sync` と `/oauth/google` を追加。
  - `/sync/setup` から Google Drive を接続し、同期を有効化。実 Garmin データを `Garmin` フォルダへ書き込み、`daily/`、`activities/`、`weekly/`、`monthly/`、`latest-summary.md`、`README.md` を確認。
  - 無料枠で「7 日 / 3 活動」は 50 サブリクエスト上限で失敗し、「3 日 / 1 活動」で成功。
  - ChatGPT Plus（web）の Google Drive 連携から `latest-summary.md` を読み、ランニング・睡眠・HRV・週間距離の分析ができた。この検証で週次集計のバグが見つかり、修正済み。
- ChatGPT の**スマホアプリ**からも、同じアカウントの Google Drive 連携で `Garmin` フォルダを参照し、最新ランニング・睡眠/HRV・週間距離を分析できることを確認しました（2026-12-01、実機）。
- 2026-12-06 に、同意画面の本番公開用に `/home` と `/privacy` を追加し、Google Auth Platform のブランディングに設定して **対象 → アプリを公開** を実行しました。公開ステータスが「本番環境」になったこと、公開後に再接続して手動同期が `{"status":"ok","days":3,"activities":1,"files":12}` で完了したことを実環境で確認しています。7 日ごとの再接続は不要になりました。
- 本番公開後は、公開前に発行されたリフレッシュトークンが残っていると 7 日で切れるため、一度だけ `/sync/setup` から再接続してください。
- 2026-12-07 に、90日バックフィルの途中でも最新の未同期アクティビティが過去の未同期より先に同期されること、`latest-summary.md` の `Details` が最新活動を `complete`、未完了の古い活動を `pending` と表示することを実環境で確認しました。健康値そのものはここには記録しません。
