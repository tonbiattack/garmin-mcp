# Workers KV の書き込み削減

Issue #25 の調査と対応。Drive 同期が無料枠の KV 書き込みをどれだけ使うか、どこを減らしたかをまとめる。

最終確認: 2026-12-01（コードとテスト）。ダッシュボードの実測値は 2026-11-29 UTC。

## 1. 書き込み箇所の全数

`src/` 内の `SYNC_KV` / `OAUTH_KV` への `put` / `delete` は次のとおり。

| キー | 場所 | 書き込みのタイミング | 通常の回数 |
| --- | --- | --- | --- |
| `sync:state` | `src/sync/state.ts` `saveState` | 同期の開始、日次バッチ後、活動バッチ後、終了時 | 1回の同期につき4回 |
| `sync:lock` | `src/sync/state.ts` `acquireLock` / `releaseLock` | 同期の開始（put）と終了（delete） | put 1回、delete 1回 |
| `drive:folders` | `src/sync/drive.ts` `ensureFolder` | フォルダ構成が変わった時だけ | 通常0回。初回や新規フォルダ作成時のみ |
| `google:tokens` | `src/sync/google.ts` `saveTokens` | アクセストークンの更新時 | 約1時間に1回 |
| `google:state:<uuid>` | `src/sync/google.ts` `createGoogleAuthUrl` | Google 接続を開始した時だけ | 接続時のみ |
| Garmin トークン | `src/garmin/client.ts` | Garmin の24時間トークンを取得した時 | 約1日1回（`OAUTH_KV`） |

`sync:state` の内訳は、開始時の `lastAttemptAt`、日次バッチのカーソル、活動バッチの `syncedActivityIds`、終了時の `lastSuccessAt` / `counts`。

## 2. 同期1回あたりの書き込み（変更後）

ウォームな状態（フォルダキャッシュあり、Google トークンが有効）で:

| 項目 | 書き込み |
| --- | --- |
| `sync:state` | 4 |
| `sync:lock` | 1（put） |
| `drive:folders` | 0 |
| `google:tokens` | 0（有効期限内） |
| 合計 | **5** |

テスト `writes sync state and the folder cache only when they change` が、2回目の同期で `drive:folders` が0回、`sync:state` が4回、合計5回であることを固定している。

本番実測（2026-11-30 13:15 JST、デプロイ後の手動同期1回）:

| 指標 | 前 | 後 | 差分 |
| --- | --- | --- | --- |
| 書き込み | 93 | 98 | **+5** |
| 削除 | 5 | 6 | +1（ロック解放） |
| 読み取り | 198 | 236 | +38 |

日次チャートは `garmin-mcp-sync-kv`、2026-11-30 の値。書き込みの+5は `sync:state` 4回＋`sync:lock` 1回で、テストの内訳と一致する。Google トークンは有効期限内だったため更新されていない。

通常運転日（cron 24回、手動なし）の見込み:

```
5 × 24 = 120
+ Google トークン更新 約24
+ Garmin トークン 1
= 約145回/日
```

目標の200回/日以下に収まる。デプロイや backfill が重なる日も、フォルダキャッシュが温まっていれば1回あたり5回のまま。新規フォルダ作成時だけ `drive:folders` が増える。

## 3. 変更前の内訳

ダッシュボード（2026-11-29 UTC）では `garmin-mcp-sync-kv` に書き込み562回/日、キーは3件だけだった。

- `drive:folders`: `ensureFolder` がアップロードのたびに無条件で `put` していた。1回の同期で約10ファイルを書くため、**10回以上/同期**（約240〜300回/日）がここに含まれていた。
- `sync:state`: 日次3回＋活動1回＋開始・終了・backfill完了で、**6〜8回/同期**（約150〜190回/日）。
- `google:tokens`: 約24回/日。
- `sync:lock`: 24回/日。

合計が約560回/日に達していた。2026-11-30 13:17 JST 時点の日次書き込みは98回で、そのうち93回はデプロイ前（旧コードのcron 4回、約23回/同期）だった。デプロイ後の手動同期1回は+5回。

## 4. 実装した削減

### `drive:folders` は変更時だけ書く

`ensureFolder` はキャッシュを読み、変更があった時だけ `put` する。`rootFolder` も直接書かず、呼び出し元が差分を判定する。これでウォーム時は0回。

### `sync:state` はバッチ単位のチェックポイントに集約

- 日次: 1日ごとではなく、日次バッチの終了時に1回
- 活動: 1件ごとではなく、活動バッチの終了時に1回
- backfill 完了は日次チェックポイントに同梱

再開性とのトレードオフ:

- カーソルはバッチ終了時に保存する。クラッシュすると、そのバッチで既にアップロードした最大3日分を再取得する。ファイルは日付キーで冪等なので重複しない。
- 失敗した日はカーソルを進めないため、次回その日から再試行する。
- 活動は `syncedActivityIds` をバッチ終了時に保存する。クラッシュ時は同じ活動を再取得するが、ファイル名は活動IDで冪等。
- 「部分失敗からの再開」は壊れない。失うのは最大1バッチ分の再取得時間だけ。

### そのままにしたもの

- `sync:lock`: 同時実行を防ぐため必要。put 1回/同期。
- `google:tokens`: 実際に更新した時だけ書く実装のまま。アクセストークンは1時間で切れるため、約24回/日は残る。
- Garmin トークン: 24時間有効なので約1回/日。

## 5. 確認方法

### テスト

```bash
pnpm test -- --run test/sync.spec.ts
```

`writes sync state and the folder cache only when they change` が、ウォーム時の書き込みを5回に固定する。

### 本番ダッシュボード

Cloudflare ダッシュボード → Workers & Pages → KV → `garmin-mcp-sync-kv` → Metrics。日次チャートの書き込み数で確認する。月間サマリーと日次チャートは集計方法が違うため、**日次チャート側**で揃える（Issue #25 の補足）。

目安:

- 通常日: 120〜150回
- 新規フォルダ作成や backfill のある日: 数回増えるが、200回を大きく超えない
- Google の再認証（7日ごと）や手動同期が重なる日: `google:tokens` が数回増える

## 6. 注意

- この削減は書き込み回数のみを対象にしている。読み取り（約1,330回/日）は無料枠100,000回/日に対して余裕がある。
- 有料プランへの変更は行っていない。
- 秘密値（Garmin キー、Google クライアントシークレット、トークン）はログやテスト fixture に出していない。
