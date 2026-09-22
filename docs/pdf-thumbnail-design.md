# PDFサムネイル生成機能 設計

現在、一覧([web/index.html](../web/index.html)/[web/app.js](../web/app.js))はタイトル・属性のみの表示で、サムネイル画像が無い。#27で検討済みの通り、**サーバー側(Lambda)でPDF 1ページ目をラスタライズしてS3に保存し、CloudFrontで配信する**方針で設計を詰める。

## 方針

- 追加するネイティブバイナリはGhostscript1つのみ(1ツールで完結させる。Poppler等は使わない。理由は決定事項1)
- サムネイル生成の失敗は、PDF本体のアップロード・`confirmed`化を一切妨げない(決定事項2で構成上も保証する)
- 既存のLambda(`issue-upload-url`・`update-manifest`)の挙動・レイテンシに影響を与えない
- `objects/*`の配信(CloudFront・キャッシュ・CORS)は変更しない。サムネイルもこの配下に置き、そのまま乗せる

## 全体構成

```mermaid
flowchart LR
    Uploader["ブラウザ / CLI"]

    subgraph Storage["S3"]
        DataBucket["Data Bucket<br/>objects/{id}.pdf<br/>objects/{id}-thumb.jpg (NEW)<br/>manifest.json"]
    end

    subgraph Compute["Lambda"]
        UpdateFn["update-manifest<br/>(既存・変更なし)"]
        ThumbFn["generate-thumbnail (NEW)<br/>Ghostscript Layer"]
    end

    Operator["運用者(手動、バックフィル用)"]

    Uploader -- "PUT objects/{id}.pdf" --> DataBucket
    DataBucket -- "① S3 ObjectCreated:Put(既存)" --> UpdateFn
    UpdateFn -- "② pending→confirmed" --> DataBucket
    UpdateFn -- "③ invoke(非同期,fire-and-forget)<br/>{id}" --> ThumbFn
    ThumbFn -- "④ GetObject(元PDF)" --> DataBucket
    ThumbFn -- "⑤ gsでラスタライズ" --> ThumbFn
    ThumbFn -- "⑥ PutObject(サムネイル)" --> DataBucket
    ThumbFn -- "⑦ thumbnailKeyを書込み" --> DataBucket
    Operator -. "手動invoke(バックフィル)" .-> ThumbFn

    classDef new fill:#dcf0e8,stroke:#0e7d5f,color:#075c45;
    class ThumbFn new;
```

緑色(`generate-thumbnail`)が新規。`update-manifest`本体・`objects/*`配信・`manifest.json`配信は変更しない。

## 決定事項

### 1. 使用するツール/Lambda Layer

Node.jsに実用的な純粋JSのPDFラスタライザは無いため、ネイティブバイナリをLambda Layerとして持ち込む。

