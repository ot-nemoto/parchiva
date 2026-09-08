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

    subgraph DNS["DNS"]
        CF_DNS["Cloudflare<br/>nemoto.click ゾーン<br/>(CNAME手動登録)"]
        ACM["ACM証明書<br/>(us-east-1)"]
    end

    subgraph Edge["配信"]
        CFront["CloudFront<br/>(OAC)"]
    end

    subgraph Storage["S3"]
        WebBucket["WebBucket<br/>(静的サイト)"]
        DataBucket["DataBucket<br/>objects/*.pdf<br/>manifest.json"]
        LogBucket["LogBucket<br/>(アクセスログ, 90日で自動削除)"]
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

    CF_DNS -- "検証用CNAME(手動)" --> ACM
    ACM --> CFront
    CF_DNS -- "pdf→CNAME(手動)" --> CFront

    Browser -- "GET /, /manifest.json, /objects/*" --> CFront
    CFront --> WebBucket
    CFront --> DataBucket
    CFront -- "アクセスログ配信" --> LogBucket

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
| S3 `LogBucket` | CloudFront標準アクセスログの配信先。非公開、90日でLifecycle自動削除(詳細はセクション10) |
| CloudFront Distribution | OAC経由でWebBucket/DataBucketをオリジンとし、LogBucketへアクセスログを配信する単一ディストリビューション |
| Lambda `issue-upload-url` | presigned PUT URL発行 + manifestにpendingエントリ作成 |
| Lambda `update-manifest` | S3 ObjectCreatedイベント契機でpending→confirmed |
| Lambda `cleanup-pending` | 運用者がAWS CLIで手動実行、期限切れpendingを削除/自己修復(定期実行は不要。取りこぼしが頻発するようなら将来EventBridge Scheduler化を検討) |
| SQS Queue | `update-manifest` failure destination(DLQ) |
| ACM Certificate | `pdf.nemoto.click` 用(us-east-1、DNS検証。Route53 Hosted Zoneは使わずCloudflareへの手動CNAME登録で検証) |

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

- CloudFrontに独自ドメイン `pdf.nemoto.click` を割り当てる
- `nemoto.click` は現在Cloudflareが権威DNS(NS: `ophelia.ns.cloudflare.com`, `steven.ns.cloudflare.com`)
- Route53ホストゾーンは作成せず、Cloudflareに直接CNAMEレコードを手動登録する方式を採用する(月額$0.50の固定費回避のため)

### 手順(CDKデプロイと並行する手動作業)

1. CDKでACM証明書(us-east-1、DNS検証、`CertificateValidation.fromDns()`、hostedZone指定なし)をリクエストする定義を含めて`cdk deploy`を実行
2. 証明書の検証待ちでCloudFormationが一時停止するので、その間に`aws acm describe-certificate`等で払い出された検証用CNAMEレコード(Name/Value)を取得
3. Cloudflareの`nemoto.click`ゾーンに検証用CNAMEレコードを登録し、証明書が`ISSUED`になるまで待機(反映後、デプロイが自動継続しCloudFront Distributionが作成される)
4. 作成されたCloudFront Distributionドメイン(`dXXXXXXXX.cloudfront.net`)を、Cloudflareに`pdf`のCNAMEとして登録
5. 反映確認(`dig CNAME pdf.nemoto.click`など)

### コスト面の補足

- Route53ホストゾーンを作らないことで月額$0.50の固定費を回避する
- 一方でACM検証・CloudFrontエイリアスの登録はCDKだけでは完結せず、Cloudflareへの手動CNAME登録が発生する(初回のみ。証明書は検証用CNAMEが残っていれば自動更新され、CloudFront Distributionを作り直さない限り再登録は不要)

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
- リージョン: 特に指定がなければ `ap-northeast-1`(CloudFront用ACM証明書のみus-east-1)

## 8. 確定事項

| 項目 | 確定値 |
|---|---|
| サブドメイン名 | `pdf.nemoto.click` |
| リソース命名プレフィックス | `pdf-archive`(例: `pdf-archive-data-{account}-{region}`, `pdf-archive-issue-upload-url` のようにバケット名・Lambda関数名などの先頭に付与) |
| 属性(attributes)スキーマ | `category` / `tags` / `description` / `publishedDate`(全て任意項目、`title`のみ必須) |

## 9. 実装着手時の作業順序

1. CDKスタック実装(S3/CloudFront/Lambda/SQS/ACM)
2. `cdk deploy`実行 → ACM証明書検証待ちのタイミングでCloudflareに検証用CNAMEを手動登録 → 証明書発行後デプロイ継続
3. CloudFront DistributionドメインへのCNAMEをCloudflareに手動登録 → 反映確認
4. Lambda実装(issue-upload-url / update-manifest / cleanup-pending)
5. Web静的ファイル実装
6. デプロイ・動作確認

## 10. アクセスログ

- CloudFront標準アクセスログ(S3配信、CDKの`Distribution`の`enableLogging`/`logBucket`)を有効化する
- 目的: CloudWatchメトリクス(`Requests`等)は集計値のみでIPアドレスを含まないため、Basic認証の総当たり攻撃を調査する際にアクセス元IPを特定できない。標準ログにはリクエストごとの`c-ip`/`sc-status`等が記録される([参照](https://github.com/ot-nemoto/xxxapp/issues/28))
- リアルタイムログ(Kinesis Data Streams配信)ではなく標準ログを選んだ理由: 個人利用の低トラフィックでは配信の数分〜数時間の遅延で十分実用に足り、Kinesisのストリーム費用・設定の複雑さを避けられる
- ログ保存用に専用の`LogBucket`(S3)を新設する
  - `objectOwnership: BUCKET_OWNER_PREFERRED`でACLを有効化する必要がある(CloudFrontの標準ログ配信は`bucket-owner-full-control`のACL付与に依存しており、S3の2023年以降のデフォルト(ACL無効)のままでは配信に失敗する)
  - `removalPolicy: DESTROY` + `autoDeleteObjects: true`(ログは再生成不可な一次データではなく、Lifecycleでも自動削除する運用データのため。`DataBucket`とは異なり`WebBucket`と同じ扱い)
  - Lifecycleルールで90日後に自動削除(コスト最小化と、調査に必要な期間の確保のバランスで決定)
- **スコープ: このログは事後調査のための可視化であり、進行中の攻撃を自動的に遮断する仕組みではない**(配信自体に数分〜数時間の遅延があるため、リアルタイム防御には使えない)。WAFのレート制限ルールやCloudFrontディストリビューションの自動無効化といった能動的な防御策は別途検討中で、このログはその判断材料としても使う想定
