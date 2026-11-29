# 心拍ゾーンの基準と境界値

Garmin の心拍ゾーンは「どの基準で、どの境界値で分類したか」を知らないと意味が変わる。このドキュメントは、このリポジトリが取得できる情報と取得できない情報、検証済みの読み取り方をまとめる。

最終確認: 2026-11-29（Garmin Connect Personal API と Forerunner 165 Music の実 FIT ファイル）

数値例はすべて匿名化した例であり、実在のアカウントの値ではない。

## 1. 結論

- **設定は API から取得できる。** `GET /biometric-service/heartRateZones/v2` が `trainingMethod`、各ゾーンの下限、使用中の最大心拍数・安静時心拍数・乳酸閾値心拍数を返す。種目別設定があれば種目ごとに返る。
- **活動時点の設定は FIT ファイルに入っている。** `session` の `time_in_zone` メッセージに、その活動を記録した時点の基準と境界値が記録されている。API が返す「現在の設定」とは一致しないことがある。
- FIT の `timeInHrZone` は **index 0 が「ゾーン1未満」**、index 1〜5 がゾーン1〜5。index 0 をゾーン1として読むと1つずつずれる。
- そのため、この実装は **活動時点の設定で分類し、現在の設定と比較して一致・不一致を明示する**。設定を書き換えることはない。

## 2. API で取得できること（実測）

`https://personal.connectapi.garmin.com` に対して確認した。

| パス | 結果 |
| --- | --- |
| `/biometric-service/heartRateZones/v2` | 200。設定の配列 |
| `/biometric-service/heartRateZones` | 404 |
| `/biometric-service/heartRateZones/DEFAULT` | 404 |
| `/userprofile-service/userprofile/settings` | 200（表示設定のみ。心拍ゾーンなし） |
| `/userprofile-service/userprofile/user-settings` | 404 |
| `/biometric-service/biometric/user-settings` | 404 |

`/biometric-service/heartRateZones/v2` の1要素は次の形（値は例）。

```json
{
  "trainingMethod": "HR_MAX",
  "sport": "DEFAULT",
  "zone1Floor": 95,
  "zone2Floor": 114,
  "zone3Floor": 133,
  "zone4Floor": 152,
  "zone5Floor": 171,
  "maxHeartRateUsed": 190,
  "restingHeartRateUsed": 60,
  "lactateThresholdHeartRateUsed": null,
  "restingHrAutoUpdateUsed": false
}
```

- `trainingMethod` は `HR_MAX`（最大心拍数の%）、`HR_RR`（予備能の%）、`LACTATE_THRESHOLD`（乳酸閾値の%）、`CUSTOM`（カスタム）。
- `sport` は `DEFAULT` のほか、種目別設定があれば `RUNNING` などが並ぶ。`DEFAULT` だけなら全種目共通。
- `restingHeartRateUsed` は **ゾーン計算に使っている安静時心拍数**であり、Garmin が計測した安静時心拍数とは限らない。ここが実測と離れていると、体感とゾーンがずれる原因になる。
- このエンドポイントは `garmin_get_heart_rate_zones` ツールとしても公開している。

## 3. FIT に記録されていること

`time_in_zone`（FIT メッセージ 216）の `session` メッセージに次が入る。

| フィールド | 内容 |
| --- | --- |
| `timeInHrZone` | 秒数の配列。**index 0 はゾーン1未満**、index 1〜5 がゾーン1〜5 |
| `hrZoneHighBoundary` | bpm の配列。**各ゾーンの下限**が並び、最後の値が最大心拍数 |
| `hrCalcType` | `percentMaxHr` / `percentHrr` / `percentLthr` / `custom` |
| `maxHeartRate` | 記録時点の最大心拍数 |
| `restingHeartRate` | 記録時点のゾーン計算用安静時心拍数 |
| `thresholdHeartRate` | 乳酸閾値心拍数（設定されている場合） |

### 実データでの確認（匿名化した例）

%HRmax・5ゾーン・最大心拍数 190 bpm の活動なら、FIT は次のようになる。

```
hrZoneHighBoundary = [95, 114, 133, 152, 171, 190]
timeInHrZone       = [20, 45, 640, 4600, 0, 0, 0]   (秒)
```

Garmin Connect の活動ページは同じ活動を次のように表示する。

| 表示 | 範囲 | 時間 |
| --- | --- | --- |
| ゾーン1（リラックス） | 95–113 bpm | 0:45 |
| ゾーン2（イージー） | 114–132 bpm | 10:40 |
| ゾーン3（モデレート） | 133–151 bpm | 1:16:40 |
| ゾーン4（ハード） | 152–170 bpm | 0:00 |
| ゾーン5（エキスパート） | 171–190 bpm | 0:00 |

