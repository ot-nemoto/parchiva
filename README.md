# xxxapp - PDF配信システム

約500MBまでのPDFをS3 + CloudFrontで配信する個人用アーカイブシステム。設計の詳細は[docs/pdf-distribution-design.md](docs/pdf-distribution-design.md)を参照。

このドキュメントは、運用者(自分)がPDFをアップロードするための実行手順。

## 前提条件

- このプロジェクトのAWSアカウントにアクセスできるAWS CLIの認証情報が設定済み
- [jq](https://jqlang.github.io/jq/)がインストール済み

## デプロイする

`pdf-archive-stack`(PDF配信本体)の通常の更新は、`develop`ブランチへのマージを契機にGitHub Actions([.github/workflows/ci.yml](.github/workflows/ci.yml))が自動で`cdk deploy`する。手元で手動デプロイする必要は無い。設計の詳細は[docs/cd-design.md](docs/cd-design.md)を参照。

手動での`cdk deploy`が必要になるのは以下のケースのみ:

- **初回セットアップ時**: `pdf-archive-cicd-stack`(GitHub Actionsが使うOIDCプロバイダ・IAMロール)自体がまだ存在せず、GitHub Actionsがまだ何もデプロイできない状態のため、最初の1回は必ず手動で`cdk deploy pdf-archive-cicd-stack`を実行し、出力される`DeployRoleArn`をGitHub Repository variable `AWS_DEPLOY_ROLE_ARN`に設定する必要がある
- `pdf-archive-certificate-stack`(ACM証明書)・`pdf-archive-cicd-stack`自体を(初回セットアップ後に)変更した時(意図的に自動デプロイの対象外にしている。理由は[docs/cd-design.md](docs/cd-design.md)セクション2参照)
- GitHub Actionsが使えない状況での緊急デプロイ

これらのスタックはBasic認証の資格情報も必要とする(`cdk/bin/pdf-archive.ts`が対象スタックに関わらず`PdfArchiveStack`を構築するため)。手動デプロイする場合は、リポジトリには一切コミットせず環境変数で渡す。

```sh
export BASIC_AUTH_USER="任意のユーザー名"
export BASIC_AUTH_PASSWORD="任意のパスワード"

npx cdk deploy <スタック名>
```

環境変数が未設定の場合、`cdk synth`/`cdk deploy`はエラーで停止する。

Basic認証の資格情報を変更したい場合は、GitHub Secrets(`BASIC_AUTH_USER`/`BASIC_AUTH_PASSWORD`)を更新してから、GitHub Actionsの`workflow_dispatch`で`pdf-archive-stack`を再デプロイする(`gh workflow run ci.yml --ref develop`、またはGitHub UIの「Run workflow」)。

```sh
gh secret set BASIC_AUTH_USER --body "新しいユーザー名"
gh secret set BASIC_AUTH_PASSWORD --body "新しいパスワード"
gh workflow run ci.yml --ref develop
```

## PDFをアップロードする

`scripts/upload.sh`でpresigned URL発行→アップロード→`confirmed`確認までを1コマンドで実行できる。

```sh
./scripts/upload.sh ./report.pdf \
  --title "2026年度 予算計画" \
  --category 経理 \
  --tag 重要 --tag 2026年度 \
  --description "第3四半期の実績を含む" \
  --published-date 2026-09-01
```

`--title`のみ必須で、`--category`/`--tag`(複数指定可)/`--description`/`--published-date`は任意。詳細な設計は[docs/upload-script-design.md](docs/upload-script-design.md)を参照。

### 手動での手順

スクリプトが使えない場合や、内部の動作を理解したい場合は以下の手動手順を参照(`scripts/upload.sh`が内部で行っていることと同じ)。

#### 1. presigned URLを発行する

`issue-upload-url` Lambdaを呼び出し、アップロード先のpresigned URLを発行する。

> [!NOTE]
> Lambda Function URL(IAM認証)への直接SigV4署名HTTP呼び出しは、`aws login`のようなDPoPバインド型の認証情報を使っている環境では動作しない(標準的なSigV4署名では検証が通らない)。そのため、Lambdaの標準Invoke API経由(`aws lambda invoke`)で呼び出す。

```sh
aws lambda invoke \
  --function-name pdf-archive-issue-upload-url \
  --cli-binary-format raw-in-base64-out \
  --payload "$(jq -n --arg body '{"title":"タイトル","attributes":{"category":"分類","tags":["タグ1","タグ2"],"description":"説明文","publishedDate":"2026-01-01"}}' '{body: $body, isBase64Encoded: false}')" \
  /tmp/upload-response.json

cat /tmp/upload-response.json | jq -r '.body | fromjson'
```

`title`のみ必須、`attributes`配下はすべて任意。不要な項目は省略してよい(例: `'{"title":"タイトル"}'`)。

出力例:

```json
{
  "id": "a1b2c3...",
  "key": "objects/a1b2c3....pdf",
  "uploadUrl": "https://....s3.ap-northeast-1.amazonaws.com/objects/a1b2c3....pdf?X-Amz-...",
  "expiresIn": 900
}
```

#### 2. presigned URLへPDFをアップロードする

```sh
UPLOAD_URL=$(cat /tmp/upload-response.json | jq -r '.body | fromjson | .uploadUrl')

curl -sS -T ./document.pdf -H "Content-Type: application/pdf" "$UPLOAD_URL"
```

> [!IMPORTANT]
> `-H "Content-Type: application/pdf"` を必ず指定すること。presigned URLは`Content-Type`ヘッダーを強制しない(署名対象に含まれない)ため、省略すると`binary/octet-stream`として保存され、ブラウザでPDFとして正しく扱われない場合がある。

#### 3. アップロードが反映されたことを確認する

`update-manifest` LambdaがS3イベントを契機に自動で`pending` → `confirmed`に更新する(通常は数秒以内)。

サイト全体にBasic認証を掛けているため(下記「サイトへのアクセス」参照)、`curl`には`-u`で認証情報を渡す。

> [!NOTE]
> `$BASIC_AUTH_USER`/`$BASIC_AUTH_PASSWORD`はこのシェルで自分でexportする必要がある環境変数(GitHub Actionsの自動デプロイ導入後は、通常のデプロイ作業で毎回exportするわけではなくなったため、忘れていても不自然ではない)。値を忘れた場合は下記「Basic認証の資格情報を確認する」を参照。

```sh
curl -s -u "$BASIC_AUTH_USER:$BASIC_AUTH_PASSWORD" https://pdf.nemoto.click/manifest.json | jq '.items[] | select(.id == "'"$(cat /tmp/upload-response.json | jq -r '.body | fromjson | .id')"'")'
```

`"status": "confirmed"`になっていればアップロード完了。`https://pdf.nemoto.click/`の一覧にも表示される(ブラウザでは初回アクセス時にユーザー名/パスワードの入力を求められる)。

## サイトへのアクセス

Web一覧・PDFダウンロード(`objects/*`)・`manifest.json`のすべてにBasic認証が掛かっている(CloudFront Functionで検証)。ブラウザでは初回のみ入力を求められ、以降はブラウザが認証情報を記憶する(ブラウザを閉じるまでなど。詳細は#21のコメント参照)。認証情報はGitHub Secrets(`BASIC_AUTH_USER`/`BASIC_AUTH_PASSWORD`)で管理している。忘れた場合はトラブルシューティングの「Basic認証の資格情報を確認する」を参照。

## トラブルシューティング

### presigned URLの有効期限が切れた

presigned URLの有効期限は15分(`expiresIn: 900`)。期限切れ後にPUTすると署名エラーで失敗する。手順1からやり直して新しいURLを発行する(古いURLに対応する`pending`エントリは、24時間経過後に`cleanup-pending`が自動的に削除する。手動で早く消したい場合は下記「`cleanup-pending`を手動実行する」を参照)。

### `Content-Type`を指定し忘れてアップロードしてしまった

S3オブジェクト自体を再アップロードせずにメタデータだけ修正できる:

```sh
DATA_BUCKET=$(aws s3api list-buckets --query "Buckets[?starts_with(Name, 'pdf-archive-data-')].Name" --output text)
KEY="objects/a1b2c3....pdf"  # 対象のkey

aws s3api copy-object \
  --bucket "$DATA_BUCKET" \
  --copy-source "$DATA_BUCKET/$KEY" \
  --key "$KEY" \
  --content-type application/pdf \
  --metadata-directive REPLACE
```

### 登録済みのタイトル・属性(タグ等)を修正したい

アップロード後にタイトルやタグを変更する専用の仕組みは無いため、`manifest.json`を直接編集する。1コマンドにまとめず、ステップごとに分けて実行すること(特に手順2はコマンド中の`<...>`を実際の値に書き換える必要があるため、まとめてコピペすると書き換えを忘れやすい)。

```sh
DATA_BUCKET=$(aws s3api list-buckets --query "Buckets[?starts_with(Name, 'pdf-archive-data-')].Name" --output text)
```

**1. 対象のidを確認する**

`--if-match`用のETagは、この時点(編集前の内容を読み込むタイミング)でまとめて取得しておく。アップロード直前(手順3)に取得し直すと、その間に他の書き込み(新規アップロード等)があっても検知できず`--if-match`が実質意味を持たなくなるため。

```sh
ETAG=$(aws s3api get-object --bucket "$DATA_BUCKET" --key manifest.json /tmp/manifest.json --query ETag --output text)
jq -r '.items[] | "\(.id)\t\(.title)\t\(.attributes.tags // [])"' /tmp/manifest.json
```

**2. 編集する**

下記はtagsを書き換える例。`<対象のid>`/`<新タグ1>`/`<新タグ2>`を実際の値に書き換えてから実行すること。

```sh
jq '(.items[] | select(.id == "<対象のid>") | .attributes.tags) = ["<新タグ1>", "<新タグ2>"]' /tmp/manifest.json > /tmp/manifest-updated.json
```

`title`を変えたい場合は`.title = "新しいタイトル"`のように、`.attributes`の他のキー(`category`/`description`/`publishedDate`)も同様の書き方で編集できる。

複数のidをまとめて修正したい場合は、`|`で更新式をつないで1回のjq呼び出しにする(読み込み・書き込みも1回のままでよい)。

```sh
jq '
  (.items[] | select(.id == "<id1>") | .attributes.tags) = ["<新タグ1>", "<新タグ2>"]
  | (.items[] | select(.id == "<id2>") | .title) = "<新しいタイトル>"
' /tmp/manifest.json > /tmp/manifest-updated.json
```

**3. アップロードする**

```sh
aws s3api put-object --bucket "$DATA_BUCKET" --key manifest.json --body /tmp/manifest-updated.json --content-type application/json --if-match "$ETAG"
```

> [!IMPORTANT]
> 手順2の`<対象のid>`などのプレースホルダーは実際の値に置き換えること。置き換えずに実行すると`select`が何にもマッチせず、データは変更されないままファイルだけが書き込まれる(実害はないが無意味な操作になる)。

> [!NOTE]
> `--if-match`により、他の書き込み(新規アップロード等)と競合した場合は失敗して上書き事故を防ぐ。412エラーで失敗した場合は手順1からやり直す(最新の内容とETagを再取得する)。

### アップロードしたのに`pending`のまま`confirmed`にならない

通常は数秒で`update-manifest`が確認する。しばらく待っても変わらない場合は、DLQを確認する。

### DLQ(失敗した`update-manifest`呼び出し)を確認する

> [!NOTE]
> 現時点でスタック内のSQSキューは`update-manifest`用DLQの1つのみのため、下記のクエリで一意に取得できる。将来別のキューが追加された場合はこのクエリが複数件返すようになるので、その際は`--query`にキュー名などの条件を追加して絞り込むこと。

```sh
DLQ_URL=$(aws cloudformation describe-stack-resources \
  --stack-name pdf-archive-stack \
  --query "StackResources[?ResourceType=='AWS::SQS::Queue'].PhysicalResourceId" \
  --output text)

# --wait-time-seconds で長時間ポーリングにし、メッセージの取りこぼしを防ぐ
aws sqs receive-message --queue-url "$DLQ_URL" --max-number-of-messages 10 --wait-time-seconds 5
```

メッセージがあれば、`requestPayload`から対象のS3オブジェクトキーを確認できる。原因を解消した後、対象の`pending`エントリはそのオブジェクトが実在すれば`cleanup-pending`の手動実行で`confirmed`に自己修復される(下記参照)。確認後、不要なメッセージは`aws sqs purge-queue --queue-url "$DLQ_URL"`で削除できる。

### `cleanup-pending`を手動実行する

`update-manifest`が取りこぼした`pending`エントリ(24時間超過)の自己修復・削除は自動実行されないため、必要なときに手動で実行する。

```sh
aws lambda invoke --function-name pdf-archive-cleanup-pending /tmp/cleanup-response.json
cat /tmp/cleanup-response.json
```

`{"confirmed": N, "deleted": M}`が返る。

### 現在のアクセス数を確認する

CloudFrontは`Requests`/`4xxErrorRate`等のメトリクスを追加費用なしでCloudWatchに自動送信している。CloudFrontはグローバルサービスのため、メトリクスは常に`us-east-1`リージョンで確認する。

```sh
DIST_ID=$(aws cloudfront list-distributions --query "DistributionList.Items[?contains(Aliases.Items, 'pdf.nemoto.click')].Id" --output text)

aws cloudwatch get-metric-statistics \
  --region us-east-1 \
  --namespace AWS/CloudFront \
  --metric-name Requests \
  --dimensions Name=DistributionId,Value="$DIST_ID" Name=Region,Value=Global \
  --start-time "$(date -u -d '24 hours ago' +%Y-%m-%dT%H:%M:%S)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%S)" \
  --period 3600 \
  --statistics Sum
```

`--metric-name`は`4xxErrorRate`(Basic認証失敗の割合の目安)や`BytesDownloaded`にも変更できる。`--period`(秒)を大きくするほど長期間を遡れるが、これはCloudWatch共通の仕様で粒度ごとに保持期間の上限が決まっている。

| `--period` | 粒度 | 保持期間 |
|---|---|---|
| 60 | 1分 | 15日 |
| 300 | 5分 | 63日 |
| 3600 | 1時間 | 455日(約15ヶ月) |

### アクセスログ(IPアドレス等)を確認する

上記のCloudWatchメトリクスは集計値のみで、アクセス元IPアドレスや個別リクエストのパス・ステータスコードは含まれない。総当たり攻撃の調査等でこれらが必要な場合は、CloudFrontの標準アクセスログ(S3に保存。90日でLifecycleルールにより自動削除)を参照する。

> [!NOTE]
> ログの配信には数分〜(場合により)数時間の遅延がある。配信頻度は1時間に複数回で、アクセスが無い時間帯のログファイルは生成されない。

> [!NOTE]
> 現時点でこのスタック内の`pdf-archive-logs-`で始まるバケットは`LogBucket`の1つのみのため、下記のクエリで一意に取得できる。将来同じプレフィックスのバケットが増えた場合はこのクエリが複数件返すようになるので、その際は`--query`にリージョン名などの条件を追加して絞り込むこと。

**1. ログファイルの一覧を確認する**

```sh
LOG_BUCKET=$(aws s3api list-buckets --query "Buckets[?starts_with(Name, 'pdf-archive-logs-')].Name" --output text)
aws s3 ls "s3://$LOG_BUCKET/cloudfront/" --recursive | tail -20
```

**2. 対象のログファイルをダウンロードする**

```sh
aws s3 cp "s3://$LOG_BUCKET/cloudfront/<ログファイル名>" /tmp/cf-log.gz
```

**3. 内容を確認する**

[標準ログのフィールド定義](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/standard-logs-reference.html)上、5列目が`c-ip`(アクセス元IP)、9列目が`sc-status`(HTTPステータスコード)。`#`で始まる行はヘッダー/コメントなので除外する。

```sh
zcat /tmp/cf-log.gz | awk '!/^#/'
```

Basic認証失敗(401)をIPごとに集計する例:

```sh
zcat /tmp/cf-log.gz | awk -F'\t' '!/^#/ && $9 == 401 {print $5}' | sort | uniq -c | sort -rn
```

### Basic認証の資格情報を確認する

`BASIC_AUTH_USER`/`BASIC_AUTH_PASSWORD`をexportしたシェルを閉じてしまった場合など、資格情報を忘れたときは、デプロイ済みのCloudFront Function本体からbase64値を取り出して復元できる(平文でどこにも保存されていないため、この方法以外で確認する手段は無い)。

```sh
aws cloudfront get-function --name pdf-archive-basic-auth --stage LIVE /tmp/basic-auth-function.js > /dev/null
grep -o 'expectedCredentials = "[^"]*"' /tmp/basic-auth-function.js
```

出力される`"..."`内の文字列がbase64値。これを復元する。

```sh
echo "<上記のbase64値>" | base64 -d
```

`ユーザー名:パスワード`の形式で復元される。
