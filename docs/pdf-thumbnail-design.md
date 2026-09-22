# PDFサムネイル生成機能 設計

現在、一覧([web/index.html](../web/index.html)/[web/app.js](../web/app.js))はタイトル・属性のみの表示で、サムネイル画像が無い。#27で検討済みの通り、**サーバー側(Lambda)でPDF 1ページ目をラスタライズしてS3に保存し、CloudFrontで配信する**方針で設計を詰める。

## 方針

- 追加するネイティブバイナリはGhostscript1つのみ(1ツールで完結させる。Poppler等は使わない。理由は決定事項1)
- サムネイル生成の失敗は、PDF本体のアップロード・`confirmed`化を一切妨げない(決定事項2で構成上も保証する)
- `update-manifest`の既存のconfirm処理(ロジック・エラーハンドリング)は変更しない。末尾に「生成を非同期で起こす」1行を足すのみに留める(決定事項2)。`issue-upload-url`は変更しない
- `objects/*`の配信(CloudFront・キャッシュ・CORS)は変更しない。サムネイルもこの配下に置き、そのまま乗せる

## 全体構成

```mermaid
flowchart LR
    Uploader["ブラウザ / CLI"]

    subgraph Storage["S3"]
        DataBucket["Data Bucket<br/>objects/{id}.pdf<br/>objects/{id}-thumb.jpg (NEW)<br/>manifest.json"]
    end

    subgraph Compute["Lambda"]
        UpdateFn["update-manifest<br/>(既存。末尾にinvoke呼び出しを1行追加)"]
        ThumbFn["generate-thumbnail (NEW)<br/>Ghostscript Layer"]
    end

    Operator["運用者(手動、バックフィル用)"]

    Uploader -- "PUT objects/{id}.pdf" --> DataBucket
    DataBucket -- "① S3 ObjectCreated:Put(既存)" --> UpdateFn
    UpdateFn -- "② pending→confirmed(既存)" --> DataBucket
    UpdateFn -- "③ invoke(非同期,fire-and-forget,NEW)<br/>{id}" --> ThumbFn
    ThumbFn -- "④ manifest.jsonを読み、key検証・confirmed確認" --> DataBucket
    ThumbFn -- "⑤ GetObject(元PDF)" --> DataBucket
    ThumbFn -- "⑥ gsでラスタライズ" --> ThumbFn
    ThumbFn -- "⑦ PutObject(サムネイル)" --> DataBucket
    ThumbFn -- "⑧ thumbnailKeyを書込み" --> DataBucket
    Operator -. "手動invoke(バックフィル)" .-> ThumbFn

    classDef new fill:#dcf0e8,stroke:#0e7d5f,color:#075c45;
    class ThumbFn new;
```

緑色(`generate-thumbnail`)が新規。`update-manifest`は②までの既存ロジックはそのまま、③のinvoke呼び出しだけを追加する(決定事項2)。`objects/*`配信・`manifest.json`配信・`issue-upload-url`は変更しない。

## 決定事項

### 1. 使用するツール/Lambda Layer

Node.jsに実用的な純粋JSのPDFラスタライザは無いため、ネイティブバイナリをLambda Layerとして持ち込む。