対応は `timeInHrZone[1..5] = ゾーン1..5`、`hrZoneHighBoundary[0..4] = 各ゾーンの下限`、`hrZoneHighBoundary[5] = 最大心拍数`。`timeInHrZone[0]` はゾーン1未満で、Garmin Connect はこの行を表示しない。

境界の導出も一致する。最大心拍数 190 bpm の 50/60/70/80/90 % は 95 / 114 / 133 / 152 / 171 で、各ゾーンの上限は次の下限 -1、最上位は最大心拍数そのもの。

**index 0 をゾーン1として読むと、すべてのゾーンが1つ上にずれる。** 以前の実装はこの誤りがあり、Garmin がゾーン3とする活動を「ゾーン4」と表示していた。

## 4. 記録時点の設定と現在の設定

FIT に入っているのは記録時点の設定である。同じアカウントでも活動によって最大心拍数が違う値を記録していた（例: ある活動は 190、別の活動は 192）。これは設定が変わったことを意味する。

そのため出力では、FIT の値を「その活動の分類」として示し、API の現在値と比べて次を明示する。

- 一致 → 現在も同じ境界
- 不一致 → 記録後に設定が変わった。Garmin は過去の活動を再分類しない。出力は記録時の値を保つ
- API が取得できない → 不明と書く（推測しない）

種目別設定の有無も API の `sport` で判定できる。`DEFAULT` だけなら全種目共通、`RUNNING` などがあれば種目別。ただし FIT 側には「どの設定を使ったか」の種目情報は入っていないため、FIT の値が種目別設定由来かは API の該当種目と突き合わせて判断する。

## 5. 出力での扱い

Google Drive の活動 Markdown には次を出す。

- ゾーン表（ゾーン1〜5、範囲、時間）。ゾーン1未満の時間があれば `below 1` 行として表示
- `Basis:` 行（基準、最大心拍数、必要なら乳酸閾値心拍数）。出典は FIT
- `Current Garmin settings:` 行（現在の設定と、一致・不一致・不明）

取得できない場合は捏造しない。

- `time_in_zone` がない → 「No heart-rate zone data in the file.」
- 境界値がない → ゾーン番号を推測せず「rows cannot be labelled」と表示し、生値は details JSON に残す
- `hrCalcType` が未知 → `unknown basis` と表示し、生の値を併記
- API が設定を返さない → 「Current Garmin settings: unavailable」

## 6. 体感とゾーンがずれるとき

切り分けの順序は次のとおり。

1. **出力のゾーン番号と範囲が Garmin Connect と一致するか。** 一致しなければ解析の問題（このリポジトリでは修正済み）。
2. **`restingHeartRateUsed` と `maxHeartRateUsed` が実態と合っているか。** `%HRmax` なら最大心拍数、`%HRR` なら最大心拍数と安静時心拍数の両方が効く。安静時心拍数が実測より高い値で固定されていると、%HRR ではゾーンがずれる。
3. **`trainingMethod` が意図した基準か。** `HR_MAX` と `HR_RR` と `LACTATE_THRESHOLD` では同じ心拍数でもゾーンが変わる。
4. **記録時点と現在で設定が変わっていないか。** 出力の `Current Garmin settings` 行で確認する。

設定を直す場合は Garmin Connect アプリで行う。このリポジトリは設定を自動変更しない。最大心拍数を年齢から推定して上書きすることもしない。

## 7. Garmin Connect アプリでの設定確認

Web の Garmin Connect はデバイス設定を表示しない（「Garmin Connect アプリを使用してデバイス設定を管理します」と表示される）。次のいずれかで確認する。

1. **Garmin Connect モバイルアプリ**
   - デバイス → ユーザー設定（または心拍数ゾーン）→「心拍数ゾーン」
   - 基準（最大心拍数 / 安静時心拍数からの予備能 / 乳酸閾値心拍数 / カスタム）と各ゾーンの下限を確認
2. **デバイス本体**
   - 設定 → ユーザープロフィール → 心拍数ゾーン
3. **活動ページの表示**
   - 活動 → 心拍数チャート →「ゾーン」タブ →「各ゾーンの時間」

## 8. 注意

- 心拍ゾーンは設定に依存する分類であり、運動強度そのものの測定ではない。単独で「高強度だった」と断定しない。
- 最大心拍数を年齢から推定して既存ゾーンを上書きしない。
- Garmin の設定を API から変更しない。
