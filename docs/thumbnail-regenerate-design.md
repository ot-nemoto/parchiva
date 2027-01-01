# PDFサムネイル再取得機能 設計

[docs/pdf-thumbnail-design.md](pdf-thumbnail-design.md)([#27](https://github.com/ot-nemoto/parchiva/issues/27)/[#82](https://github.com/ot-nemoto/parchiva/issues/82)/[#83](https://github.com/ot-nemoto/parchiva/pull/83))で自動生成に対応したが、サムネイルを直し忘れなく・手軽に取り直す手段が無い。現状唯一の手段は決定事項8のCLI手動invoke(`aws lambda invoke ...`)のみで、単発の取り直しにはやや重い。

想定するきっかけ:

- 生成が失敗した(Ghostscriptのエラー・タイムアウト等)ままの`confirmed`エントリ([pdf-thumbnail-design.md](pdf-thumbnail-design.md)の方針通り、失敗してもPDF本体のアップロードは成功している)
- `thumbnailKey`はあるがS3上のオブジェクトが無い・壊れている(決定事項7の「画像の読み込み失敗時」フォールバックで一覧からは見えなくなるだけで、直っていない)
- 単に別の見た目で取り直したい(通常は決定論的な描画のため変わらないが、手元での確認用途もありうる)

一覧(`web/app.js`の`renderItem`)に「サムネイルを再取得」ボタンを追加し、`update-metadata`経由で`generate-thumbnail`を強制的に(既に`thumbnailKey`があっても)呼び出せるようにする。

## 方針

- 新しいLambda・Function URL・CloudFrontビヘイビアは追加しない。既存の`update-metadata`([docs/update-metadata-design.md](update-metadata-design.md))のリクエストに、再取得を指示するフィールドを1つ追加するだけにする
- サムネイルの実際の生成処理は、既存の`generate-thumbnail`にそのまま委ねる(非同期invoke)。`generate-thumbnail`自体の入出力(S3キー・`manifest.json`のスキーマ)は変えない
- 反映は非同期(既存の自動生成と同じく数秒〜数十秒)。`update-metadata`は「受け付けた」ことだけを返し、生成完了を待たない

## 全体構成

```mermaid
flowchart LR
    Browser["ブラウザ<br/>(一覧の「サムネイルを再取得」)"]

    subgraph Edge["CloudFront(Basic Auth)"]
        UpdateApi["/api/update-metadata(既存)"]
    end

    subgraph Compute["Lambda"]
        UpdateMetaFn["update-metadata(既存)"]
        ThumbFn["generate-thumbnail(既存)<br/>forceフラグに対応(NEW)"]
    end

    DataBucket["Data Bucket<br/>objects/{id}-thumb.jpg<br/>manifest.json"]
    CF["CloudFrontディストリビューション"]

    Browser -- "POST {id, regenerateThumbnail: true}(NEW)" --> UpdateApi
    UpdateApi -- "OAC(SigV4)" --> UpdateMetaFn
    UpdateMetaFn -- "invoke(非同期,NEW)<br/>{id, force: true}" --> ThumbFn
    ThumbFn -- "PutObject(上書き)" --> DataBucket
    ThumbFn -- "CreateInvalidation(NEW,forceの時のみ)" --> CF

    classDef new fill:#dcf0e8,stroke:#0e7d5f,color:#075c45;
    class ThumbFn new;
```

緑色(`generate-thumbnail`)は既存Lambdaへの機能追加。新規Lambda・Function URL・CloudFrontビヘイビアは無い。

## 決定事項

### 1. 呼び出し経路

- **案A(採用)**: 既存の`update-metadata`のリクエストボディに`regenerateThumbnail: true`を追加できるようにする。`update-metadata`はこれを見て、`generate-thumbnail`を`{id, force: true}`で非同期invokeする(決定事項3)
- 案B: 専用の新規Lambda(例: `regenerate-thumbnail`)を新設し、`/api/regenerate-thumbnail`ビヘイビア・Function URL・OACを追加する
- **採用理由**: 実際にS3・Ghostscriptを扱うのは`generate-thumbnail`(非同期invoke)であり、案Bの新規Lambdaの中身は「`manifest.json`を読んで存在・`confirmed`を確認し、invokeするだけ」の薄いラッパーになる。その薄いラッパーのためだけにFunction URL・CloudFrontビヘイビア・OAC一式を追加するコストに見合わない。案Aなら`update-metadata`に`generateThumbnailFn.grantInvoke(updateMetadataFn)`を1つ追加するだけで済み、「編集画面からこのエントリに対して行う操作」という`update-metadata`の役割にも自然に収まる

### 2. リクエスト/レスポンスの形

**リクエスト**: `POST /api/update-metadata`(既存のエンドポイントのまま)

```json
{ "id": "<32桁hex>", "regenerateThumbnail": true }
```

- `regenerateThumbnail`は省略可能。指定する場合は`true`のみ有効(それ以外の値は400)。`title`/`tags`/`description`と同時に指定してもよい(1回の保存でメタデータ編集とサムネイル再取得を両方リクエストできる)
- [docs/update-metadata-design.md](update-metadata-design.md)決定事項2の「`title`/`tags`/`description`のいずれも指定されていなければ400」を、「`title`/`tags`/`description`/`regenerateThumbnail`のいずれも指定されていなければ400」に更新する。`regenerateThumbnail`だけを指定した場合、他の項目は変更しない(既存の「省略した項目は変更しない」のまま)
- **レスポンスは変更しない**(既存の`{id, title, tags, description}`のまま)。生成は非同期のため、レスポンス時点ではまだ結果が無い

### 3. `update-metadata`側の変更

[lambda/update-metadata/handler.ts](../lambda/update-metadata/handler.ts)の`handleRequest`で、既存の`updateManifest(...)`呼び出しが(例外を投げずに)完了した後、リクエストに`regenerateThumbnail: true`があれば`generate-thumbnail`を`InvocationType: Event`(非同期,fire-and-forget)で`{id, force: true}`を渡して呼び出す。[docs/pdf-thumbnail-design.md](pdf-thumbnail-design.md)決定事項2の`update-manifest`と全く同じパターン(`try/catch`で囲み、失敗してもログのみでハンドラ自体は失敗させない。メタデータの保存自体は既に成功しているため)。

- `updateManifest`が404/409で例外を投げた場合(存在しない・`pending`)は、そもそもinvokeしない(`update-manifest`が`confirmEntry`失敗時にinvokeしないのと同じ考え方)
- **権限**: `generateThumbnailFn.grantInvoke(updateMetadataFn)`を追加する(`lambda:InvokeFunction`のみ)。それ以外の`update-metadata`の権限([docs/update-metadata-design.md](update-metadata-design.md)決定事項7、`manifest.json`の読み書きのみ)は変更しない

### 4. `generate-thumbnail`側の変更(`force`)

[lambda/generate-thumbnail/handler.ts](../lambda/generate-thumbnail/handler.ts)のペイロードに`force?: boolean`を追加する。

- `eligibility`の「既に`thumbnailKey`がある場合はスキップ」というチェックのみ、`force`が真の場合はスキップしない。他のチェック(idが存在するか・`confirmed`か・`key`が`objects/{id}.pdf`と一致するか)は`force`でも変わらず適用する(誤ったidでの`force`呼び出しに対する防御はそのまま効く)
- 保存先キーは変えない: [pdf-thumbnail-design.md](pdf-thumbnail-design.md)決定事項3の通り常に`objects/{id}-thumb.jpg`に上書きする(`force`時に別名の新しいキーを作る方式は、キーの世代管理や旧ファイルの削除ロジックが余計に必要になるため採らない)
- **CloudFront invalidation(NEW)**: `force`呼び出しの直前に`entry.thumbnailKey`が既に設定されていた(=既存のサムネイルを上書きした)場合のみ、`delete-pdf`([docs/delete-pdf-design.md](delete-pdf-design.md))と同じ`cloudfront:CreateInvalidation`(`Paths: ["/objects/{id}-thumb.jpg"]`)を1回実行する。`objects/*`は365日キャッシュ([pdf-thumbnail-design.md](pdf-thumbnail-design.md)決定事項3)のため、同じキーに上書きするだけでは既にキャッシュ済みのクライアント・エッジに新しい画像が反映されない。**判定は「上書きしたかどうか」であり、`force`かどうかではない**: `force`呼び出しでも`thumbnailKey`が未設定(まだ一度も生成されていない)エントリに対する初回生成では行わない(そのURLはそれまでキャッシュされ得ないため、invalidateする意味が無い。決定事項6のボタンは`thumbnailKey`の有無を区別せず常に`force: true`を送るため、この判定をLambda側に置くことで無駄なinvalidationを避ける)
- **呼び出し順序**: PutObject(サムネイル上書き)→`manifest.json`書き込み(既存のロジックのまま。値は変わらないことが多いが無条件で書き込む)→CloudFront invalidation(上書き時のみ)。invalidation自体が失敗した場合は`delete-pdf`と同様に`try/catch`で囲まず、そのままLambdaの失敗として扱う(自動リトライ・DLQへ。サムネイル自体は正しく保存済みだが、キャッシュが古いまま残るため、運用者に気付いてほしい失敗として扱う)
- **`force`のラスタライズ中に同じPDFが`delete-pdf`で削除された場合**: PutObjectは(通常の生成と同じく)無条件に実行されるため、`delete-pdf`が削除・CloudFront無効化まで完全に終わった**後**にこのPutObjectが走ると、`manifest.json`に参照が残らないサムネイル画像だけがS3上に復活し、そのURLを知っている人には配信され続け得る(`manifest.json`の再確認はこのPutObjectより後に行われるため、書き込み自体は防げない)。[pdf-thumbnail-design.md](pdf-thumbnail-design.md)決定事項9で既に許容した「生成と削除の競合でサムネイルが孤立して残る」と同じ性質のレアケース(手動操作同士が数分の窓で競合する必要があり、個人・単独運用者の利用形態では発生頻度・影響とも極めて小さい)として、追加の対策は行わず許容する

### 5. `generate-thumbnail`の権限拡張

`delete-pdf`と同じ形で以下を追加する(いずれも[pdf-thumbnail-design.md](pdf-thumbnail-design.md)決定事項5の最小権限に追加):

| 対象 | 権限 | 用途 |
|---|---|---|
| CloudFrontディストリビューション(`distribution/*`。このアカウントには1つしか無い) | `cloudfront:CreateInvalidation` | 決定事項4のinvalidation |
| SSMパラメータ(`DISTRIBUTION_ID_PARAMETER_NAME`) | `ssm:GetParameter` | ディストリビューションIDの取得(`delete-pdf`と同じ理由。このLambda自身が`update-metadata`経由で間接的にCloudFrontの外から呼ばれる構成ではないため循環依存の心配は無いが、ディストリビューションIDを直接環境変数で渡す配線を`generate-thumbnail`用に別途作るより、既存のSSMパラメータをそのまま読む方が単純) |

`s3:DeleteObject`は引き続き付与しない(同じキーへの上書きのみで、削除は発生しない)。

**共通化する**: `getDistributionId`(SSM読み取り)は現在`delete-pdf/index.ts`にしか無いが、この機能で`generate-thumbnail/index.ts`にも同じ実装が必要になり2箇所目の重複になる。[docs/update-metadata-design.md](update-metadata-design.md)決定事項1で`parseJsonPost`・タイトルの検証を`delete-pdf`と`update-metadata`の2箇所目が出た時点で`lambda/common`に切り出した前例に揃え、`getDistributionId`を`lambda/common/distribution.ts`に切り出し、`delete-pdf/index.ts`もこれを使うように更新する(パラメータ名`DISTRIBUTION_ID_PARAMETER_NAME`は変更しない)。

### 6. UI

`web/app.js`の`renderItem`(一覧の通常表示)に、サムネイルの下に「生成」ボタンを追加する。実装を進める過程で何度か配置・挙動を変えており、以下は最終形。

- **位置**: 当初は編集フォーム(`renderEditForm`)内に置く案だったが、「保存・キャンセルと同じフォームに並べると、キャンセルすれば取り消せるように見える」というレビュー指摘を受け、`renderItem`側の独立したアクションに変更した。さらに「サムネイルの下に置きたい」という要望を受け、`.item-actions`(ダウンロード・別画面で開く・編集・削除の並び)ではなく、サムネイル画像の直下に配置する形にした。これに伴い、サムネイル用の列(`.item-thumbnail-column`)は[docs/pdf-thumbnail-design.md](pdf-thumbnail-design.md)決定事項7の「サムネイルが無ければ列自体を作らない」から、「ボタンを置く場所として常に列を作る(画像が無ければ空の枠のみ)」に変更した
- **ラベル・状態遷移**: 単一のボタンが状態に応じて表示を変える(`item.thumbnailKey`の有無で「生成」「削除」を出し分ける案も検討したが、「削除」は`update-metadata`に新たに`s3:DeleteObject`・`cloudfront:CreateInvalidation`・`ssm:GetParameter`という3つの権限を追加する必要があり、権限拡張を避けるため見送った):
  1. 通常時: 「生成」(`item.thumbnailKey`の有無に関わらず。無ければ初回生成、あれば上書き)
  2. クリックすると「リクエスト中…」→ 成功で「リロード」に切り替わる(失敗時は「生成」に戻る)
  3. 「リロード」を押すと、ページ全体ではなく`/manifest.json`を再取得してこの行だけ最新の内容で再描画する(画像URLは`objects/{id}-thumb.jpg`のまま変わらないため、ブラウザ側のキャッシュを回避するクエリ文字列を付けて`<img>`を作り直す)。再描画後にボタンを「生成」に戻すか「リロード」のまま留めるかは、取得した`manifest.json`の`thumbnailKey`の有無で判定する:
     - **初回生成(直前まで`thumbnailKey`が無かった)の場合**: `thumbnailKey`は生成成功時に一度だけ書き込まれる(空→値ありに変わる)ため、この有無で完了を確実に判定できる。まだ無ければ「リロード」のまま(生成中の表示も維持)、付けば「生成」に戻す
     - **既存サムネイルの再生成の場合**: 保存先キーは同じ`objects/{id}-thumb.jpg`のまま変わらない(決定事項4)ため、`thumbnailKey`は再生成の前から既に入っている。`manifest.json`だけでは「新しい画像に差し替わったか」を判定できず(バージョンや生成日時を持たせていない)、この場合は最初の「リロード」クリックで(実際にはまだ差し替わっていなくても)「生成」に戻ってしまう。まだ完了していない状態で「生成」を再度押しても、forceによる無条件上書きのため壊れることは無い(決定事項4)ため、実用上の割り切りとして許容する
- **生成中の表示**: 「生成」クリックが成功した時点で、サムネイル画像(無ければ空の枠)に半透明の帯と「生成中…」の文字を重ねる(`.item-thumbnail-slot.generating`)。あくまで「リクエストして、まだ確認していない」ことを示すだけで、実際の生成の進捗を反映しているわけではない(バックエンドから進捗を知る手段が無いため)。「リロード」で行ごと再描画されると自然に消える
- **確認ダイアログは出さない**(削除と異なり、既存のサムネイルを完全に失うわけではなく、失敗しても実害が無いため)
- クリック時: 即座に`postJson('/api/update-metadata', { id: item.id, regenerateThumbnail: true })`を呼ぶ(`title`/`tags`/`description`は含めない)。通信中は「編集」「削除」ボタンも無効化する(逆に削除の通信中もこのボタンを無効化する)。編集・削除のどちらかが先に行を差し替え・削除してしまうと、後から届くこのリクエストの結果が見えない要素に書き込まれてしまうため(`deleteItem`が編集ボタンを無効化しているのと同じ理由)
  - 404(`no such pdf`)は他の操作と同じく削除済みとして扱い、一覧から取り除く
  - それ以外の失敗は、ボタンの下に案内文でエラーメッセージを表示し、再度押せるようにする(保存・削除と同じ体裁)

### 7. 既存のCLIバックフィル手順との関係

[pdf-thumbnail-design.md](pdf-thumbnail-design.md)決定事項8のCLI手動invoke手順は変更せず残す(複数件をまとめて処理したい場合や、Web UIにアクセスできない状況での代替手段として引き続き有効)。本機能により、**単発の取り直しは通常こちらのUIで足りる**ようになるため、READMEのバックフィル手順に「1件だけ取り直したい場合は一覧の「サムネイルを再取得」でも可能」という一文を追記する。CLIから`{"id": "...", "force": true}`を直接渡せば、既に`thumbnailKey`を持つエントリの強制再生成もCLIから行える(決定事項4でLambda側がサポートするため、追加の実装は不要。READMEに一言追記する)。

### 8. エラー・ステータスコード

既存の[docs/update-metadata-design.md](update-metadata-design.md)決定事項5のステータスコード表は変更しない。`regenerateThumbnail`が`true`以外の値の場合のみ、既存の「値が不正」400に該当するケースが増える。

## テスト方針

- `lambda/update-metadata/handler.test.ts`: `regenerateThumbnail: true`のみを指定した場合に`generate-thumbnail`が`{id, force: true}`で非同期invokeされること、`title`等と同時指定でも両方が反映されること、`regenerateThumbnail`が`true`以外(`false`・文字列等)は400になること、`title`/`tags`/`description`/`regenerateThumbnail`のいずれも無ければ400のままであること、404/409の場合はinvokeされないこと、invoke失敗(モック)がハンドラ自体を失敗させないことを偽Lambdaクライアントで検証する
- `lambda/generate-thumbnail/handler.test.ts`: `force: true`で既に`thumbnailKey`があってもスキップされず再生成されること、`force`無しでは従来通りスキップされること(既存テストの回帰)、既存の`thumbnailKey`を上書きした場合のみCloudFront invalidationが呼ばれること(`thumbnailKey`が未設定だった初回生成では`force`でも呼ばれないこと)、invalidation失敗時はthrowされる(DLQ対象になる)こと、`force`でも他のチェック(存在しない・`pending`・`key`不一致)は変わらず効くことを検証する
- `cdk/test/parchiva-stack.test.ts`: `generate-thumbnail`の権限に`cloudfront:CreateInvalidation`(スコープ確認)と`ssm:GetParameter`(対象パラメータの確認)が追加されたこと(既存の「no CloudFront/SSM access」テストの更新)、`s3:DeleteObject`は引き続き持たないこと、`update-metadata`が`generate-thumbnail`への`lambda:InvokeFunction`を持つこと。**既存の「update-manifest is granted lambda:InvokeFunction on generate-thumbnail only...」テスト(`update-manifest`以外の全ポリシーに`lambda:Invoke*`が無いことを確認している)は、`update-metadata`もこの権限を持つようになるため、「`update-manifest`と`update-metadata`の2つだけが持つ」に更新する**(更新し忘れるとこのPRで既存テストが落ちる)
- 実機確認: 一覧から「サムネイルを再取得」を押して、①数秒〜数十秒後に一覧のサムネイルが更新されること(意図的に別の画像に差し替わったことが分かりにくい場合は、CloudFrontの当該パスのinvalidation履歴で確認する)、②`thumbnailKey`が無いエントリでもこのボタンで新規に取得できること、③CLIから`{"id": "...", "force": true}`で同様に再取得できること

## 実装Issueの作業内容(案)

- `lambda/common/distribution.ts`への`getDistributionId`の切り出し(`delete-pdf/index.ts`を更新)
- `lambda/generate-thumbnail`: `force`フラグの追加、CloudFront invalidation、`index.ts`への`CloudFrontClient`・`getDistributionId`(共通化後)の追加
- `lambda/update-metadata`: `regenerateThumbnail`のパース・バリデーション、`generate-thumbnail`への非同期invoke追加
- CDK: `generate-thumbnail`への`cloudfront:CreateInvalidation`・`ssm:GetParameter`権限追加、`update-metadata`への`generateThumbnailFn.grantInvoke`追加、CDKテストの更新
- Web: 一覧への「サムネイルを再取得」ボタン追加
- READMEの更新(バックフィル手順への追記。決定事項7)
- テスト追加、実機確認

## 参照

- [docs/pdf-thumbnail-design.md](pdf-thumbnail-design.md) — 自動生成の既存設計(本機能はこれを前提に拡張する)
- [docs/update-metadata-design.md](update-metadata-design.md) — 拡張対象の既存エンドポイント
- [docs/delete-pdf-design.md](delete-pdf-design.md) — CloudFront invalidation・SSM経由のディストリビューションID取得の既存パターン
- [lambda/generate-thumbnail/handler.ts](../lambda/generate-thumbnail/handler.ts)
- [lambda/update-metadata/handler.ts](../lambda/update-metadata/handler.ts)
- [lambda/delete-pdf/index.ts](../lambda/delete-pdf/index.ts) — `getDistributionId`の実装元
- [web/app.js](../web/app.js)
