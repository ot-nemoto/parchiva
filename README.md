# parchiva - PDF配信システム

約500MBまでのPDFをS3 + CloudFrontで配信する個人用アーカイブシステム。設計の詳細は[docs/pdf-distribution-design.md](docs/pdf-distribution-design.md)を参照。

サイトのURLは[https://d13u64rvqzuwyg.cloudfront.net/](https://d13u64rvqzuwyg.cloudfront.net/)(独自ドメインは使わず、CloudFrontのデフォルトドメインで配信している)。Distributionを作り直すとこのドメインは変わる。このドキュメントではこのURLを「サイト」と呼ぶ。シェルで使う場合は、次のコマンドで最新の値を`SITE_DOMAIN`に入れる。

```sh
SITE_DOMAIN=$(aws cloudformation describe-stacks --stack-name parchiva-stack \
  --query "Stacks[0].Outputs[?OutputKey=='DistributionDomainName'].OutputValue" --output text)
```

このドキュメントは、運用者(自分)がPDFをアップロードするための実行手順。

## 前提条件

- このプロジェクトのAWSアカウントにアクセスできるAWS CLIの認証情報が設定済み
- [jq](https://jqlang.github.io/jq/)がインストール済み

## デプロイする

`parchiva-stack`(PDF配信本体)の通常の更新は、`develop`ブランチへのマージを契機にGitHub Actions([.github/workflows/ci.yml](.github/workflows/ci.yml))が自動で`cdk deploy`する。`master`へのマージ(リリース)では、タグとReleaseだけを作り、デプロイはしない(`master`のデプロイ先は未定)。手元で手動デプロイする必要は無い。設計の詳細は[docs/cd-design.md](docs/cd-design.md)を参照。

手動での`cdk deploy`が必要になるのは以下のケースのみ:

- **初回セットアップ時**: `parchiva-cicd-stack`(GitHub Actionsが使うIAMロール)自体がまだ存在せず、GitHub Actionsがまだ何もデプロイできない状態のため、最初の1回は必ず手動で`cdk deploy parchiva-cicd-stack`を実行し、出力される`DeployRoleArn`をGitHubのEnvironment `develop`のSecret `AWS_DEPLOY_ROLE_ARN`に設定する必要がある(Environmentを使えるブランチは`develop`だけに絞る)。GitHub用のOIDCプロバイダ(`token.actions.githubusercontent.com`)はAWSアカウントで共用するものを参照するだけなので、無い場合は先に作成しておく
- `parchiva-cicd-stack`自体を(初回セットアップ後に)変更した時(意図的に自動デプロイの対象外にしている。理由は[docs/cd-design.md](docs/cd-design.md)セクション2参照)
- GitHub Actionsが使えない状況での緊急デプロイ

これらのスタックはBasic認証の資格情報と管理者のメールアドレスも必要とする(`cdk/bin/parchiva.ts`が対象スタックに関わらず`ParchivaStack`を構築するため)。手動デプロイする場合は、リポジトリには一切コミットせず環境変数で渡す。

```sh
export BASIC_AUTH_USER="任意のユーザー名"
export BASIC_AUTH_PASSWORD="任意のパスワード"
export ADMIN_EMAIL="ログインできるメールアドレス"   # Amazon SES(ap-northeast-1)で確認済みのもの

npm ci --prefix viewer   # 初回のみ
npm run build:viewer     # PDFビューア(viewer/)を web/viewer/ にビルドする

npx cdk deploy <スタック名>
```

環境変数が未設定の場合、またはPDFビューアが未ビルド(`web/viewer/index.html`が無い)の場合、`cdk synth`/`cdk deploy`はエラーで停止する。

Basic認証の資格情報を変更したい場合は`scripts/set-basic-auth.sh`で更新+再デプロイまで1コマンドで実行できる(GitHubのEnvironment `develop`のSecretsの更新→`workflow_dispatch`トリガー→完了まで待機、を行う)。

```sh
./scripts/set-basic-auth.sh "新しいユーザー名" "新しいパスワード"
```

再デプロイが完了すると古い資格情報は即座に無効になる(ブラウザで再度ログインが必要)。手動でやりたい場合は以下と同じ内容。

```sh
gh secret set BASIC_AUTH_USER --env develop --body "新しいユーザー名"
gh secret set BASIC_AUTH_PASSWORD --env develop --body "新しいパスワード"
gh workflow run ci.yml --ref develop
```

## PDFをアップロードする

### Web UIから

サイトの`/upload.html`からアップロードできる(サイト全体と同じくログインが必要)。ファイル・タイトルを入力して「アップロード」を押すだけで、presigned URL発行→アップロード→反映確認までブラウザ側で行う。

カテゴリ・公開日は現時点でWeb UIには無い(タグ・説明のみ)。設定したい場合は後述のCLIか、「登録済みのタイトル・属性を修正したい」の手動編集を使う。設計の詳細は[docs/upload-ui-design.md](docs/upload-ui-design.md)を参照。

### CLIから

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
  --function-name parchiva-issue-upload-url \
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

サイト全体にログインが必要なため(下記「サイトへのアクセス」参照。Basic認証はメールでのログインへの切り替えが済むまで使える)、`curl`には`-u`で認証情報を渡す。

> [!NOTE]
> `$BASIC_AUTH_USER`/`$BASIC_AUTH_PASSWORD`はこのシェルで自分でexportする必要がある環境変数(GitHub Actionsの自動デプロイ導入後は、通常のデプロイ作業で毎回exportするわけではなくなったため、忘れていても不自然ではない)。値を忘れた場合は下記「Basic認証の資格情報を確認する」を参照。

```sh
curl -s -u "$BASIC_AUTH_USER:$BASIC_AUTH_PASSWORD" "https://$SITE_DOMAIN/manifest.json" | jq '.items[] | select(.id == "'"$(cat /tmp/upload-response.json | jq -r '.body | fromjson | .id')"'")'
```

`"status": "confirmed"`になっていればアップロード完了。サイトの一覧(`/`)にも表示される(ブラウザでは初回アクセス時にユーザー名/パスワードの入力を求められる)。

## PDFをブラウザで表示する

サイトの一覧(`/`)で、各PDFの「別画面で開く」を押すと、新しいタブでPDFビューア(`/viewer/index.html?pdf=<PDFのURL>`)が開く。ページ送り(`←` `→`)・ズーム・自動ページ送りができる。

PDFビューアは[ot-nemoto/pdf-viewer](https://github.com/ot-nemoto/pdf-viewer)を[viewer/](viewer/)に取り込んだもので、一覧と同じCloudFrontディストリビューション(同一オリジン)から配信される。そのため`objects/*`にCORSヘッダーは付けておらず、PDFの取得にもブラウザが記憶したBasic認証の資格情報がそのまま使われる。取り込み元との差分は[viewer/README.md](viewer/README.md)を参照。

ローカルで動かす場合は`npm --prefix viewer run dev`(`http://localhost:5173/viewer/`)。テストは`npm run test:viewer`。

## タイトル・タグ・説明を編集する

サイトの一覧(`/`)で、各PDFの「編集」を押すと、その場でタイトル・タグ・説明を直せる。「保存」で反映され、「キャンセル」で元に戻る。

- 変更した項目だけが更新される。空にしたタグ・説明は項目ごと消える(タイトルは空にできない)
- カテゴリ・公開日など、画面に無い属性は、編集しても消えずそのまま残る(画面からは変更できない。修正したい場合は下記「登録済みのタイトル・属性(タグ等)を修正したい」の手動編集を使う)
- 上限: タイトル200文字、タグは1つ50文字・50個まで、説明2000文字
- 同じPDFを2つのタブで同時に編集した場合は、後から保存した方が反映される

設計の詳細は[docs/update-metadata-design.md](docs/update-metadata-design.md)を参照。

## PDFを削除する

サイトの一覧(`/`)で、各PDFの右端にある「削除」を押す(確認ダイアログが出る)。次の3つを順に行う:

1. S3のPDF(`objects/{id}.pdf`)を削除する
2. CloudFrontのキャッシュ(`objects/*`は365日キャッシュ)を無効化する。通常は数分以内に配信が止まる
3. `manifest.json`からエントリを削除する

**画面から削除を取り消すことはできない**。30日以内なら、AWS CLIで復元できる(トラブルシューティングの「削除したPDFを元に戻す」参照)。一覧に表示されるのは`confirmed`のPDFだけで、`confirmed`のPDFしか削除できない。設計の詳細は[docs/delete-pdf-design.md](docs/delete-pdf-design.md)を参照。

途中で失敗した場合は、画面に失敗の旨が表示され、そのPDFは一覧に残る。もう一度「削除」を押せば、済んでいるステップも含めて安全にやり直される。

## サムネイルを生成する

PDFをアップロードすると、1ページ目のサムネイル画像(JPEG)が自動生成され一覧に表示される(`generate-thumbnail` Lambda。`update-manifest`が確認した直後に自動的に非同期で呼び出す)。通常は数秒〜数十秒で反映される。設計の詳細は[docs/pdf-thumbnail-design.md](docs/pdf-thumbnail-design.md)を参照。

生成に失敗した場合(壊れたPDF等)や、この機能を追加する前にアップロード済みのPDFにはサムネイルが付かない。自動でのリトライ・一括処理は行わないため、必要な場合は対象PDFのidを指定して手動で再実行する。

**1件だけ取り直したい場合は、一覧の「サムネイルを再取得」を押す方が手軽**(既にサムネイルがあるエントリでも上書きで取り直せる。設計の詳細は[docs/thumbnail-regenerate-design.md](docs/thumbnail-regenerate-design.md)を参照)。以下のCLI手順は、複数件をまとめて処理したい場合や、Web UIにアクセスできない状況向け。

**1. サムネイルが無い`confirmed`エントリのidを確認する**

```sh
DATA_BUCKET=$(aws s3api list-buckets --query "Buckets[?starts_with(Name, 'parchiva-data-')].Name" --output text)
aws s3api get-object --bucket "$DATA_BUCKET" --key manifest.json /tmp/manifest.json >/dev/null
jq -r '.items[] | select(.status == "confirmed" and (.thumbnailKey | not)) | "\(.id)\t\(.title)"' /tmp/manifest.json
```

**2. 1件ずつ手動invokeする**

```sh
aws lambda invoke --function-name parchiva-generate-thumbnail \
  --cli-binary-format raw-in-base64-out \
  --payload '{"id":"<対象のid>"}' /tmp/thumbnail-response.json
cat /tmp/thumbnail-response.json
```

`{"id": "...", "status": "generated"}`が返れば成功。`"status": "skipped"`の場合は同時に返る`reason`で理由を確認する(既に生成済み・`confirmed`でない・idが存在しない、のいずれか)。それ以外(タイムアウト等)はエラーとして`errorMessage`が返る。

既にサムネイルがあるエントリを上書きで取り直したい場合は、`--payload`に`"force":true`を加える(`'{"id":"<対象のid>","force":true}'`)。`force`を付けないと、既にサムネイルがあるエントリは(idempotency維持のため)何もせず`"status": "skipped"`が返る。

## サイトへのアクセス

サイト全体(Web一覧`/`・PDFビューア`/viewer/*`・`manifest.json`・PDF本体とサムネイル`objects/*`・`/api/*`)にログインが必要(CloudFront Functionで検証)。設計は[docs/login-design.md](docs/login-design.md)を参照。

1. サイトを開くと、ログイン画面に移る
2. 管理者のメールアドレスを入れて「確認コードを送る」を押す
3. メールで届いたコードを入れて「ログイン」を押す。そのブラウザでは30日間ログインしたままになる

ログインできるのは、GitHubのEnvironment `develop`のSecret `ADMIN_EMAIL`に設定した管理者だけ。変えるときは、新しいアドレスをAmazon SES(ap-northeast-1)で確認済みにしてからSecretを更新し、再デプロイする。前の管理者のログインは無効になる。

メールでのログインへの切り替え([#170](https://github.com/ot-nemoto/parchiva/issues/170))が済むまでは、Basic認証でも入れる。`/basic-login`を開いて、ユーザー名とパスワードを入れる。この方法で入ったときは、ブラウザが資格情報を覚えているため「ログアウト」を押しても入れるままになる。ログアウトするには、ブラウザをすべて閉じる。忘れた場合はトラブルシューティングの「Basic認証の資格情報を確認する」を参照。

**PDFのURL(`objects/*`)も認証無しでは開けない**。以前は認証を外していた([#53](https://github.com/ot-nemoto/parchiva/issues/53))が、PDFビューアを同一ドメインに取り込んだため再び掛けた([docs/pdf-distribution-design.md](docs/pdf-distribution-design.md)セクション11)。PDFのURLを誰かに共有する場合、相手もログインできる必要がある。後からアクセスを止めたい場合は、一覧の「削除」(上記「PDFを削除する」)で削除する。削除するとCloudFrontのキャッシュも無効化されるので、通常は数分以内に配信が止まる。

## 開発の進め方

変更は、GitHubのIssueから始めて`develop`宛てのPRで取り込む。Claude Codeが従う開発ルールは[.claude/](.claude/)にあり、このリポジトリだけの決まりは[.claude/CLAUDE.md](.claude/CLAUDE.md)に書く。Issue・PRのコメントからClaudeに作業を頼むこともできる(下記「コメントからClaudeに頼む」)。

## コメントからClaudeに頼む

Issue・PRのコメント(Issueの本文・PRのレビューも含む)に`@claude`と書くと、GitHub Actions([.github/workflows/claude.yml](.github/workflows/claude.yml))の中でClaudeが作業する。AWSの認証は渡さないので、デプロイはしない。

- **頼み方**: Issueに作業の内容を書き、コメントで`@claude この Issue を進めて`と頼む。Claudeは調査結果と方針をコメントして止まる(コードはまだ変えない)。方針でよければ`@claude 承認。進めて`とコメントすると、PRの作成・レビューと対応・CIの確認まで進み、最後に結果をまとめてコメントする。マージは人が行う(結果のまとめが付くまではマージしない)。
- **PRができたあとの直し**: そのPRのコメントで`@claude`を付けて頼む。依頼はリポジトリ全体で1つずつ順に動き、前の依頼の途中で同じPRに次を頼むとエラーで止まることがあるので、前の依頼が終わってから、1回のコメントにまとめて頼む。
- **動かせる人**: リポジトリの持ち主だけ(ほかの人のコメントでは動かない)。持ち主のアカウントでも、末尾に`Generated by [Claude Code]`が付いた文(手元のClaude Codeが投稿したもの)では動かない(AIどうしで呼び合わないため)。
- **`@claude`の書き方**: `@claude`の前には空白を入れる(コメントの先頭ならなくてよい)。後ろには空白か、`.`・`,`・`!`・`?`・`;`・`:`のどれかを続ける。そうでないと`Check the mention`のステップがエラーになる。
- **動かないとき**: [Actionsの画面(claude.yml)](https://github.com/ot-nemoto/parchiva/actions/workflows/claude.yml)で、コメントを書いた時刻の実行を見る。Claude自身のコメントでも灰色(Skipped)の実行が増えるので、赤・黄・緑の実行を先に見る。トークンの期限が切れていたら(赤の実行で、上の空白や同時の依頼が原因でないとき)、Claude Codeの入ったターミナルで`claude setup-token`を実行して新しいトークンを作り、リポジトリのSettings → Secrets and variables → Actionsで`CLAUDE_CODE_OAUTH_TOKEN`を更新する。トークンの値はチャット・Issueに貼らない。

## トラブルシューティング

### presigned URLの有効期限が切れた

presigned URLの有効期限は15分(`expiresIn: 900`)。期限切れ後にPUTすると署名エラーで失敗する。手順1からやり直して新しいURLを発行する(古いURLに対応する`pending`エントリは、24時間経過後に`cleanup-pending`が自動的に削除する。手動で早く消したい場合は下記「`cleanup-pending`を手動実行する」を参照)。

### `Content-Type`を指定し忘れてアップロードしてしまった

S3オブジェクト自体を再アップロードせずにメタデータだけ修正できる:

```sh
DATA_BUCKET=$(aws s3api list-buckets --query "Buckets[?starts_with(Name, 'parchiva-data-')].Name" --output text)
KEY="objects/a1b2c3....pdf"  # 対象のkey

aws s3api copy-object \
  --bucket "$DATA_BUCKET" \
  --copy-source "$DATA_BUCKET/$KEY" \
  --key "$KEY" \
  --content-type application/pdf \
  --metadata-directive REPLACE
```

### 登録済みのタイトル・属性(タグ等)を修正したい

タイトル・タグ・説明は一覧の「編集」から変更できる(上記「タイトル・タグ・説明を編集する」)。カテゴリ・公開日など画面から変更できない属性の修正や、`manifest.json`自体の手直しは、`manifest.json`を直接編集する。1コマンドにまとめず、ステップごとに分けて実行すること(特に手順2はコマンド中の`<...>`を実際の値に書き換える必要があるため、まとめてコピペすると書き換えを忘れやすい)。

```sh
DATA_BUCKET=$(aws s3api list-buckets --query "Buckets[?starts_with(Name, 'parchiva-data-')].Name" --output text)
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

### 削除したPDFを元に戻す

データバケットはS3のバージョニングを有効にしているため、削除や上書きから30日以内なら元に戻せる。

**1. 削除前の`manifest.json`を探す**

更新日時の一覧から、削除する直前の版の`VersionId`を選ぶ(日時はUTC)。

```sh
DATA_BUCKET=$(aws s3api list-buckets --query "Buckets[?starts_with(Name, 'parchiva-data-')].Name" --output text)
aws s3api list-object-versions --bucket "$DATA_BUCKET" --prefix manifest.json \
  --query "Versions[].[LastModified,VersionId]" --output text | head -20
```

**2. 対象のidを確認する**

`<VersionId>`を手順1の値に書き換えて実行する。

```sh
aws s3api get-object --bucket "$DATA_BUCKET" --key manifest.json --version-id "<VersionId>" /tmp/manifest-old.json > /dev/null
jq -r '.items[] | "\(.id)\t\(.title)"' /tmp/manifest-old.json
```

**3. PDFとサムネイルを戻す**

`<対象のid>`を書き換えて実行する。削除の印(削除マーカー)を取り除くと、元のファイルが再び有効になる。

```sh
ID="<対象のid>"
for KEY in "objects/$ID.pdf" "objects/$ID-thumb.jpg"; do
  MARKER=$(aws s3api list-object-versions --bucket "$DATA_BUCKET" --prefix "$KEY" \
    --query "DeleteMarkers[?IsLatest].VersionId | [0]" --output text)
  if [ "$MARKER" != "None" ]; then
    aws s3api delete-object --bucket "$DATA_BUCKET" --key "$KEY" --version-id "$MARKER"
  fi
done
aws s3 ls "s3://$DATA_BUCKET/objects/$ID"  # PDFとサムネイルが表示されればよい
```

**4. 一覧に戻す**

削除前の情報を、現在の`manifest.json`に書き足す。古い`manifest.json`で丸ごと上書きすると、その後の登録や編集が失われるので注意する。

```sh
ETAG=$(aws s3api get-object --bucket "$DATA_BUCKET" --key manifest.json /tmp/manifest.json --query ETag --output text)
jq --arg id "$ID" --slurpfile old /tmp/manifest-old.json '
  if any(.items[]; .id == $id) then .
  else .items += [$old[0].items[] | select(.id == $id)] end
' /tmp/manifest.json > /tmp/manifest-updated.json
aws s3api put-object --bucket "$DATA_BUCKET" --key manifest.json --body /tmp/manifest-updated.json --content-type application/json --if-match "$ETAG"
```

### アップロードしたのに`pending`のまま`confirmed`にならない

通常は数秒で`update-manifest`が確認する。しばらく待っても変わらない場合は、DLQを確認する。

### DLQ(失敗した非同期呼び出し)を確認する

`update-manifest`用と`generate-thumbnail`用の2つのDLQがある。CDKの論理IDの先頭一致で個別に取得する。

```sh
UPDATE_MANIFEST_DLQ_URL=$(aws cloudformation describe-stack-resources \
  --stack-name parchiva-stack \
  --query "StackResources[?starts_with(LogicalResourceId, 'UpdateManifestDlq')].PhysicalResourceId" \
  --output text)
GENERATE_THUMBNAIL_DLQ_URL=$(aws cloudformation describe-stack-resources \
  --stack-name parchiva-stack \
  --query "StackResources[?starts_with(LogicalResourceId, 'GenerateThumbnailDlq')].PhysicalResourceId" \
  --output text)

# --wait-time-seconds で長時間ポーリングにし、メッセージの取りこぼしを防ぐ
aws sqs receive-message --queue-url "$UPDATE_MANIFEST_DLQ_URL" --max-number-of-messages 10 --wait-time-seconds 5
```

`update-manifest`のメッセージは、`requestPayload`から対象のS3オブジェクトキーを確認できる。原因を解消した後、対象の`pending`エントリはそのオブジェクトが実在すれば`cleanup-pending`の手動実行で`confirmed`に自己修復される(下記参照)。

`generate-thumbnail`のメッセージは、`requestPayload`に`{"id": "..."}`(一覧の「サムネイルを再取得」やCLIでの強制再取得からの場合は`{"id": "...", "force": true}`)が入っている。原因を解消した後、上記「サムネイルを生成する」の手順2で対象idを手動invokeし直す。

いずれも確認後、不要なメッセージは`aws sqs purge-queue --queue-url "<対象のDLQ_URL>"`で削除できる。

### `cleanup-pending`を手動実行する

`update-manifest`が取りこぼした`pending`エントリ(24時間超過)の自己修復・削除は自動実行されないため、必要なときに手動で実行する。

```sh
aws lambda invoke --function-name parchiva-cleanup-pending /tmp/cleanup-response.json
cat /tmp/cleanup-response.json
```

`{"confirmed": N, "deleted": M}`が返る。

### 現在のアクセス数を確認する

CloudFrontは`Requests`/`4xxErrorRate`等のメトリクスを追加費用なしでCloudWatchに自動送信している。CloudFrontはグローバルサービスのため、メトリクスは常に`us-east-1`リージョンで確認する。

```sh
DIST_ID=$(aws ssm get-parameter --name /parchiva/distribution-id --query Parameter.Value --output text)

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

`--metric-name`は`4xxErrorRate`(未ログインの割合の目安)や`BytesDownloaded`にも変更できる。`--period`(秒)を大きくするほど長期間を遡れるが、これはCloudWatch共通の仕様で粒度ごとに保持期間の上限が決まっている。

| `--period` | 粒度 | 保持期間 |
|---|---|---|
| 60 | 1分 | 15日 |
| 300 | 5分 | 63日 |
| 3600 | 1時間 | 455日(約15ヶ月) |

### Basic認証の資格情報を確認する

`BASIC_AUTH_USER`/`BASIC_AUTH_PASSWORD`をexportしたシェルを閉じてしまった場合など、資格情報を忘れたときは`scripts/get-basic-auth.sh`で取得できる(平文でどこにも保存されていないため、デプロイ済みのCloudFront Function本体から復元するこの方法以外に確認する手段は無い)。

```sh
./scripts/get-basic-auth.sh
```

`export BASIC_AUTH_USER="..."`/`export BASIC_AUTH_PASSWORD="..."`の形式で標準出力に出る。シェルにそのまま反映したい場合:

```sh
eval "$(./scripts/get-basic-auth.sh)"
```

手動でやりたい場合は以下と同じ内容。

```sh
aws cloudfront get-function --name parchiva-viewer-auth --stage LIVE /tmp/basic-auth-function.js > /dev/null
grep -o 'expectedCredentials = "[^"]*"' /tmp/basic-auth-function.js
```

出力される`"..."`内の文字列がbase64値。これを復元する。

```sh
echo "<上記のbase64値>" | base64 -d
```

`ユーザー名:パスワード`の形式で復元される。