- **案A(採用)**: **Ghostscript**を[shelfio/ghostscript-lambda-layer](https://github.com/shelfio/ghostscript-lambda-layer)の**公開Layer ARN**で利用する。`gs`コマンド1つで「PDFのページ指定ラスタライズ→JPEG出力」が完結する
- 案B: Poppler(`pdftoppm`)を使う
- **採用理由・検証結果**:
  - shelfioのLayerは**ビルド不要で参照できる公開ARN**を提供している。実際にこの環境のAWS認証情報で`aws lambda get-layer-version`を叩いて存在を確認済み(2026-09-22時点):
    - x86_64: `arn:aws:lambda:ap-northeast-1:764866452798:layer:ghostscript:20`(Ghostscript 10.06.0、CodeSize 約13.4MB)
    - arm64: `arn:aws:lambda:ap-northeast-1:764866452798:layer:ghostscript-arm64:2`(同バージョン、約13.6MB)
    - バイナリは`/opt/bin/gs`に置かれる。リポジトリ自体はMITライセンス
    - 確認に使ったコマンド(実装時にバージョンが進んでいたら同じ要領で最新版を確認する): `aws lambda get-layer-version --layer-name arn:aws:lambda:ap-northeast-1:764866452798:layer:ghostscript --version-number <N> --region ap-northeast-1`(存在しないバージョンは`AccessDeniedException`になるので、200が返る最大の番号を探す)
  - 比較したPoppler側(例: [jeylabs/aws-lambda-poppler-layer](https://github.com/jeylabs/aws-lambda-poppler-layer))は、GitHub Releasesの zip を**自分でLayerとして発行する**運用で、最終更新も2023年9月と確認できた範囲では古い。公開ARNを参照するだけで済むGhostscript側の方が、運用の手間(自分でLayerを発行・維持する必要が無い)・鮮度の両面で有利
  - Ghostscript本体はAGPL-3.0(Artifex Software)。別プロセスとして`gs`バイナリを呼び出すだけ(コードをリンクしない)であり、一般的にAGPLの著作権条件が呼び出し元コード(本リポジトリ)に及ぶ使い方ではないが、ライセンス上の懸念があれば実装着手前に確認する
- **実装時の要確認事項**: Layerのバージョン番号は上記コマンドで実装時に再確認し、その時点の最新版をCDKコードに固定する(Layer ARNはバージョンを省略できないため)

### 2. どのLambdaで、どうトリガーするか

- **検討した案A(不採用)**: `update-manifest`と同じ`objects/*.pdf`への`s3:ObjectCreated:Put`をトリガーに、専用の新規Lambdaを**もう1つ**S3イベント通知に登録する
  - **不採用の理由(技術的に不可)**: S3のイベント通知は、同一イベント種別に対して**prefix/suffixが重複する複数の通知先を登録できない**(“Configuration is ambiguously defined”エラーになる)。`update-manifest`と全く同じ`prefix: "objects/", suffix: ".pdf"`で2つ目のLambda通知を追加することはできない
- **案B(採用)**: 専用Lambda `generate-thumbnail`を新設するが、S3には登録せず、**`update-manifest`が`confirmed`への更新に成功した直後に、Lambdaの非同期invoke(`InvocationType: Event`、fire-and-forget)で`generate-thumbnail`を呼び出す**
- 案C: `update-manifest`自身にGhostscript呼び出しを組み込み、Lambdaを増やさない
- **採用理由**: 案Bは、既存の`update-manifest`の役割(S3イベント→confirm)を変えずに済み、Ghostscript Layer・大きめのメモリ/タイムアウト/一時ストレージ(決定事項6)・専用の最小権限(決定事項5)を、重い処理を行う`generate-thumbnail`側だけに閉じ込められる。これは本リポジトリの「1 Lambda 1責務」という既存の構成(`issue-upload-url`/`update-manifest`/`cleanup-pending`/`delete-pdf`/`update-metadata`)にも合う
  - 案Cとの比較: `confirmed`への更新はサムネイル生成より先に書き込まれるため、一覧のポーリング([web/app.js](../web/app.js)・`scripts/upload.sh`)から見た「反映」の速さは案B・Cで変わらない(`manifest.json`への書き込みタイミングで決まり、Lambda呼び出し全体の完了を待つ処理はどこにも無いため)。それでも案Bを採るのは、Ghostscript Layerの追加・メモリ/タイムアウトの引き上げ(決定事項6)を`update-manifest`本体には一切持ち込まず、既存の権限([pdf-archive-stack.ts](../cdk/lib/pdf-archive-stack.ts)で`grantRead`+`grantPut`のみに絞っている設計)や挙動を変えたくないため
- **失敗の非伝播**: `update-manifest`から`generate-thumbnail`への invoke 呼び出し自体は`try/catch`で囲み、失敗(スロットリング等)してもログに残すだけで`update-manifest`のハンドラを失敗させない(`confirmed`化は既に完了しているため)。invokeは、そのS3イベントで**実際に`pending`→`confirmed`の遷移が起きた場合のみ**行う(既に`confirmed`だった場合や、`update-manifest`のS3イベント再送では呼ばない。[update-manifest/handler.ts](../lambda/update-manifest/handler.ts)の`confirmEntry`が返す真偽値で判定できる)
- `generate-thumbnail`自身の失敗(Ghostscriptのエラー・タイムアウト等)は`manifest.json`に一切書き込まないだけで、`update-manifest`側の非同期invoke(fire-and-forget)には伝わらない。構成そのものによって「サムネイル生成の失敗がPDF本体のアップロードを妨げない」が保証される(決定事項の冒頭の方針)
- 非同期Lambda invokeも失敗時に自動リトライされるため、`update-manifest`と同様に`onFailure`をSQS DLQ(専用)に向ける
- **権限**: `update-manifest`に`generateThumbnailFn.grantInvoke(updateManifestFn)`で`lambda:InvokeFunction`のみを追加する(他の権限は変更しない)

### 3. 保存先キー命名規則

- `objects/{id}-thumb.jpg`。既存の`objects/{id}.pdf`と衝突せず、CloudFrontの`objects/*`ビヘイビア(GET/HEAD、CORS許可、365日キャッシュ)にそのまま乗る。追加のCDK変更は不要
- Content-Typeは`image/jpeg`を明示してPutObjectする(既存の`issue-upload-url`がPDFの`Content-Type`を明示しているのと同じ理由)

### 4. `manifest.json`のスキーマ変更

`ManifestEntry`([lambda/common/manifest.ts](../lambda/common/manifest.ts))に`thumbnailKey?: string`を追加する(トップレベル。`attributes`配下ではなく、`size`・`confirmedAt`と同様にシステムが管理する値として扱う)。

- 生成前・生成失敗のエントリは単にこのキーを持たない。Web側はキーの有無だけで表示を切り替える(決定事項7)。別途「生成失敗」フラグは持たない(失敗は再実行(決定事項8)で解消するものであり、恒久的な状態として管理する意味が薄いため)
- 既存エントリ(このフィールドを持たない)は`thumbnailKey === undefined`として扱われ、後方互換になる

### 5. `generate-thumbnail`の権限(最小権限)

| 対象 | 権限 |
|---|---|
| `objects/*` | `s3:GetObject*`(元PDFの取得)+`s3:PutObject*`(サムネイルの保存) |
| `manifest.json` | 読み取り・書き込み(`updateManifest`が使用。`grantRead`+`grantPut`。削除は付与しない) |

- 呼び出し(非同期invoke・手動invoke(決定事項8)いずれも)のペイロードは`{ "id": "<32桁hex>" }`のみとする。`delete-pdf`と同じ考え方で、キーは呼び出し元から受け取らず`manifest.json`のエントリの`key`を使い、`objects/{id}.pdf`と一致することを確認してから読み込む([delete-pdf/handler.ts](../lambda/delete-pdf/handler.ts)の同種のチェックを踏襲)。一致しない場合は何もせず終了する(ログに記録するのみ。呼び出し元が待っていない非同期処理のため、エラーを返す相手がいない)
- 対象エントリが`confirmed`でない場合も同様に何もしない(通常は`update-manifest`からの呼び出しなので起こらないが、手動invoke(決定事項8)で誤ったidを渡した場合の防御)

### 6. Lambdaのリソース設定

500MBまでのPDFを扱う([docs/pdf-distribution-design.md](pdf-distribution-design.md)セクション1)前提で、他のLambda(256MB/10秒、デフォルトのアーキテクチャ・ランタイム)より大きめに設定する。

| 項目 | 値 | 理由 |
|---|---|---|
| メモリ | 1536MB | Ghostscriptのラスタライズ用。Lambdaはメモリに比例してCPUも増えるため速度にも効く |
| タイムアウト | 3分 | 500MBのPDFのダウンロード+ラスタライズを見込む |
| 一時ストレージ(`ephemeralStorageSize`) | 2048MB | デフォルトの512MBでは500MBのPDFを`/tmp`に保存しきれない(ダウンロードした元PDF+出力するJPEGの両方を置く分の余裕を見る) |
| アーキテクチャ | `Architecture.ARM_64` | 他のLambda(デフォルトのx86_64のまま)とは別に明示指定。Graviton2の方が価格性能比で有利({/opt/bin/gs}に対応するarm64版Layerが決定事項1の通り東京リージョンに存在する) |
| ランタイム | `Runtime.NODEJS_20_X`を明示指定 | shelfioのLayerがNode.js 20.x/Amazon Linux 2023での動作を明記しているため、他のLambdaのようにCDKのデフォルト解決に任せず、検証済みの組み合わせに固定する |

- **未検証の前提**: 500MBのPDFを丸ごとダウンロードしてからラスタライズする設計にしている(`gs`はローカルファイルパスを読むため、S3から部分取得だけで1ページ目を描画する方法は無い。PDFの構造を解析して該当ページ相当のバイトだけ抜き出す方法も考えられるが、アップロード頻度の低い個人用アーカイブでそこまでの実装コストをかける価値が無いため採用しない)。上記の数値は根拠のある見積もりだが実測ではないため、**実装時に実際のファイルで計測し調整する**
- Ghostscriptの呼び出し例(`-dFirstPage=1 -dLastPage=1`で1ページ目のみ処理、`-r100`で解像度を指定。用紙サイズに応じて出力の縦横px数は変わるが、表示側はCSSで縮小するため問題ない。歪みを避けるため`-g`(固定ピクセル数)は使わない):
  ```sh
  /opt/bin/gs -dBATCH -dNOPAUSE -dQUIET -dSAFER \
    -sDEVICE=jpeg -dJPEGQ=80 -r100 \
    -dFirstPage=1 -dLastPage=1 -dUseCropBox \
    -o /tmp/{id}-thumb.jpg /tmp/{id}.pdf
  ```
  `-dSAFER`はGhostscript 9.50以降デフォルトで有効(指定しても無害)だが、外部から受け取った(=信頼できない)PDFを処理するという性質上、意図を明示するために明記する

### 7. Web側の表示

- `web/app.js`の`renderItem`で、`item.thumbnailKey`があれば`<img src="/${item.thumbnailKey}" loading="lazy">`を項目内に表示する。無ければ何も表示しない(空白ではなく、タイトル・属性のみの現行レイアウトのまま。プレースホルダー画像は追加の画像アセットが要るため用意しない)
- 一覧のレイアウトを、サムネイルがある項目は左に画像・右にタイトル/属性/操作ボタンという横並びに変える(`.item`を`display: flex`に)。サムネイルが無い項目は現行のまま(画像領域が無いだけ)なので、混在しても崩れない
- `<img>`には固定の`width`(例: 96px)とCSSの`aspect-ratio`程度の指定に留め、実際の画像サイズ(決定事項6の通りページサイズにより縦横比が変わる)は`object-fit: contain`で収める

### 8. 既存PDFへのバックフィル

- 自動のバックフィル機構(既存エントリを一括で処理するLambda・スケジュール等)は作らない。現時点の登録数は少なく、将来的に増えても単独運用者が把握できる範囲であるため、過剰な作りこみになる
- `generate-thumbnail`は決定事項2の通りペイロードが`{ "id": "..." }"`だけで完結するため、**`cleanup-pending`と同じ要領で運用者が手動invokeすれば足りる**。README に、`thumbnailKey`を持たない`confirmed`エントリのidを`manifest.json`から一覧して、1件ずつ`aws lambda invoke --function-name pdf-archive-generate-thumbnail --payload '{"id":"..."}'`する手順を追記する(実装Issueで対応)

## テスト方針

- `lambda/generate-thumbnail/handler.ts`に`createHandler(...)`(S3・Ghostscriptの呼び出しを引数で受け取れる形にし、実際のバイナリ実行は本物のGhostscriptが無いテスト環境では実行しない。`execFile`をラップした関数を依存として注入し、偽実装で「gsに正しい引数で呼ばれたか」「その出力(ダミーファイル)がPutObjectされるか」を検証する)、`index.ts`に配線(`cleanup-pending`・`delete-pdf`と同じ構成)を置く
- `handler.test.ts`: 正常系(サムネイル生成・`thumbnailKey`書き込み)、`key`不一致・`pending`エントリでの無処理、Ghostscript実行失敗時に`manifest.json`を書き換えないこと、他の属性を保持すること
- `update-manifest`側: `pending`→`confirmed`の遷移時のみ`generate-thumbnail`をinvokeすること、既に`confirmed`だった場合(S3イベント再送)はinvokeしないこと、invoke失敗(モック)が`update-manifest`のハンドラ自体を失敗させないことを、偽Lambdaクライアントで検証する
- `cdk/test/pdf-archive-stack.test.ts`: `generate-thumbnail`のメモリ・タイムアウト・一時ストレージ・アーキテクチャ・Layerのアタッチ、権限の最小性(`objects/*`のGet/Put、`manifest.json`のGet/Put、DeleteObjectを持たないこと)、`update-manifest`が`generate-thumbnail`への`InvokeFunction`のみを持つこと、S3イベント通知が引き続き`update-manifest`1つだけであること
- 実機確認: 実際にPDFをアップロードし、①数秒〜数十秒後に`manifest.json`に`thumbnailKey`が付くこと、②一覧にサムネイルが表示されること、③意図的に壊れたPDF(または`gs`が失敗するような入力)で`confirmed`化自体は成功しサムネイル無しで一覧に出ること、④バックフィルの手動invoke手順、を確認する

## 実装Issueの作業内容(案)

- CDK: `generate-thumbnail`Lambda(Layer・メモリ/タイムアウト/一時ストレージ/アーキテクチャ/ランタイム。決定事項1・6)、最小権限(決定事項5)、DLQ、`update-manifest`への`generateThumbnailFn.grantInvoke`・環境変数の追加
- `update-manifest`: `confirmEntry`が遷移を起こした場合のみ、`generate-thumbnail`を非同期invoke(try/catchで囲む。決定事項2)
- `lambda/generate-thumbnail`の実装(id検証、S3ダウンロード、Ghostscript呼び出し、S3アップロード、`manifest.json`更新)とテスト
- `lambda/common/manifest.ts`に`ManifestEntry.thumbnailKey?: string`を追加(決定事項4)
- Web: サムネイル表示(決定事項7)
- READMEにバックフィル手順を追記(決定事項8)
- CDK・Lambdaのテストを追加、実機確認

## 参照

- [docs/pdf-distribution-design.md](pdf-distribution-design.md) — 全体設計(500MBまでのPDFという前提)
- [docs/delete-pdf-design.md](delete-pdf-design.md) — idから検証済みキーを導出する既存パターン
- [lambda/update-manifest/handler.ts](../lambda/update-manifest/handler.ts) — 既存の確認Lambda(`confirmEntry`)
- [lambda/cleanup-pending/handler.ts](../lambda/cleanup-pending/handler.ts) — 手動invokeで運用するLambdaの既存パターン
- [lambda/common/manifest.ts](../lambda/common/manifest.ts) — ETagによる楽観的排他制御の既存実装
- [shelfio/ghostscript-lambda-layer](https://github.com/shelfio/ghostscript-lambda-layer) — 採用するLambda Layer
- [cdk/lib/pdf-archive-stack.ts](../cdk/lib/pdf-archive-stack.ts)
