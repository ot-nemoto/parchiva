# PDF配信システム 設計方針

## 1. 背景・要件

- 約500MBのPDFファイルを複数、S3に配置してWeb経由でダウンロード可能にする
- 想定アクセス数: 1日20〜30回程度(同一PDFへのアクセスは1日2〜3回程度)
- PDFのファイル名はランダムな文字列にし、推測しにくくする
- ランダム文字列 ⇔ タイトル・属性のマッピングを管理する
- アップロード時に「タイトル」「属性」を付与できる
- Web側は一覧表示 + ダウンロードのみ(検索・ページング等は不要)

## 2. 配信方式

- S3バケットは非公開のまま、CloudFront + Origin Access Control (OAC) 経由で配信する
- 理由: 想定トラフィック(月375GB程度)はCloudFrontの恒久無料枠(月1TB + 1,000万リクエスト)に収まり実質無料。S3直接公開だと同トラフィックで月$30程度課金される上、バケットを公開する必要がありセキュリティ的にも劣る
- PDF自体は一度アップロードしたら不変(ランダム名なので上書きされない)なのでCloudFrontのキャッシュTTLは長くてよい

## 3. アーキテクチャ概要

### 構成図

```mermaid
flowchart LR
    subgraph Client["利用者"]
        Browser["ブラウザ"]
        Uploader["アップロード者<br/>(AWS CLI/SDK, IAM認証)"]
    end

    subgraph Edge["配信"]
        CFront["CloudFront<br/>(OAC)"]
    end

    subgraph Storage["S3"]
        WebBucket["WebBucket<br/>(静的サイト)"]
        DataBucket["DataBucket<br/>objects/*.pdf<br/>manifest.json"]
    end

    subgraph Compute["Lambda"]
        LambdaA["issue-upload-url<br/>(Function URL, IAM認証)"]
        LambdaB["update-manifest"]
        LambdaC["cleanup-pending"]
    end

    subgraph Async["非同期処理"]
        DLQ["SQS DLQ"]
        Operator["運用者<br/>(手動実行, AWS CLI)"]
    end

    Browser -- "GET /, /manifest.json, /objects/*" --> CFront
    CFront --> WebBucket
    CFront --> DataBucket

    Uploader -- "1.title/attributes" --> LambdaA
    LambdaA -- "2.presigned URL発行<br/>pendingエントリ追加" --> DataBucket
    LambdaA -- "3.presigned URL返却" --> Uploader
    Uploader -- "4.PDF本体を直接PUT" --> DataBucket

    DataBucket -- "5.ObjectCreatedイベント" --> LambdaB
    LambdaB -- "6.pending→confirmed" --> DataBucket
    LambdaB -- 失敗時 --> DLQ

    Operator -- "aws lambda invoke" --> LambdaC
    LambdaC -- 期限切れpending削除/自己修復 --> DataBucket
```

### リソース構成(単一CDKスタック)

| リソース | 役割 |
|---|---|
| S3 `DataBucket` | PDF本体(`objects/{id}.pdf`)と `manifest.json` を格納。非公開、SSE-S3暗号化 |
| S3 `WebBucket` | 静的サイト(`index.html`, `app.js`, `style.css`)。非公開 |
| CloudFront Distribution | OAC経由で上記2バケットをオリジンとする単一ディストリビューション |
| Lambda `issue-upload-url` | presigned PUT URL発行 + manifestにpendingエントリ作成 |
| Lambda `update-manifest` | S3 ObjectCreatedイベント契機でpending→confirmed |
| Lambda `cleanup-pending` | 運用者がAWS CLIで手動実行、期限切れpendingを削除/自己修復(定期実行は不要。取りこぼしが頻発するようなら将来EventBridge Scheduler化を検討) |
| SQS Queue | `update-manifest` failure destination(DLQ) |

### CloudFrontキャッシュビヘイビア

| パスパターン | オリジン | キャッシュ |
|---|---|---|
| `/*`(デフォルト) | WebBucket | 短〜中TTL(例: 5分) |
| `/objects/*` | DataBucket | 長期TTL(例: 1年、immutable) |
| `/manifest.json` | DataBucket | CachingDisabled(更新の即時反映を優先。invalidation呼び出しは実装しない) |

## 4. メタデータ管理