- **案A(採用)**: **Ghostscript**を[shelfio/ghostscript-lambda-layer](https://github.com/shelfio/ghostscript-lambda-layer)の**公開Layer ARN**で利用する。`gs`コマンド1つで「PDFのページ指定ラスタライズ→JPEG出力」が完結する
- 案B: Poppler(`pdftoppm`)を使う
- **採用理由**:
  - shelfioのLayerは**ビルド・自前公開が不要な公開ARN**(`arn:aws:lambda:<region>:764866452798:layer:ghostscript`/`ghostscript-arm64`)を提供している。バイナリは`/opt/bin/gs`に置かれる。リポジトリ自体はMITライセンス
  - 比較したPoppler側(例: [jeylabs/aws-lambda-poppler-layer](https://github.com/jeylabs/aws-lambda-poppler-layer))は、GitHub Releasesのzipを**自分でLayerとして発行する**運用で、最終更新も2023年9月と確認できた範囲では古い。公開ARNを参照するだけで済むGhostscript側の方が、運用の手間(自前でLayerを発行・維持する必要が無い)・鮮度の両面で有利
  - Ghostscript本体はAGPL-3.0(Artifex Software)。別プロセスとして`gs`バイナリを呼び出すだけ(コードをリンクしない)で、かつ本プロジェクトは配布物ではなく自分だけで動かす社内(個人)向けサービスであるため、AGPLの著作権条件(改変・配布時のソース公開義務)が発生する使い方ではないと判断し、この点は決定事項として扱う(保留にしない)
- **実際にAWS上に存在することの確認(2026-09-22、この環境のAWS認証情報で実施)**: 東京リージョンに両アーキテクチャとも公開されていることを`aws lambda get-layer-version --layer-name arn:aws:lambda:ap-northeast-1:764866452798:layer:ghostscript[-arm64] --version-number <N> --region ap-northeast-1`で確認済み(存在しないバージョンは`AccessDeniedException`になるため、200が返る最大の番号を探す)。確認時点でx86_64はバージョン20、arm64はバージョン2(いずれもGhostscript 10.06.0、CodeSizeはそれぞれ約13.4MB・約13.6MB)だったが、**この番号は実装時点で必ず同じコマンドで再確認し、その時点の最新版をCDKコードに固定する**(Layer ARNはバージョンを省略できないため。上記の番号はあくまで設計時点の参考値)

### 2. どのLambdaで、どうトリガーするか

- **検討した案A(不採用)**: `update-manifest`と同じ`objects/*.pdf`への`s3:ObjectCreated:Put`をトリガーに、専用の新規Lambdaを**もう1つ**S3イベント通知に登録する
  - **不採用の理由(技術的に不可)**: S3のイベント通知は、同一イベント種別に対して**prefix/suffixが重複する複数の通知先を登録できない**(“Configuration is ambiguously defined”エラーになる)。`update-manifest`と全く同じ`prefix: "objects/", suffix: ".pdf"`で2つ目のLambda通知を追加することはできない
- **検討した案B(不採用)**: バケットのEventBridge通知を有効化し、EventBridge Rule経由で`update-manifest`と`generate-thumbnail`の両方にfan-outする(S3イベントを複数の消費者に送る一般的な方法)
  - **不採用の理由**: この方式だと2つのLambdaが同じS3イベントから**独立して**起動するため、`generate-thumbnail`が`update-manifest`より先に(あるいは同時に)実行され得る。その時点ではまだ`pending`のままなので、決定事項5の「`confirmed`でなければ何もしない」に該当してそのまま終了してしまい、**再試行する仕組みが無いためサムネイルが永遠に作られない**。案Aの制約を回避できても、確認との順序保証を自前で作り直す必要が生じ、複雑さが増す
- **案C(採用)**: 専用Lambda `generate-thumbnail`を新設するが、S3には登録せず、**`update-manifest`が`confirmed`への更新に成功した直後に、Lambdaの非同期invoke(`InvocationType: Event`、fire-and-forget)で`generate-thumbnail`を呼び出す**
- 案D(不採用): `update-manifest`自身にGhostscript呼び出しを組み込み、Lambdaを増やさない
- **採用理由**: 案Cは案Bと異なり「`confirmed`になった後にしか呼ばれない」という順序が構成上保証される。また既存の`update-manifest`の役割(S3イベント→confirm)をほぼ変えずに済み、Ghostscript Layer・大きめのメモリ/タイムアウト/一時ストレージ(決定事項6)・専用の最小権限(決定事項5)を、重い処理を行う`generate-thumbnail`側だけに閉じ込められる。これは本リポジトリの「1 Lambda 1責務」という既存の構成(`issue-upload-url`/`update-manifest`/`cleanup-pending`/`delete-pdf`/`update-metadata`)にも合う
  - 案Dとの比較: `confirmed`への書き込みはサムネイル生成より先に行うため、一覧が「反映」を確認する速さ(`manifest.json`への書き込みタイミングで決まる。一覧自体は初回読み込み時にしか`manifest.json`を取得せず自動更新はしない。ポーリングしているのは`scripts/upload.sh`のみ)は案C・Dで変わらない。それでも案Cを採るのは、Ghostscript Layerの追加・メモリ/タイムアウトの引き上げ(決定事項6)を`update-manifest`本体には一切持ち込まず、既存の最小権限([pdf-archive-stack.ts](../cdk/lib/pdf-archive-stack.ts)で`grantRead`+`grantPut`のみに絞っている設計)を変えたくないため
- **`update-manifest`への追加は最小限にする**: `confirmEntry`は現状`Promise<void>`を返し、「実際に`pending`→`confirmed`の遷移を起こしたか」を呼び出し元に伝えていない([update-manifest/index.ts](../lambda/update-manifest/index.ts))。これを判別できるようシグネチャを変える案も検討したが、**`generate-thumbnail`をべき等にする(決定事項5に追記: 既に`thumbnailKey`があれば何もしない)ことで、この判別自体を不要にする**方が変更が小さい。そのため`update-manifest`の変更は、`event.Records.map(...)`内で各レコードの`confirmEntry(key)`が(例外を投げずに)完了した後、同じ`try/catch`のスコープで`generate-thumbnail`を無条件にinvokeする1行を足すだけにする(`confirmEntry`のシグネチャ・既存ロジックは変更しない)。`confirmEntry`が例外を投げた場合(次のレコードでの継続は既存の`Promise.allSettled`が担う)はinvokeを呼ばない
  - 既に`confirmed`だったレコード(S3イベント再送)でも同様にinvokeするが、`generate-thumbnail`側のべき等ガードで即終了するため無駄な計算(Ghostscript実行)は発生しない
- **失敗の非伝播**: invoke呼び出し自体は`try/catch`で囲み、失敗(スロットリング等)してもログに残すだけで`update-manifest`のハンドラを失敗させない(`confirmed`化は既に完了しているため)
- `generate-thumbnail`自身の失敗(Ghostscriptのエラー・タイムアウト等)は`manifest.json`に一切書き込まないだけで、`update-manifest`側の非同期invoke(fire-and-forget)には伝わらない。構成そのものによって「サムネイル生成の失敗がPDF本体のアップロードを妨げない」が保証される(決定事項の冒頭の方針)
- 非同期Lambda invokeも失敗時に自動リトライされるため、`update-manifest`と同様に`onFailure`をSQS DLQ(専用)に向ける
- **権限**: `update-manifest`に`generateThumbnailFn.grantInvoke(updateManifestFn)`で`lambda:InvokeFunction`のみを追加する(他の権限は変更しない)
- **レイテンシへの影響**: `confirmed`への書き込み(ユーザーから見える「反映」のタイミング)はinvoke呼び出しより前に完了するため影響しない。`update-manifest`のLambda実行時間自体は、invoke API呼び出し分(通常数十ms程度)だけ伸びるが、この完了を待っている呼び出し元(S3の非同期イベント配信)は無いため実害は無い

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

上記はS3への権限。これとは別に、決定事項2の`onFailure`(DLQ)は`SqsDestination`経由で設定するため、対象キューへの`sqs:SendMessage`は`update-manifest`のDLQと同様にCDKが自動的に付与する(`SqsDestination.bind()`が`queue.grantSendMessages(fn)`を呼ぶため、手動でのIAM追加は不要)。

- 呼び出し(非同期invoke・手動invoke(決定事項8)いずれも)のペイロードは`{ "id": "<32桁hex>" }`のみとする。`delete-pdf`と同じ考え方で、キーは呼び出し元から受け取らず`manifest.json`のエントリの`key`を使い、`objects/{id}.pdf`と一致することを確認してから読み込む([delete-pdf/handler.ts](../lambda/delete-pdf/handler.ts)の同種のチェックを踏襲)。一致しない場合は何もせず終了する(ログに記録するのみ。呼び出し元が待っていない非同期処理のため、エラーを返す相手がいない)
- 対象idが`manifest.json`に存在しない場合も同様に何もせず終了する(`delete-pdf`によって呼び出しの直前に削除された場合や、手動invoke(決定事項8)でのid誤りを想定)
- 対象エントリが`confirmed`でない場合も同様に何もしない(通常は`update-manifest`からの呼び出しなので起こらないが、手動invoke(決定事項8)で誤ったidを渡した場合の防御)
- **べき等性**: 対象エントリが既に`thumbnailKey`を持つ場合は、何もせず終了する(S3イベント再送に伴う無条件invoke(決定事項2)・手動invokeの再実行のいずれでも、Ghostscriptの再実行という無駄な計算を避ける)
- **最終書き込み時にも存在確認をやり直す**: 上記の存在・`confirmed`・べき等性の確認は、ダウンロード前の事前チェックだけでなく、`thumbnailKey`を書き込む`updateManifest`のmutateコールバック自身の中でも同じ内容を再確認する(`delete-pdf`・`update-metadata`の既存実装と同じパターン)。`updateManifest`はETag競合のたびにmutateを最新の状態に対してやり直すため、こうしておけば「ラスタライズ中に対象PDFが削除された」ような競合(決定事項9参照)でも、存在しないエントリに書き込んでしまうことがない

### 6. Lambdaのリソース設定

500MBまでのPDFを扱う([docs/pdf-distribution-design.md](pdf-distribution-design.md)セクション1)前提で、他のLambdaより大きめに設定する。他のLambdaは全て256MBで、タイムアウトは`issue-upload-url`/`update-manifest`/`update-metadata`が10秒、`delete-pdf`が15秒、`cleanup-pending`が30秒(いずれもアーキテクチャは明示指定無し=デフォルトのx86_64)。

| 項目 | 値 | 理由 |
|---|---|---|
| メモリ | 1536MB | Ghostscriptのラスタライズ用。Lambdaはメモリに比例してCPUも増えるため速度にも効く |
| タイムアウト | 3分 | 500MBのPDFのダウンロード+ラスタライズを見込む |
| 一時ストレージ(`ephemeralStorageSize`) | 2048MB | デフォルトの512MBでは500MBのPDFを`/tmp`に保存しきれない(ダウンロードした元PDF+出力するJPEGの両方を置く分の余裕を見る) |
| アーキテクチャ | `Architecture.ARM_64` | 他のLambda(デフォルトのx86_64のまま)とは別に明示指定。Graviton2の方が価格性能比で有利({/opt/bin/gs}に対応するarm64版Layerが決定事項1の通り東京リージョンに存在する) |
| ランタイム | 他のLambdaと同様、明示指定しない(CDKのデフォルト解決に任せる) | 当初はshelfioのLayerが明記するNode.js 20.xに固定する案を検討したが、Node.js 20は2026年4月にコミュニティのLTSサポートが終了しており、現時点(2026年9月)で新規に固定する値としては既に古い。ネイティブバイナリをLayer経由で`child_process`から呼ぶだけなので、Node.jsのバージョン自体への依存は無く(Lambda実行環境のAmazon Linuxバージョンにのみ依存)、他のLambdaと足並みを揃える方が一貫性がある |

- **未検証の前提**: 500MBのPDFを丸ごとダウンロードしてからラスタライズする設計にしている(`gs`はローカルファイルパスを読むため、S3から部分取得だけで1ページ目を描画する方法は無い。PDFの構造を解析して該当ページ相当のバイトだけ抜き出す方法も考えられるが、アップロード頻度の低い個人用アーカイブでそこまでの実装コストをかける価値が無いため採用しない)。上記の数値は根拠のある見積もりだが実測ではないため、**実装時に実際のファイルで計測し調整する**
- **実装時の要確認事項**: 選んだNode.jsランタイムのLambda実行環境(Amazon Linux 2 or 2023)とGhostscript Layerの組み合わせで`/opt/bin/gs --version`が実際に動くことを、デプロイ後に確認する(shelfioのLayerはNode.js 16/18/20系・`provided.al2`・`provided.al2023`での動作を明記しているが、それより新しいNode.jsランタイムでの動作は未確認のため)
- Ghostscriptの呼び出し例(`-dFirstPage=1 -dLastPage=1`で1ページ目のみ処理、`-r48`で解像度を指定。決定事項7の表示幅(約96px、Retina等の高DPI表示を考慮しても200px程度)に対して、100dpi(約800px幅)は過大でS3容量・CloudFront転送量を無駄に使うため、A4/Letter相当で400px前後になる解像度に抑える。用紙サイズに応じて出力の縦横px数は変わるが、表示側はCSSで縮小するため問題ない。歪みを避けるため`-g`(固定ピクセル数)は使わない):
  ```sh
  /opt/bin/gs -dBATCH -dNOPAUSE -dQUIET -dSAFER \
    -sDEVICE=jpeg -dJPEGQ=80 -r48 \
    -dFirstPage=1 -dLastPage=1 -dUseCropBox \
    -o /tmp/{id}-thumb.jpg /tmp/{id}.pdf
  ```
  `-dSAFER`はGhostscript 9.50以降デフォルトで有効(指定しても無害)だが、外部から受け取った(=信頼できない)PDFを処理するという性質上、意図を明示するために明記する

### 7. Web側の表示

- `web/app.js`の`renderItem`で、`item.thumbnailKey`があれば`<img src="/${item.thumbnailKey}" loading="lazy">`を項目内に表示する。無ければ何も表示しない(プレースホルダー画像は追加の画像アセットが要るため用意しない)
- **画像の読み込み失敗時**: `thumbnailKey`はあるがS3上のオブジェクトが無い・壊れている等で`<img>`の読み込みが失敗した場合、何もしなければブラウザ標準の壊れた画像アイコンが表示されてしまう。`<img>`に`onerror`ハンドラを付け、発火したら`<img>`要素自体を取り除く(結果的に「サムネイル無し」と同じ見た目になる。フォールバック画像は用意しない)。決定事項2の書き込み順序(PutObject成功後にのみ`thumbnailKey`を書く)を守っている限り通常は発生しないが、手動での`manifest.json`編集やS3側の直接操作でも起こり得るため、防御的に対応する
- **DOM構成の変更が必要**: 現在`renderItem`は`<li class="item">`の直下にタイトル(`h2`)・属性(`dl`)・操作ボタン(`div.item-actions`)・エラー表示(`p.item-error`)を直接並べている([web/app.js](../web/app.js))。`.item`にそのまま`display: flex`を付けると、これら4つのブロックが横一列に並んでしまい、サムネイルの有無に関わらず崩れる。そのため、この4つを新しい`<div class="item-body">`でまとめて包み、`.item`は`<img class="item-thumbnail">`(あれば)と`.item-body`の2つ(または`.item-body`のみ)を子に持つ`display: flex`コンテナにする。サムネイルが無い項目は`.item-body`だけが子になるため、現行と同じ見た目になる
- `<img>`には固定の`width`(例: 96px)とCSSの`aspect-ratio`程度の指定に留め、実際の画像サイズ(決定事項6の通りページサイズにより縦横比が変わる)は`object-fit: contain`で収める

### 8. 既存PDFへのバックフィル

- 自動のバックフィル機構(既存エントリを一括で処理するLambda・スケジュール等)は作らない。現時点の登録数は少なく、将来的に増えても単独運用者が把握できる範囲であるため、過剰な作りこみになる
- `generate-thumbnail`は決定事項2の通りペイロードが`{ "id": "..." }"`だけで完結するため、**`cleanup-pending`と同じ要領で運用者が手動invokeすれば足りる**。README に、`thumbnailKey`を持たない`confirmed`エントリのidを`manifest.json`から一覧して、1件ずつ以下のように呼び出す手順を追記する(実装Issueで対応。`aws lambda invoke`は応答を書き込む出力ファイルパスが必須の位置引数のため、[README.md](../README.md)の他の手動invoke例と同じ形にする):
  ```sh
  aws lambda invoke --function-name pdf-archive-generate-thumbnail \
    --payload '{"id":"<対象のid>"}' /tmp/thumbnail-response.json
  ```

### 9. PDFを削除したときのサムネイルの扱い

`delete-pdf`([#67](https://github.com/ot-nemoto/xxxapp/issues/67)/[#73](https://github.com/ot-nemoto/xxxapp/issues/73))は本機能より先に実装済みで、現状`entry.key`(PDF本体)しか削除しない([handler.ts](../lambda/delete-pdf/handler.ts))。このままだと、サムネイル付きのPDFを削除しても、サムネイルのS3オブジェクトとCloudFrontキャッシュは残り続ける(参照する`manifest.json`のエントリは無くなるが、キーを知っていればいつまでもアクセスできてしまう)。

- **対応(採用)**: `delete-pdf`の`handleRequest`に、`entry.thumbnailKey`がある場合はそれも合わせて削除する処理を追加する
  - S3削除: `entry.key`に加えて`entry.thumbnailKey`があれば`DeleteObjectCommand`でそれも削除する
  - CloudFront invalidation: 同じ`CreateInvalidationCommand`の`Paths`に、`thumbnailKey`があれば`/${entry.thumbnailKey}`も加える(1回の呼び出しで両方無効化する。決定事項3の月1,000パス無料枠への影響は誤差レベル)
  - 権限は`objects/*`への既存の`s3:DeleteObject*`で足りるため、`delete-pdf`のIAM変更は不要
- **べき等性**: 途中で失敗して再実行されても、既に削除済みのキーへの`DeleteObjectCommand`は成功として扱われる([docs/delete-pdf-design.md](delete-pdf-design.md)決定事項2と同じ)ため、この変更で新たな不整合は生じない
- **サムネイル生成と削除が競合した場合**: `generate-thumbnail`がラスタライズ中(まだ`manifest.json`に`thumbnailKey`を書く前)に、そのPDFが`delete-pdf`で削除されると、`delete-pdf`はその時点でまだ`thumbnailKey`を見ないため通常通りPDF本体のみ削除する。その後`generate-thumbnail`が書き込もうとする段では、決定事項5の「対象idが存在しない場合は何もしない」(最終書き込み時の再確認を含む)に該当して`manifest.json`は書き換わらないが、**その時点で既にS3へPutしていたサムネイル画像は削除されずに残る**(参照するエントリが無いため誰にも見えないが、S3をわずかに消費する)。発生頻度・影響とも極めて小さいため、この孤立ファイルを掃除する仕組みは作らない(許容する)

## テスト方針

- `lambda/generate-thumbnail/handler.ts`に`createHandler(...)`(S3・Ghostscriptの呼び出しを引数で受け取れる形にし、実際のバイナリ実行は本物のGhostscriptが無いテスト環境では実行しない。`execFile`をラップした関数を依存として注入し、偽実装で「gsに正しい引数で呼ばれたか」「その出力(ダミーファイル)がPutObjectされるか」を検証する)、`index.ts`に配線(`cleanup-pending`・`delete-pdf`と同じ構成)を置く
- `handler.test.ts`: 正常系(`manifest.json`を読んでkey/confirmedを確認した上でのサムネイル生成・`thumbnailKey`書き込み)、id不明・`key`不一致・`pending`エントリ・既に`thumbnailKey`を持つ場合(べき等性)での無処理、Ghostscript実行失敗時に`manifest.json`を書き換えないこと、他の属性を保持すること、`update-metadata`等との書き込み競合(ETag不一致)時に`updateManifest`のリトライで両方の変更が残ること
- `update-manifest`側: 各レコードで`confirmEntry`が成功した後に`generate-thumbnail`を無条件でinvokeすること(既に`confirmed`だった場合=S3イベント再送でも呼ぶこと)、`confirmEntry`が失敗したレコードではinvokeしないこと、invoke失敗(モック)が`update-manifest`のハンドラ自体を失敗させないことを、偽Lambdaクライアントで検証する
- `cdk/test/pdf-archive-stack.test.ts`: `generate-thumbnail`のメモリ・タイムアウト・一時ストレージ・アーキテクチャ・Layerのアタッチ、権限の最小性(`objects/*`のGet/Put、`manifest.json`のGet/Put、DeleteObjectを持たないこと)、`update-manifest`が`generate-thumbnail`への`InvokeFunction`のみを持つこと、S3イベント通知が引き続き`update-manifest`1つだけであること
- `delete-pdf`の既存テスト(`handler.test.ts`)に追加: `thumbnailKey`を持つエントリを削除すると、PDF・サムネイル両方が`DeleteObjectCommand`で削除され、invalidationの`Paths`に両方が含まれること(決定事項9)。`thumbnailKey`が無いエントリでは、既存テストの通り従来通りの挙動のままであること
- 実機確認: 実際にPDFをアップロードし、①数秒〜数十秒後に`manifest.json`に`thumbnailKey`が付くこと、②一覧にサムネイルが表示されること、③意図的に壊れたPDF(または`gs`が失敗するような入力)で`confirmed`化自体は成功しサムネイル無しで一覧に出ること、④バックフィルの手動invoke手順、⑤サムネイル付きPDFを削除すると一覧から消え、サムネイルのURLも配信されなくなること(決定事項9)、を確認する

## 実装Issueの作業内容(案)

- CDK: `generate-thumbnail`Lambda(Layer・メモリ/タイムアウト/一時ストレージ/アーキテクチャ。決定事項1・6)、最小権限(決定事項5)、DLQ、`update-manifest`への`generateThumbnailFn.grantInvoke`・環境変数の追加
- `update-manifest`: 各レコードで`confirmEntry(key)`の後に`generate-thumbnail`を無条件で非同期invoke(try/catchで囲む。決定事項2。`confirmEntry`自体のシグネチャ・ロジックは変更しない)
- `lambda/generate-thumbnail`の実装(id検証、`manifest.json`を読んでkey/confirmed/べき等性を確認、S3ダウンロード、Ghostscript呼び出し、S3アップロード、`manifest.json`更新)とテスト
- `lambda/common/manifest.ts`に`ManifestEntry.thumbnailKey?: string`を追加(決定事項4)
- `delete-pdf`(既存)に、`thumbnailKey`があればそれも削除・invalidationの対象に加える変更(決定事項9)
- Web: サムネイル表示(決定事項7)
- READMEにバックフィル手順を追記(決定事項8)
- CDK・Lambdaのテストを追加、実機確認

## 参照

- [docs/pdf-distribution-design.md](pdf-distribution-design.md) — 全体設計(500MBまでのPDFという前提)
- [docs/delete-pdf-design.md](delete-pdf-design.md) — idから検証済みキーを導出する既存パターン
- [lambda/update-manifest/index.ts](../lambda/update-manifest/index.ts) — 既存の確認Lambda(`confirmEntry`。他のLambdaと異なりhandler.ts分割はしていない)
- [lambda/cleanup-pending/handler.ts](../lambda/cleanup-pending/handler.ts) — 手動invokeで運用するLambdaの既存パターン
- [lambda/common/manifest.ts](../lambda/common/manifest.ts) — ETagによる楽観的排他制御の既存実装
- [shelfio/ghostscript-lambda-layer](https://github.com/shelfio/ghostscript-lambda-layer) — 採用するLambda Layer
- [cdk/lib/pdf-archive-stack.ts](../cdk/lib/pdf-archive-stack.ts)
