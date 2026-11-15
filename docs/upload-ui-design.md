# Web UIアップロード機能 設計

現状、PDFのアップロードは`scripts/upload.sh`(CLI、`aws lambda invoke`によるIAM認証)からのみ可能([docs/upload-script-design.md](upload-script-design.md)参照)。運用者がブラウザの画面からもアップロードできるようにする。

## 方針

- 既存のCloudFront + サイト全体Basic Auth([#21](https://github.com/ot-nemoto/xxxapp/issues/21))をそのまま流用し、認証機構を増やさない
- `scripts/upload.sh`によるCLI運用は変更しない。2つの経路(CLI/Web)が並存する
- フレームワーク無し・依存最小限の方針を維持する(`web/`の既存vanilla JS実装と同じ考え方)

## 全体構成

```mermaid
flowchart LR
    subgraph Client["利用者"]
        Browser["ブラウザ<br/>(Basic Auth 済み)"]
        CLI["CLI(運用者PC)<br/>scripts/upload.sh・IAM認証"]
    end

    subgraph Edge["CloudFront(Basic Auth)"]
        Static["/, /index.html, /app.js, /style.css"]
        UploadApi["/api/upload-url (NEW)"]
        ManifestPath["manifest.json"]
        ObjectsPath["objects/*<br/>(当時はBasic Auth無し。現在は有り)"]
    end

    subgraph Storage["S3"]
        WebBucket["Web Bucket"]
        DataBucket["Data Bucket<br/>manifest.json / objects/*.pdf"]
    end

    subgraph Compute["Lambda"]
        IssueFn["issue-upload-url<br/>(Function URL)"]
        UpdateFn["update-manifest"]
    end

    Browser -- "① POST title/attributes" --> UploadApi
    UploadApi -- "OAC(SigV4・NEW)" --> IssueFn
    IssueFn -- "② pending書込み+URL発行" --> DataBucket
    Browser -- "③ PUT本体(presigned・CORS追加 NEW)" --> DataBucket
    DataBucket -- "④ S3イベント" --> UpdateFn
    UpdateFn -- "⑤ confirmed更新" --> DataBucket
    Browser -- "GET(ポーリング)" --> ManifestPath
    ManifestPath --> DataBucket
    Browser -- GET --> Static
    Static --> WebBucket
    Browser -- GET --> ObjectsPath
    ObjectsPath --> DataBucket
    CLI -- "invoke(IAM・既存)" --> IssueFn

    classDef new fill:#dcf0e8,stroke:#0e7d5f,color:#075c45;
    class UploadApi,IssueFn new;
```

緑色(`UploadApi`・`IssueFn`)が新規に追加・変更する部分。それ以外(静的サイト配信・`manifest.json`配信・`objects/*`配信・CLI経路)は既存のまま変更しない。

## 決定事項

### 1. issue-upload-urlへの新しい呼び出し経路をどう用意するか

- **案A(採用)**: CloudFrontに`/api/upload-url`ビヘイビアを追加し、既存のBasic Auth Function([pdf-archive-stack.ts](../cdk/lib/pdf-archive-stack.ts)の`withBasicAuth`)を付与、オリジンをissue-upload-urlのFunction URLにする
- 案B: Function URLを直接公開(`pdf-archive-issue-upload-url....lambda-url.ap-northeast-1.on.aws`)し、Lambda内で独自にBasic認証・CORSを実装する
- **採用理由**: 案Aはブラウザから見て同一オリジン(当時は`pdf.nemoto.click`。現在はCloudFrontのデフォルトドメイン)へのリクエストになるため、認証機構が既存のCloudFront Function 1箇所に一元化でき、CORS設定も一切不要になる。案Bは別オリジンになるため、Basic認証・CORS双方をLambda内に自前実装する必要があり、認証ロジックが2箇所(CloudFront Function・Lambda)に分散して二重管理になる
- **実装時の要確認事項**: 既存の`/`・`manifest.json`ビヘイビア([pdf-archive-stack.ts](../cdk/lib/pdf-archive-stack.ts))は`allowedMethods`未指定(デフォルトのGET/HEADのみ)なので、`/api/upload-url`ビヘイビアだけは明示的に`AllowedMethods.ALLOW_ALL`等でPOSTを許可する必要がある。指定を忘れると①のPOSTがissue-upload-urlに届く前にCloudFrontに拒否される

### 2. issue-upload-urlのFunction URLをCloudFront経由に限定する方法

現状issue-upload-urlは`authType: AWS_IAM`のみで、Function URL自体は実質未使用([lambda/issue-upload-url](../lambda/issue-upload-url)・[pdf-archive-stack.ts](../cdk/lib/pdf-archive-stack.ts)参照。CLIは`aws lambda invoke`という別のInvoke APIを使っており、READMEに記載の通りFunction URLへの直接SigV4署名呼び出しは`aws login`のようなDPoPバインド型認証情報の環境では動作しないため採用していない経緯がある)。

Web UI用にCloudFront経由の呼び出しを可能にする必要があるが、単純に`authType`を`NONE`にすると誰でも直接Function URLを叩けてしまう。

- **案A(採用)**: [CloudFront Origin Access Control (OAC) for Lambda Function URL](https://aws.amazon.com/about-aws/whats-new/2024/04/amazon-cloudfront-oac-lambda-function-url-origins)を使う。`authType`は`AWS_IAM`のまま変更せず、CloudFrontがOAC経由でSigV4署名してオリジンへ転送する。Lambda側にはCloudFrontサービスプリンシパル(`cloudfront.amazonaws.com`)からの`lambda:InvokeFunctionUrl`を、該当ディストリビューションARNに限定して許可するリソースベースポリシーを追加する
- 案B: `authType`を`NONE`にし、CloudFrontのViewerRequest Functionで合言葉ヘッダーを付与、Lambda側で検証する
- **採用理由**: 本リポジトリが使用しているCDK(`package.json`指定のv2.269.0)には`FunctionUrlOrigin.withOriginAccessControl()`が既に存在し、既存の`S3BucketOrigin.withOriginAccessControl()`(`webOrigin`・`dataOrigin`で使用中)と全く同じ考え方・書き方で完結する。`authType`を変える必要が無いためCLI経由(`aws lambda invoke`)の既存動作にも一切影響しない。案Bは合言葉ヘッダーというCDK標準機能の範囲外の自前実装になり、値のローテーション等シークレット管理が余計に増える
- **実装時の要確認事項**: `FunctionUrlOrigin.withOriginAccessControl()`がLambda側の`AddPermission`(`lambda:InvokeFunctionUrl`をCloudFrontサービスプリンシパルへ許可)まで自動生成するか、`cdk synth`後のテンプレートで確認する。生成されない場合は`issueUploadUrlFn.addPermission(...)`等を明示的に追加する

### 3. presigned PUTをブラウザから直接行うための変更

- PDF本体のPUTは既存の設計通りCloudFrontを経由させず、S3へ直接行う。presigned URLの仕組み自体([lambda/issue-upload-url/index.ts](../lambda/issue-upload-url/index.ts)の`getSignedUrl`)は変更しない
- 呼び出し元がCLI(`curl -T`)からブラウザ(`fetch`によるPUT)に変わるため、**Data BucketにS3ネイティブのCORS設定を新規に追加する**必要がある(`AllowedMethods: [PUT, OPTIONS]`, `AllowedOrigins: ["https://pdf.nemoto.click"]`, `AllowedHeaders: ["content-type"]`程度を想定)
  - [#111](https://github.com/ot-nemoto/xxxapp/issues/111)で独自ドメインを廃止した。現在は`AllowedOrigins`にDistributionのデフォルトドメイン(`https://dXXXXXXXX.cloudfront.net`)を入れ、Distribution作成後に`AwsCustomResource`(`s3:PutBucketCors`)で設定している(詳細は[pdf-distribution-design.md](pdf-distribution-design.md)セクション6)
- これは`objects/*`用に既に付与しているCloudFront Response Headers Policy(`objectsCorsPolicy`。ダウンロード用の`GET, HEAD`のみ許可)とは別物である点に注意。あちらはCloudFrontのレスポンスヘッダーポリシーで、PUTの行き先であるS3バケット自体にはCORS設定が無い(PUTはCloudFrontを経由しないため、S3バケット側のネイティブCORS設定でしか制御できない)

### 4. アップロード画面のURL構成

- **案A(採用)**: `index.html`(一覧)には含めず、別ページ`web/upload.html`(+`web/upload.js`)を新設する。URLは`https://pdf.nemoto.click/upload.html`(当時。[#111](https://github.com/ot-nemoto/xxxapp/issues/111)以降はCloudFrontのデフォルトドメインの`/upload.html`)。`index.html`のヘッダーから当該ページへのリンクを1本張る
- 案B: `index.html`に一覧とアップロードフォームを両方埋め込む(単一ページ化)
- **採用理由**: 案Aは既存の「1ファイル1責務」の構成(`index.html`+`app.js` = 一覧表示専用)を崩さない。一覧を見るだけの訪問でアップロード用JSまで読み込む必要も無くなる。CloudFront側の変更は不要(`upload.html`は他の静的ファイルと同じくデフォルトビヘイビア=既存のBasic Authにそのまま乗る。新規ビヘイビアが要るのは`/api/upload-url`のみ)
- **実装時の要確認事項**: `BucketDeployment`の`distributionPaths`([pdf-archive-stack.ts](../cdk/lib/pdf-archive-stack.ts))に`/upload.html`・`/upload.js`を追加し、デプロイの度にキャッシュ無効化されるようにする

### 5. アップロードフォームの入力項目

- `scripts/upload.sh`の属性セットのうち、**カテゴリ・公開日は現時点でWeb UIには含めない**。表示する項目は: ファイル(必須)、タイトル(必須)、タグ(任意・複数)、説明(任意)
  - カテゴリ・公開日はissue-upload-url側の仕様(`attributes`は任意項目)としては存在し続ける。CLI(`scripts/upload.sh --category`/`--published-date`)からは引き続き設定可能で、Web UIから未設定のまま登録されたエントリも後から`manifest.json`を直接編集すれば設定できる(README「登録済みのタイトル・属性を修正したい」と同じ手順)
  - 必要になった場合はWeb UI側にフィールドを追加するだけで済む(Lambda側の変更は不要)
- バリデーションはissue-upload-url Lambda側の既存ロジック([lambda/issue-upload-url/index.ts](../lambda/issue-upload-url/index.ts)の`parseRequestBody`)にそのまま委ねる。クライアント側は必須項目(ファイル・タイトル)の入力チェック程度に留め、二重実装しない

### 6. アップロード完了確認の見せ方

- 既存の`web/app.js`と同じ手法(`fetch("/manifest.json")`)でポーリングし、対象idのエントリが`confirmed`になったらUI上に成功表示する。`scripts/upload.sh`の「確認(ポーリング)」ステップと同じ考え方をブラウザ版に移植する
- PUT自体が完了した時点で「アップロード成功」を表示し、ポーリングがタイムアウトしても失敗扱いにはしない(`scripts/upload.sh`と同じ方針。反映待ちの可能性がある旨のみ表示する)

## 参照

- [README.md](../README.md) 「PDFをアップロードする」
- [docs/upload-script-design.md](upload-script-design.md)
- [docs/pdf-distribution-design.md](pdf-distribution-design.md)
- [cdk/lib/pdf-archive-stack.ts](../cdk/lib/pdf-archive-stack.ts)
- [lambda/issue-upload-url/index.ts](../lambda/issue-upload-url/index.ts)