- `manifest.json`(S3内の1ファイル)で「ランダムファイル名 → タイトル・属性」を管理する
- DynamoDBやRDSは現時点では採用しない(規模的にオーバースペック)

### manifest.json スキーマ

```ts
interface ManifestEntry {
  id: string;               // ランダムID(32文字hex)
  key: string;               // "objects/{id}.pdf"
  title: string;
  attributes: Record<string, unknown>;
  status: "pending" | "confirmed";
  contentType: "application/pdf";
  size?: number;              // confirmed時に付与(bytes)
  createdAt: string;          // ISO8601
  confirmedAt?: string;       // ISO8601
}

interface Manifest {
  version: 1;
  items: ManifestEntry[];
}
```

Web側の一覧表示は `status === "confirmed"` のものだけを表示する。

### 属性(attributes)スキーマ

| フィールド | 型 | 必須 | 説明 |
|---|---|---|---|
| `category` | string | 任意 | 分類 |
| `tags` | string[] | 任意 | タグ |
| `description` | string | 任意 | 説明文 |
| `publishedDate` | string (YYYY-MM-DD) | 任意 | 公開日 |

`title` のみ必須。`attributes` 配下は全て任意項目とし、渡された分だけmanifestに保存する。

## 5. アップロードフロー

Lambda同期呼び出しは6MB、API Gatewayは10MBのペイロード上限があり、500MBのPDFは直接Lambda経由で送れないため、以下の2段階Lambda構成にする。

### Lambda-A: `issue-upload-url`

- 認証: **Lambda Function URL + AWS_IAM認証**(AWS CLI/SDKからSigV4署名で呼び出し。公開UIは作らない)

**Input:**
```json
{
  "title": "string (必須)",
  "attributes": {
    "category": "string (任意)",
    "tags": ["string"],
    "description": "string (任意)",
    "publishedDate": "YYYY-MM-DD (任意)"
  }
}
```

**処理:**
1. `title` バリデーション(必須・文字数上限)。`attributes` は任意項目のため渡された分だけ受け入れる
2. `id = crypto.randomBytes(16).toString('hex')`、`key = objects/{id}.pdf`
3. `manifest.json` をGET(ETag取得)→ `status: "pending"` のエントリを追加 → `PutObject` を `If-Match: <ETag>` 付きで実行。412エラー時は再取得してリトライ(楽観的排他制御)
4. `PutObjectCommand` に対して `getSignedUrl`(`ContentType: application/pdf`, 有効期限**15分**)でpresigned URL発行

**Output:**
```json
{
  "id": "a1b2c3...",
  "key": "objects/a1b2c3....pdf",
  "uploadUrl": "https://...",
  "expiresIn": 900
}
```

5. クライアントはLambdaを経由せず、presigned URLへ直接PUTでPDF本体をS3にアップロードする

### Lambda-B: `update-manifest`

- トリガー: S3 `ObjectCreated:Put`(prefix `objects/`, suffix `.pdf`)
- 処理: keyから該当エントリを検索 → 既に`confirmed`なら何もしない(べき等)→ `HeadObject`でサイズ取得 → `status: "confirmed"` に更新、`If-Match`で条件付き書き込み(リトライあり)
- 失敗時: Lambda非同期呼び出しの`onFailure`先をSQS DLQに設定し、検知・再処理できるようにする

### Lambda-C: `cleanup-pending`

- トリガー: なし(定期実行はせず、運用者が必要な時に`aws lambda invoke`で手動実行)
  - 理由: `update-manifest`のS3イベント駆動が正規の確認経路であり、`cleanup-pending`はごく稀な取りこぼしに対するセーフティネットに過ぎない。放置された`pending`エントリはWeb一覧(`confirmed`のみ表示)に影響せず実害もないため、常時稼働のスケジューラは過剰。取りこぼしが頻発するようなら将来EventBridge Schedulerでの定期実行化を検討する
- 処理: `status: "pending"` かつ `createdAt` から**24時間**超過のエントリを対象に、`HeadObject` で実体確認
  - 実体が存在すれば取りこぼしとして`confirmed`に自己修復
  - 存在しなければエントリ削除(presigned URL発行のみでアップロードされなかったケース)
  - しきい値を24時間と長めに取っている理由: presigned URLの署名検証はPUTリクエスト開始時のみで、S3へのボディ転送完了時までは保証されない。最大500MBのPDFを低速回線でアップロードする場合、URLの有効期限(15分)内にリクエストを開始しても転送自体は60分を超えて続く可能性があるため、アップロード中のエントリを誤って削除しないよう十分なマージンを取る

