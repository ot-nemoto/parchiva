# PDF削除機能 設計

現状、アップロード済みのPDFを削除する手段が無い。[docs/pdf-distribution-design.md](pdf-distribution-design.md)セクション10には「共有したPDFへのアクセスを後から止めたい場合は、そのPDFを削除する」とあるが、削除自体の仕組みが存在しないため、誤アップロードや不要になった資料に対処できない。Web UIの一覧から削除できるようにする。

## 方針

- [#65](https://github.com/ot-nemoto/parchiva/issues/65)/[#69](https://github.com/ot-nemoto/parchiva/issues/69)で実装した「CloudFront OAC経由でLambda Function URLを呼ぶ」パターン([docs/upload-ui-design.md](upload-ui-design.md))をそのまま踏襲する。認証は既存のサイト全体Basic Authのみで、追加の認証機構は増やさない
- 削除専用のLambdaを新設し、`issue-upload-url`とは権限を分離する(削除権限を持つLambdaを最小限にする)
- 削除の各ステップは途中で失敗しても再実行で復旧できる(べき等)ようにする

## 全体構成

```mermaid
flowchart LR
    Browser["ブラウザ<br/>(Basic Auth 済み)"]

    subgraph Edge["CloudFront(Basic Auth)"]
        DeleteApi["/api/delete-pdf (NEW)"]
        ObjectsPath["objects/*<br/>(365日キャッシュ)"]
    end

    subgraph Compute["Lambda"]
        DeleteFn["delete-pdf (NEW)<br/>(Function URL, AWS_IAM)"]
    end

    subgraph Storage["S3 / SSM"]
        DataBucket["Data Bucket<br/>manifest.json / objects/*.pdf"]
        Ssm["SSM Parameter (NEW)<br/>distribution ID"]
    end

    Browser -- "POST {id}" --> DeleteApi
    DeleteApi -- "OAC(SigV4)" --> DeleteFn
    DeleteFn -- "① DeleteObject(objects/{id}.pdf)" --> DataBucket
    DeleteFn -- "distribution IDを取得" --> Ssm
    DeleteFn -- "② CreateInvalidation(/objects/{id}.pdf)" --> ObjectsPath
    DeleteFn -- "③ manifest.jsonからエントリ削除" --> DataBucket

    classDef new fill:#dcf0e8,stroke:#0e7d5f,color:#075c45;
    class DeleteApi,DeleteFn,Ssm new;
```

緑色が新規に追加する部分。`objects/*`配信・`manifest.json`配信・アップロード関連は変更しない。

## 決定事項

### 1. 呼び出し経路と、アップロードUIの実装で判明した踏襲事項

- **案A(採用)**: 専用Lambda `delete-pdf`を新設し、CloudFrontに`/api/delete-pdf`ビヘイビアを追加する。既存のBasic Auth Function(`withBasicAuth`)を付与し、オリジンは`FunctionUrlOrigin.withOriginAccessControl()`でFunction URLをOAC経由でプロキシする(`authType`は`AWS_IAM`のまま)
- 案B: `issue-upload-url`を汎用API化して削除も受け付ける
- **採用理由**: 案Bだと`issue-upload-url`にS3の削除権限を持たせることになる。同Lambdaは意図的に`manifest.json`を削除できない最小権限にしているため([parchiva-stack.ts](../cdk/lib/parchiva-stack.ts))、削除権限は専用Lambdaに閉じ込める

アップロードUIの実機確認で判明した、この構成特有の注意点は削除でも同様に必要になる:

- **`x-amz-content-sha256`ヘッダー**: OAC経由でLambda Function URLにPOST/PUTする場合、リクエストボディのSHA256をこのヘッダーに付ける必要がある(CloudFrontは値を署名するだけで自分では計算しない。無いとLambdaが`SignatureDoesNotMatch`で拒否する)。HTTPメソッドは、実機で動作確認済みの`POST`(JSONボディ)にそろえる(`DELETE`メソッドは使わない)
- **`lambda:InvokeFunction`の追加付与**: 2025年10月以降、Function URLは`lambda:InvokeFunctionUrl`に加えて`lambda:InvokeFunction`も必要。CDKの`FunctionUrlOrigin.withOriginAccessControl()`は前者しか自動付与しないため、`invokedViaFunctionUrl: true`付きの`CfnPermission`を明示的に追加する
- **POSTの許可**: ビヘイビアに`allowedMethods: AllowedMethods.ALLOW_ALL`、`originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER`を指定する
- **共通化**: 上記のうち`x-amz-content-sha256`の計算とJSON POSTの処理は現在`web/upload.js`に埋め込まれている。削除UI・[#68](https://github.com/ot-nemoto/parchiva/issues/68)(メタデータ更新)でも必要になるため、実装時に`web/common.js`へ`postJson(path, payload)`として切り出す。同様に、Lambda側の`jsonResponse`/`ValidationError`(現在`lambda/issue-upload-url/index.ts`内)も`lambda/common`へ切り出す

### 2. 削除処理の順序と、途中失敗時の再実行

削除は「S3オブジェクト削除」「CloudFrontキャッシュの無効化(決定事項3)」「`manifest.json`からのエントリ削除」の3ステップから成る。

- **案A(採用)**: ①S3オブジェクト削除 → ②CloudFront invalidation → ③`manifest.json`更新、の順に行う。どのステップで失敗しても500を返し、`manifest.json`のエントリを残す。UIから同じ削除を再実行すれば、全ステップが安全にやり直される(S3の`DeleteObject`は存在しないキーに対しても成功する)
- 案B: `manifest.json`を先に更新してからS3オブジェクトを削除する
- 案C: `manifest.json`のエントリを`status: "deleting"`にして一覧から隠し、完了後に削除する2フェーズ方式
- **採用理由**: 各案で途中失敗したときの状態は以下の通り。

| 失敗するステップ | 案A(採用) | 案B |
|---|---|---|
| S3削除 | 何も変わらない。再実行で復旧 | `manifest.json`のエントリは消えたがPDFが残る(孤児)。UIから再実行できない |
| invalidation | S3からは消えたがCDNキャッシュが残る。エントリは一覧に残るので再実行で復旧 | エントリもS3のPDFも消えたがCDNキャッシュが残る。UIから再実行できない |
| manifest更新 | S3・CDNからは消えたが一覧にエントリが残る(リンク切れ)。再実行で復旧 | 何も変わらない。再実行で復旧 |

案Bは`manifest.json`を先に更新するため、後続のステップで失敗するとidが一覧から無くなり、UIから再実行する手段が無くなる(PDFがS3やCDNに残り続け、URLも有効なまま)。案Aは失敗しても常にエントリが一覧に残るので、再実行で復旧できる。案Cは`ManifestEntry.status`の型・Webの表示条件・`cleanup-pending`の対象を広げる必要があり、案Aで既に再実行可能なため見合わない
- 一覧にリンク切れのエントリが一時的に残るのは、単独運用者が再実行すれば済むため許容する
- `manifest.json`にidが存在しない場合(削除済みの再実行など)は404を返し、UIは「削除済み」として一覧から取り除く
- **削除できるのは`status: "confirmed"`のエントリのみ**とし、`pending`は409を返す。`pending`はアップロード中の可能性があり(presigned URLの期限後もPUTは続き得る。[cleanup-pending](../lambda/cleanup-pending/handler.ts)の`STALE_AFTER_MS`のコメント参照)、エントリを消すと後から着地したPDFを`update-manifest`が確認できず孤児になるため。放置された`pending`は従来通り`cleanup-pending`が扱う。UIも`confirmed`しか表示しない
- 二重クリックやタイムアウト後の再実行などで同じ削除が並行して走った場合、両方が①②を実行しても問題ない(いずれもべき等。invalidationが二重になるだけ)。③の`updateManifest`のmutateは、既にエントリが無ければ`false`を返して書き込みを省略し、成功(200)として扱う(先に読み込んだ時点では存在したため、404にはしない)

### 3. CloudFrontキャッシュ(365日)への対応

`objects/*`は365日の長期キャッシュ(immutable想定)のため、S3から削除してもエッジにキャッシュされたPDFがしばらく配信され続ける可能性がある。

- **案A(採用)**: 削除の度に、削除したオブジェクトのパス(`/objects/{id}.pdf`)の1パスをinvalidationする。S3削除と同じキーを使う(決定事項4)。CloudFrontのinvalidationは月1,000パスまで無料(以降$0.005/パス、アカウント全体で合算)で、`BucketDeployment`が1デプロイあたり使う数パスを含めても実質無料
- 案B: invalidationしない(キャッシュが切れるまで残ることを許容する)
- 案C: S3の`ObjectRemoved`イベントで別Lambdaを起動してinvalidationする
- **採用理由**: 案Bでは、冒頭の「共有したPDFへのアクセスを後から止めたい」という削除の目的が果たせない。案Cは手動でのS3削除にも効く利点があるが、非同期のため失敗が見えにくく(DLQ等が要る)、構成要素が増える。案Aは削除の失敗として呼び出し元に返せる
- `CreateInvalidation`は受理された時点で成功を返し、エッジへの反映完了は待たない(通常数分以内)。`CallerReference`は呼び出しごとに一意にする(再実行で重複しても問題ない)

**CDK上の循環依存の回避**(実装時の注意): `delete-pdf`は`/api/delete-pdf`ビヘイビアのオリジンなので、Lambdaがdistribution IDを環境変数やIAMポリシーで直接参照すると、CloudFormationで`Function → Distribution → Function URL(オリジン) → Function`の循環依存になる(CDKは関数に`DependsOn: <ロールのDefaultPolicy>`を付けるため、IAMポリシーが参照する場合も同様)。以下で回避する:

- distribution IDは`ssm.StringParameter`(パラメータ名は固定文字列。値に`distribution.distributionId`を入れる)に保存し、Lambdaは実行時にパラメータ名(環境変数で渡す)から取得する。削除は頻度が低いため、キャッシュせず呼び出しの度に取得する(キャッシュすると、distributionが再作成された場合にウォームなLambdaが古いIDを使い続け、invalidationが失敗し続ける)
- `cloudfront:CreateInvalidation`のリソースは、distribution IDを参照しないよう`arn:aws:cloudfront::{account}:distribution/*`(同一アカウント内)とする。現状このアカウントのディストリビューションは1つのみ
- `ssm:GetParameter`は当該パラメータのARN(名前から組み立てる)のみに絞る

### 4. 削除Lambdaの権限(最小権限)

`delete-pdf`に付与する権限は以下のみ:

| 対象 | 権限 |
|---|---|
| `objects/*` | `s3:DeleteObject*`(`grantDelete`) |
| `manifest.json` | 読み取り・書き込み(`updateManifest`が使用。`grantRead`+`grantPut`。**削除は付与しない**) |
| CloudFront | `cloudfront:CreateInvalidation`(決定事項3の通り同一アカウントの`distribution/*`) |
| SSM | `ssm:GetParameter`(distribution IDのパラメータのみ) |

- 削除対象のキー(S3削除・invalidationの両方)は`objects/{id}.pdf`とし、`manifest.json`のエントリの`key`がこれと一致することを確認してから削除する。`issue-upload-url`は常にこの形式でキーを作るが、`manifest.json`は手編集され得る([README](../README.md)「登録済みのタイトル・属性を修正したい」)。`key`が食い違っていると、`entry.key`を信用すれば別のPDFのオブジェクトを削除・invalidationしてしまうため、推測せず409で拒否する(`manifest.json`を手で直す。IAMも`objects/*`に絞ってあるので二重の防御)
- CDKのテストで「`manifest.json`に対する`DeleteObject`が付与されていない」ことを確認する(`cleanup-pending`が`DeleteObject`を持たないことを確認している既存テストと同様)

### 5. リクエスト/レスポンス仕様と、認可・CSRF対策

**リクエスト**: `POST /api/delete-pdf`、`content-type: application/json`、ボディ`{ "id": "<32桁hex>" }`

| ステータス | 条件 |
|---|---|
| 200 | 削除完了(`{ "id": "..." }`) |
| 400 | idの形式が不正(32桁hexでない)、JSONが不正 |
| 404 | `manifest.json`に該当idが無い(削除済み) |
| 405 | POST以外のメソッド(`OPTIONS`を含む。CORSヘッダーは付けない) |
| 409 | 該当エントリが`pending`(アップロード中の可能性。決定事項2)、または`key`が`objects/{id}.pdf`と一致しない(決定事項4) |
| 415 | `content-type`が`application/json`でない |
| 500 | S3/CloudFront/`manifest.json`更新のいずれかが失敗(再実行可能) |

**認可**: アップロードと同じく、サイト全体のBasic Authのみとする。

**CSRF対策**: 削除は破壊的な操作で、Basic Auth(ブラウザが資格情報を記憶して自動送信する)だけだと、第三者サイトのフォーム送信などから呼び出される(CSRF)余地がある。そこで`content-type: application/json`を必須にする(`application/json; charset=utf-8`のようなパラメータ付きも受け付けるよう、`;`より前のメディアタイプを小文字化して比較する。完全一致で比較しない)。別オリジンからの`fetch`で`content-type: application/json`を送るにはCORSプリフライト(`OPTIONS`)が必要になるが、このエンドポイントは`OPTIONS`に405を返しCORSヘッダーも返さないためブロックされる(このCSRF対策はこの前提に依存する)。`<form>`は`application/json`で送信できない(`application/x-www-form-urlencoded`・`multipart/form-data`・`text/plain`のみ)ため415になる。なお`x-amz-content-sha256`が無いリクエストもOACの署名検証で弾かれる(アップロードUIの実機確認で判明)が、AWS側の挙動への暗黙の依存になるため、Lambda側でも明示的に検証する。

`issue-upload-url`には同様のチェックが無いが、アップロードは破壊的でなく、本Issueのスコープ外とする(必要なら別Issueで検討)。

### 6. UI

- 一覧(`web/index.html`/`web/app.js`)の各項目の操作リンク(ダウンロード・別画面で開く)の並びに「削除」ボタンを追加する。誤クリック防止のため、他のリンクとは離して右端に置き、控えめな危険色(`--danger`)のテキストボタンとする。[#68](https://github.com/ot-nemoto/parchiva/issues/68)の編集ボタンも同じ領域に置く想定
- 確認はブラウザ標準の`window.confirm`とする(「『{タイトル}』を削除します。この操作は取り消せません。よろしいですか？」)。モーダルUI等の追加は、フレームワーク無し・依存最小限の方針に合わせて見送る
- 実行中は当該ボタンを無効化して「削除中…」と表示する。成功したら項目を一覧から取り除き、0件になったら既存の「登録されているPDFはまだありません。」を表示する。404も「削除済み」として同様に取り除く。失敗時は項目内にエラーを表示し、ボタンを再度有効にする(再実行できる)

### 7. 画面には削除の取り消し手段を設けない(30日以内ならCLIで復元できる)

DataBucketのS3バージョニングを有効にし、削除や上書きで残った古い版は30日後にライフサイクルルールで自動削除する。誤削除は確認ダイアログで防ぎ、それでも消してしまった場合は、30日以内ならAWS CLIで復元できる(手順は[README](../README.md)の「削除したPDFを元に戻す」参照。画面からの復元機能は無い)。

> [!NOTE]
> 当初は「削除でアクセスを止める」という目的と矛盾し、容量も増えるとして、バージョニングを有効にしていなかった。`parchiva`への移行時に、誤削除から復元できることを優先して変更した。CloudFrontには`s3:GetObject`(最新版の取得)しか許可しておらず、`s3:GetObjectVersion`は許可していないため、削除したPDFはこれまでどおり配信されなくなる。ただし実体は最長30日ほどS3に残る。すぐに完全に消したい場合は、古い版も個別に削除する必要がある。

## テスト方針

- `lambda/delete-pdf/handler.ts`に`createHandler(...)`(S3・CloudFront・SSM等を引数で受け取る)、`index.ts`に配線を置き(`cleanup-pending`と同じ構成)、`handler.test.ts`で各ステップの失敗と再実行、404、`pending`の拒否(409)、並行削除(③でエントリが既に無い場合)、`key`が`objects/{id}.pdf`と一致しないエントリ(409)、不正なid・`content-type`(パラメータ付きを含む)・メソッド(`OPTIONS`を含む)を、偽クライアントで検証する
- `cdk/test/parchiva-stack.test.ts`に、`/api/delete-pdf`ビヘイビア(Basic Auth・POST許可)、OAC、`lambda:InvokeFunction`/`lambda:InvokeFunctionUrl`の付与、権限の最小性(決定事項4)を追加する。OACの総数を数えている既存テストは4に更新する(OACはFunction URLオリジンごとに作られる)
- 実機確認: 実際に1件アップロード→削除し、①一覧から消える、②`objects/{id}.pdf`が404/403になる(CDNキャッシュ含む)、③`manifest.json`から消える、を確認する

## 実装Issueの作業内容(案)

- `lambda/delete-pdf`の実装(`lambda/common`への`jsonResponse`等の切り出しを含む)
- CDK: Lambda・Function URL・`/api/delete-pdf`ビヘイビア・`CfnPermission`・SSM Parameter・IAM
- Web: `web/common.js`への`postJson`切り出し、削除ボタンの追加
- READMEの更新(削除手順の追記、「共有したくない場合」の記述に削除手順へのリンク)
- CDK・Lambdaのテスト、実機確認

## 参照

- [docs/pdf-distribution-design.md](pdf-distribution-design.md) セクション10
- [docs/upload-ui-design.md](upload-ui-design.md)
- [cdk/lib/parchiva-stack.ts](../cdk/lib/parchiva-stack.ts)
- [lambda/common/manifest.ts](../lambda/common/manifest.ts) — ETagによる楽観的排他制御の既存実装
- [lambda/cleanup-pending/handler.ts](../lambda/cleanup-pending/handler.ts) — `createHandler`構成・削除系の既存実装
- [web/app.js](../web/app.js)