## 6. ドメイン・DNS

- 独自ドメインは使わず、CloudFrontのデフォルトドメイン(`dXXXXXXXX.cloudfront.net`、現在は`d13u64rvqzuwyg.cloudfront.net`)で配信する([#111](https://github.com/ot-nemoto/parchiva/issues/111))
  - 以前は独自ドメイン`pdf.nemoto.click`(Cloudflare DNSへの手動CNAME登録 + us-east-1のACM証明書)を使っていた。これを廃止したことで、DNS・証明書まわりの手動作業と、us-east-1の証明書スタックが不要になった
- ドメインはCDKでハードコードせず、`distribution.distributionDomainName`からデプロイ時に解決する
  - Data BucketのCORS(ブラウザからpresigned URLへのPUT用)で許可するオリジンも、これを使う
  - Data BucketはDistributionのオリジンなので、バケットの`cors`プロパティからDistributionを参照すると循環参照になる。そのため、Distribution作成後に`AwsCustomResource`で`s3:PutBucketCors`を呼んで設定する
- 現在のドメインは`parchiva-stack`の出力`DistributionDomainName`で確認できる。`scripts/upload.sh`も、ダウンロードURLの表示にこの値を使う
- Distributionを作り直すとドメインが変わり、共有済みのURLは無効になる

### 独自ドメインからの移行手順(#111、1回限り)

証明書スタックはCDKアプリから外したので、`cdk destroy`では消せない。次の順番で手動で片付ける。

1. #111のPRをマージし、CIによる`pdf-archive-stack`のデプロイ完了を確認する(Distributionから証明書が外れる)
2. `npx cdk deploy pdf-archive-cicd-stack`を手動で実行する(デプロイロールからus-east-1のAssumeRoleが外れる)
   - **必ず手順1の後に行う。** 先に行うと、develop上の旧コードのCIデプロイがus-east-1にアクセスできず失敗する
3. 証明書スタックの削除保護を外して削除する

   ```sh
   aws cloudformation update-termination-protection --no-enable-termination-protection \
     --stack-name pdf-archive-certificate-stack --region us-east-1
   aws cloudformation delete-stack --stack-name pdf-archive-certificate-stack --region us-east-1
   ```

4. Cloudflareの`nemoto.click`ゾーンから、`pdf`のCNAMEとACM検証用のCNAMEを削除する(`pdf`のCNAMEは、使われていないCloudFrontドメインを指したまま残るので早めに消す)

## 7. ディレクトリ構成

```
repo/
├── cdk/                      # CDKスタック定義
├── lambda/
│   ├── issue-upload-url/     # presigned URL発行
│   ├── update-manifest/      # S3イベント→manifest更新
│   └── cleanup-pending/      # 期限切れpendingの掃除
├── web/                      # 静的サイト(index.html, app.js等)
└── cdk.json
```

- CDK/Lambdaの実装言語: TypeScript(Node.jsランタイム)
- Web: Next.js等は使わず、素のHTML + Vanilla JSで実装(manifest.jsonをfetchして一覧レンダリング、CloudFrontドメイン経由のURLでダウンロードリンクを出す)
- リージョン: `ap-northeast-1`

## 8. 確定事項

| 項目 | 確定値 |
|---|---|
| ドメイン | CloudFrontのデフォルトドメイン(独自ドメインは使わない。セクション6参照) |
| リソース命名プレフィックス | `parchiva`(例: `parchiva-data-{account}-{region}`, `parchiva-issue-upload-url` のようにバケット名・Lambda関数名などの先頭に付与) |
| 属性(attributes)スキーマ | `category` / `tags` / `description` / `publishedDate`(全て任意項目、`title`のみ必須) |

## 9. 実装着手時の作業順序

1. CDKスタック実装(S3/CloudFront/Lambda/SQS)
2. `cdk deploy`実行
3. Lambda実装(issue-upload-url / update-manifest / cleanup-pending)
4. Web静的ファイル実装
5. デプロイ・動作確認

## 10. `objects/*`のCORS対応(Basic認証を外す)

> このセクションの内容(Basic認証を外す・CORSヘッダーを付ける)はセクション11ですべて廃止した。経緯として残す。

- `objects/*`(PDF本体)からBasic認証を外し、代わりに`Access-Control-Allow-Origin: *`を返すCloudFront Response Headers Policyを付与する([#53](https://github.com/ot-nemoto/parchiva/issues/53))
- 背景: `/`(一覧)・`manifest.json`にBasic認証を追加した(#21)後も、`objects/*`自体は元々セクション1の「ランダムな文字列で推測しにくくする」設計だけで十分保護されている。別ドメインのページからPDFを`fetch`で読み込みたいという要望に対し、Basic認証が絡むとCORSのpreflight(OPTIONS)がAuthorizationヘッダー無しで来て認証エラーになる、または別ドメインのJSに資格情報を持たせる必要がある、という問題があったため、`objects/*`だけ元の設計(ランダムIDのみで保護)に戻した
- **`/`・`manifest.json`はBasic認証を維持する**。ここを外すと全PDFのID・タイトルが誰でも見えるようになり、「ランダムIDだから安全」という前提が崩れるため
- 代替案として、S3署名付きURL(有効期限あり)+S3ネイティブCORSも検討したが、CloudFrontを経由しないため365日キャッシュ・無料枠の恩恵が無くなる。CloudFrontの署名付きURL(Trusted Key Group)でキャッシュを維持する案も検討したが、既存のBasic認証Function(viewer-request)と別レイヤーの話になり、Functionの改修(署名検証をパスしたリクエストは認証スキップする分岐)が必要で複雑さが増すため見送った
- **トレードオフ**: `objects/*`のURLを知っている人は、期限なく永続的にアクセスできる(署名付きURLのような自動失効は無い)。共有したPDFへのアクセスを後から止めたい場合は、そのPDFを削除するか別IDで再アップロードし直す必要がある

## 11. PDFビューアの取り込み(CORS対応の廃止・`objects/*`のBasic認証復活)

- 「別画面で開く」の遷移先を、別ドメイン(GitHub Pages)の[ot-nemoto/pdf-viewer](https://github.com/ot-nemoto/pdf-viewer)から、このリポジトリに取り込んだビューア(`viewer/`。`/viewer/index.html`で配信)に変更した。CloudFrontの`defaultRootObject`は`/`にしか効かず、OACのS3オリジンはディレクトリインデックスを持たない(`/viewer/`は存在しないキー`viewer/`を要求して403になる)ため、リンクは`index.html`まで指定する
- ビューアは一覧と同じCloudFrontディストリビューションから配信されるため、`objects/*`の取得は同一オリジンになる。そのためセクション10で追加した`objects/*`のCORS Response Headers Policyと、OPTIONSプリフライトに応答するCloudFront Functionは廃止した(`objects/*`はデフォルトのGET/HEADのみ)
- Data BucketのS3ネイティブCORS(ブラウザからpresigned URLへのPUT用、セクション6)はアップロード用で別物のため維持する
- **`objects/*`にBasic認証を掛け直した**(セクション10を撤回)。外していた理由は別ドメインのビューアからの`fetch`のためだけで、同一オリジンになった今は、ビューアの`fetch`・サムネイルの`<img>`・ダウンロードリンクのいずれにもブラウザが記憶したBasic認証の資格情報が付くため不要になった。これでセクション10のトレードオフ(URLを知っていれば誰でも期限なくアクセスできる)も解消される。代わりに、PDFのURLを第三者に共有する場合は相手にも資格情報が必要になる
- 認証(現在は[メールでのログイン](login-design.md)に切り替え中)は`viewer-request`で検証するため、CloudFrontにキャッシュ済み(365日)のPDFでも毎回認証される
- ビルド・デプロイ: `viewer/`をViteでビルドし、出力を`web/viewer/`(gitignore対象)に置く。既存の`web/`の`BucketDeployment`がそのままアップロード・invalidationする。未ビルドのままデプロイすると「別画面で開く」が404になる(かつ既存のビューアがpruneで消える)ため、CDKの合成時に`web/viewer/index.html`の存在を検査し、無ければエラーにする
- 同一オリジンのPDFは確認ダイアログ(第三者が作ったリンクで任意のPDFを開かせないためのもの)を出さずに開く。別オリジンのURLを`?pdf=`に渡した場合は従来どおり確認ダイアログを出す(CORSが無いと読めない点も従来どおり)
