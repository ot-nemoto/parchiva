# GitHub Actionsによるcdk deploy自動化 設計

[README.md](../README.md)の「デプロイする」で運用者が手動実行している`cdk deploy`を、`develop`へのマージを契機にGitHub Actionsで自動実行する。実行環境としてGitHub Actions / AWS純正(CodePipeline等) / その他CIサービスを比較し、GitHub Actionsを採用した経緯は[#30](https://github.com/ot-nemoto/parchiva/issues/30)を参照(既にGitHubにあるリポジトリで追加コスト無し。CodePipelineは使っていなくても月$1/パイプラインの固定費がかかるため不採用)。

## 現状の補足

このリポジトリには現時点でGitHub Actionsワークフローが一切存在しない(`.github/`には`dependabot.yml`のみ)。このIssueは実質的にこのリポジトリ初のCI/CDパイプラインを作ることになるため、デプロイだけでなく最初のPRチェック(テスト・lint)もあわせて設計する。

## 1. トリガー

- `push`(`develop`ブランチ、PRマージ時)→ テスト → デプロイ
- `pull_request`(base: `develop`)→ テストのみ(デプロイしない)
- `workflow_dispatch` → テスト → デプロイ(手元でのデプロイ失敗時の再実行用。`develop`ブランチから実行することを想定)

1本の`.github/workflows/ci.yml`に`test`ジョブ(常時実行)と`deploy`ジョブ(`needs: test`、`if: github.ref == 'refs/heads/develop' && github.event_name != 'pull_request'`)を分ける構成にする。テストジョブを分けて重複定義しないことで、PRチェックとデプロイ前ゲートを同じ定義で担保する。

`master`へのpush(リリース)では、`release.yml`がタグとReleaseを作るだけで、デプロイはしない。`develop`と`master`でデプロイ先を分ける方針だが、`master`のデプロイ先は未定([#157](https://github.com/ot-nemoto/parchiva/issues/157))。今のサイトは`develop`のデプロイ先とする。

## 2. 認証: GitHub OIDC + IAMロール

長期的なAWSアクセスキーをGitHub Secretsに置かない。GitHubのOIDCプロバイダをAWS側に登録し、GitHub Actions実行時に発行される短命なOIDCトークンでAWS IAMロールに`AssumeRoleWithWebIdentity`する。

### 事前調査結果(実AWS環境で確認済み)

- GitHub用のOIDCプロバイダ(`token.actions.githubusercontent.com`)は現時点でこのAWSアカウントに未登録
- CDK bootstrap(`CDKToolkit`)は`ap-northeast-1`/`us-east-1`両方で完了済み(qualifier: `hnb659fds`。`us-east-1`は証明書スタック用だったが、[#111](https://github.com/ot-nemoto/parchiva/issues/111)で証明書スタックを廃止したため今は使っていない)。以下のロールが既に存在する:
  - `cdk-hnb659fds-deploy-role-{account}-{region}`
  - `cdk-hnb659fds-file-publishing-role-{account}-{region}`
  - `cdk-hnb659fds-lookup-role-{account}-{region}`
  - `cdk-hnb659fds-cfn-exec-role-{account}-{region}`(上記`deploy-role`が内部で使う。GitHub Actions側が直接Assumeする必要はない)
  - `cdk-hnb659fds-image-publishing-role-{account}-{region}`(コンテナイメージアセット用。このプロジェクトはDockerアセットを使わないため対象外)

### 権限設計の方針

`cdk deploy`が実際にリソースを作成・変更する権限は、bootstrap時に作られた上記ロール群(特に`deploy-role`・`file-publishing-role`)が既に持っている。GitHub Actions用のIAMロールに`AdministratorAccess`のような広い権限を直接持たせる必要は無く、**「bootstrapロール群への`sts:AssumeRole`のみ」**を許可すれば`cdk deploy`はそれらのロールを自動的に経由して動作する。これにより、GitHub Actions用ロール自体は最小権限(Assume専用)に絞れる。

- 新規IAMロール名(案): `parchiva-github-actions-deploy`
- 信頼ポリシー: Principalを新規作成するOIDCプロバイダに限定し、`Condition`で以下をチェック
  - `token.actions.githubusercontent.com:aud` = `sts.amazonaws.com`
  - `token.actions.githubusercontent.com:sub` = `repo:ot-nemoto@41175383/parchiva@1358757701:environment:develop`(GitHubのEnvironment `develop`で動くジョブのみに限定。それ以外からは`AssumeRoleWithWebIdentity`自体が拒否される)
    - ジョブに`environment`を付けると`sub`がこの形になり、ブランチ名は入らない。そのため、Environment `develop`を使えるブランチは、GitHubの設定で`develop`だけに絞る。当初は`ref:refs/heads/develop`の形で絞っていたが、環境ごとにSecretsとデプロイ先を分けられるよう移した([#163](https://github.com/ot-nemoto/parchiva/issues/163))
  - `token.actions.githubusercontent.com:workflow` = `CI`(`ci.yml`の`name`)。IssueやPRのコメントから起動するClaude([claude.yml](../.github/workflows/claude.yml))も`id-token: write`を持って`develop`で動く。ほかのワークフローがEnvironmentを指定してもデプロイできないよう、ワークフロー名でも絞る([#157](https://github.com/ot-nemoto/parchiva/issues/157))。`ci.yml`の`name`を変えるときは、先に`parchiva-cicd-stack`を手動デプロイする
    - IDは改名しても変わらないが、名前の部分も照合される。リポジトリを改名するときは、先に新旧両方の名前を許可した状態で`parchiva-cicd-stack`を手動デプロイしておく(`xxxapp`から`parchiva`への改名時に実施)

  > [!IMPORTANT]
  > このリポジトリ/アカウントでは、`sub`クレームに単純な`repo:ot-nemoto/parchiva:...`ではなく、不変のowner/repo数値ID(`@`付き)が含まれる形式で発行される(リポジトリの改名・移管による信頼関係の乗っ取りを防ぐハードニングと見られる)。実装Issue([#32](https://github.com/ot-nemoto/parchiva/issues/32))の実デプロイで最初にこの形式不一致により`AssumeRoleWithWebIdentity`が`AccessDenied`になり、CloudTrailの実際の失敗イベント(`userIdentity.userName`)を見て発覚した。`gh api repos/ot-nemoto/parchiva --jq '{owner_id: .owner.id, repo_id: .id}'`でID(`41175383`/`1358757701`)を確認できる。修正後は仮説止まりではなく、`gh workflow run ci.yml --ref develop`で実際に`AssumeRoleWithWebIdentity`が成功し`cdk deploy parchiva-stack`が完走すること(`parchiva-stack`の`LastUpdatedTime`が実行時刻と一致)まで実環境で確認済み([#34](https://github.com/ot-nemoto/parchiva/pull/34))。
- アタッチするポリシー: `sts:AssumeRole`を以下のARNに対してのみ許可(`ap-northeast-1`のみ。以前は証明書スタック用に`us-east-1`分も許可していたが、[#111](https://github.com/ot-nemoto/parchiva/issues/111)で証明書スタックを廃止したため外した)
  - `arn:aws:iam::{account}:role/cdk-hnb659fds-deploy-role-{account}-*`
  - `arn:aws:iam::{account}:role/cdk-hnb659fds-file-publishing-role-{account}-*`
  - `arn:aws:iam::{account}:role/cdk-hnb659fds-lookup-role-{account}-*`(現時点でこのプロジェクトは`.fromLookup()`等のCDKコンテキストルックアップを一切使っていないため今は不要だが、`lookup-role`自体がbootstrap側で読み取り専用の狭い権限しか持たないため、将来ルックアップを使うスタックが追加された時に権限設計を変更し忘れないよう先取りで許可しておく)

### IaC化

このプロジェクトは全てCDKで管理する方針のため、OIDCプロバイダ・IAMロールも新規スタック`cdk/lib/cicd-stack.ts`として定義する。スタック名は`parchiva-cicd-stack`とする(既存の`parchiva-stack`と同じ命名規則。OIDCプロバイダ+IAMロールに加えて将来的にActionsまわりのリソースが増える可能性を考え、「GitHub OIDC」のような狭い名前ではなく「CI/CD」を表す汎用的な名前にした)。他のスタック同様、初回のみ運用者が手元で`cdk deploy parchiva-cicd-stack`を手動実行して作成する(この初回だけは「デプロイを自動化するためのデプロイ」なので手動が必須。以後の`parchiva-stack`の更新はGitHub Actions経由になる)。

> [!IMPORTANT]
> [cdk/bin/parchiva.ts](../cdk/bin/parchiva.ts)は`ParchivaStack`を無条件に(対象スタックに関わらず)構築するため、`ADMIN_EMAIL`未設定だと`requireEnv`がエラーを出してCDK Appの合成自体が失敗する。`parchiva-cicd-stack`自体はサイトのログインと無関係だが、`cdk deploy parchiva-cicd-stack`を手動実行する際もこの環境変数をexportしておく必要がある。

> [!NOTE]
> `parchiva-cicd-stack`自体は、このワークフローの自動デプロイ対象に含めない(セクション7のデプロイジョブは`parchiva-stack`のみを対象とする)。`cicd-stack`はパイプライン自身の権限を定義するスタックであり、パイプライン自身にそのスタックを変更する権限を持たせる(自己改変)のはセキュリティ上避けるべき設計のため。そのため、このスタックを将来変更する場合は、これまでと同様に運用者が手元で`cdk deploy <スタック名>`を手動実行する運用を維持する(以前あった`pdf-archive-certificate-stack`も同じ扱いだったが、[#111](https://github.com/ot-nemoto/parchiva/issues/111)で廃止した)。CIのテストジョブはsynthのみでこれを検知しない(テストが green でもこのスタックの変更が実環境に反映されているとは限らない)ため、その旨をREADMEにも明記する(セクション9参照)。

- OIDCプロバイダはこのスタックでは作成せず、既存のものをARNで参照する(`OidcProviderNative.fromOidcProviderArn`)。同じURLのプロバイダはAWSアカウントに1つしか作れず、同じアカウントの他プロジェクトのデプロイロールも使っているため、このスタックの削除に巻き込まれないようにする。当初は旧`pdf-archive-cicd-stack`で作成していた
- `Role`に上記の信頼ポリシー・ポリシーを設定
- `CfnOutput`でロールARNを出力し、GitHubのEnvironment `develop`のSecret `AWS_DEPLOY_ROLE_ARN`に設定する。認証情報ではないがAWSのアカウントIDを含み、Repository variablesの値は実行ログにそのまま出るため、自動で伏せられるSecretsを使う
- ロールの引き受けは、自前のアクション([.github/actions/aws-oidc](../.github/actions/aws-oidc/action.yml))で行う。よく使われる`aws-actions/configure-aws-credentials`は、ロールの一意なID(`AROA…`)をログに出し、そこからAWSのアカウントIDを割り出せるため使わない。自前のアクションは、認証情報・ロールのID・ARN・アカウントIDを伏せてから環境変数に入れる

## 3. 管理者のメールアドレスの渡し方

サイトにログインできる管理者のメールアドレス(`ADMIN_EMAIL`)は、Environment `develop`のSecretに置き、デプロイのジョブに環境変数で渡す([docs/login-design.md](login-design.md)の決定事項5)。変えるときは、Secretを更新して`workflow_dispatch`で再デプロイする。

以前は、ここでBasic認証の資格情報(`BASIC_AUTH_USER`/`BASIC_AUTH_PASSWORD`)を渡していた。メールでのログインへの切り替え([#170](https://github.com/ot-nemoto/parchiva/issues/170))で廃止した。

## 4. テストゲート

`test`ジョブで以下を実行し、いずれか失敗した場合はデプロイジョブに進まない(`needs: test`により自動的にブロックされる)。

```sh
npm ci
npm run check
npm test
npx cdk synth --all --quiet   # ADMIN_EMAILはダミー
```

`test`ジョブはAWS認証情報が一切不要(CDKのユニットテストは`synthTemplate()`でスタックをsynthするだけで実AWSには接続しない。既存の[cdk/test/parchiva-stack.test.ts](../cdk/test/parchiva-stack.test.ts)等は`ParchivaStack`を直接インスタンス化し、`adminEmail`にリテラル値を渡している。`requireEnv`を呼ぶ[cdk/bin/parchiva.ts](../cdk/bin/parchiva.ts)自体は`npm test`の対象に一切含まれず実行されない)。

> [!NOTE]
> `npm test`は実際のデプロイ経路である`cdk/bin/parchiva.ts`(2つのスタックの結線・`requireEnv`のガード)をカバーしない。そのため、`cdk synth`でApp全体の合成を確かめる(ダミーの`ADMIN_EMAIL`を渡す)。確かめるのは合成までで、実際のAWSに適用できるかはデプロイするまで分からない。

## 5. 環境構成

現在は単一環境で、`develop`からデプロイする。`master`は、`develop`とは別のAWSアカウントにデプロイする方針で、デプロイ先は未定。決まったら別Issueで足す。環境ごとの値は、GitHubのEnvironment(`develop`・`production`)に分けて持つ(`production`は、デプロイ先が決まるまで作らない)。

## 6. 失敗時の通知

追加の通知機構(Slack連携等)は設けない。GitHub Actionsはワークフロー失敗時にデフォルトでリポジトリの操作者(actor)にメール通知を送るため、個人利用規模ではこれで十分。追加のSNS/Slack等はコスト・複雑さに対して過剰と判断。

## 7. ワークフロー構成案

`.github/workflows/ci.yml`(概要):

```yaml
name: CI

on:
  push:
    branches: [develop]
  pull_request:
    branches: [develop]
  workflow_dispatch:

permissions:
  contents: read

# PRトリガーはPR番号ごとに専用グループにする(他PRと衝突しない。
# cancel-in-progressで同一PRへの後続pushが古い実行をキャンセルする)。
# develop へのpush・workflow_dispatchは固定の1グループを共有し、トリガー時点
# で予約する(push順を保つため。deployジョブ単体にconcurrencyを付けると、各
# runのtestジョブの所要時間次第でデプロイ順が入れ替わり、後発pushの方が先に
# デプロイされた後で先発pushが古いコードで上書きしてしまうリスクがある)。
# cancel-in-progress: falseでキャンセルではなくキューイングする
# (CloudFormationは2重の cdk deploy を UPDATE_IN_PROGRESS エラーで拒否する
# だけでキューイングはしてくれないため)。
concurrency:
  group: ${{ github.event_name == 'pull_request' && format('ci-pr-{0}', github.event.pull_request.number) || 'cdk-deploy-parchiva-stack' }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npm run check
      - run: npm test
      - run: npx cdk synth --all --quiet
        env:
          ADMIN_EMAIL: ci@example.com

  deploy:
    needs: test
    if: github.event_name != 'pull_request' && github.ref == 'refs/heads/develop'
    runs-on: ubuntu-latest
    environment: develop   # このジョブのSecretsを持つ。OIDCのsubにも入る(セクション2)
    permissions:
      id-token: write   # OIDC用。deployジョブだけに付与し、test(PR含む)には渡さない
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - uses: ./.github/actions/aws-oidc
        with:
          role-arn: ${{ secrets.AWS_DEPLOY_ROLE_ARN }}
          # cdk/lib/config.ts の PRIMARY_REGION と手動で一致させること(YAML側
          # からTSの定数を直接参照する手段は無いため、変更時は両方を更新する)
          region: ap-northeast-1
      # ログにサイトのドメインを出さない。shell: bash でpipefailが有効になり、
      # デプロイの失敗はこれまでどおりジョブの失敗になる
      - run: npx cdk deploy parchiva-stack --require-approval never 2>&1 | sed -uE 's/[a-z0-9]+\.cloudfront\.net/***.cloudfront.net/g'
        shell: bash
        env:
          ADMIN_EMAIL: ${{ secrets.ADMIN_EMAIL }}
```

## 8. 確定事項(旧: 未確定事項)

| 項目 | 確定値 | 根拠 |
|---|---|---|
| 新規スタック名 | `parchiva-cicd-stack` | セクション2「IaC化」参照 |
| Node.jsバージョン | 24系(`actions/setup-node`に`node-version: 24`) | 実AWS環境で確認したところ、現在デプロイ済みの3つのLambda(`issue-upload-url`/`update-manifest`/`cleanup-pending`)は全て`nodejs24.x`ランタイムで稼働中(`aws lambda get-function-configuration`で確認)。ローカル開発環境も`node --version`で`v24.19.0`と一致しており、CIだけ異なるバージョンにする理由が無い |

`npm ci`は現行の`package-lock.json`と整合していることを確認済み(`npm ci --dry-run`でエラー無し)。

`package.json`に`engines`フィールドは現時点で無い(`.nvmrc`も無し)。CIワークフロー側で`node-version: 24`を明示すれば足りるため、このIssueのスコープでは`engines`フィールドの新設は行わない(バージョンのズレを機械的に防ぎたくなった場合の将来対応として留保)。

## 9. 実装時に更新が必要な既存ドキュメント・コメント

このIssueは設計のみのスコープだが、実装Issueで以下も合わせて更新する必要がある(自動デプロイ導入後もこれらが「手動でexportしてデプロイする」という古い手順のままだと、どちらが正になるドキュメントに混乱を招くため、実装Issueの作業内容にも引き継ぐ):

- [README.md](../README.md)「デプロイする」: 現在は運用者が手動exportして`cdk deploy`する手順のみが書かれている。`parchiva-stack`の通常の更新は`develop`へのマージで自動デプロイされる旨に更新し、手動`cdk deploy`は「初回の`parchiva-cicd-stack`作成」「`pdf-archive-certificate-stack`(#111で廃止)/`parchiva-cicd-stack`自体の変更時」「`workflow_dispatch`が使えない場合の緊急時」に限定する説明に改める
- [README.md](../README.md)「サイトへのアクセス」: 「認証情報はデプロイ時に指定した...(「デプロイする」参照)」の一文が、Secrets移行後も引き続き正しい説明になるよう見直す(参照先の「デプロイする」自体が変わるため)
- [cdk/bin/parchiva.ts](../cdk/bin/parchiva.ts)のコメント`// Never committed: set these in the shell before \`cdk deploy\` (see README).`: GitHub Actions経由のデプロイでは人間がシェルでexportするのではなくSecretsから注入される点が伝わるよう更新する

## 10. ブランチの保護(ルールセット)

`develop`と`master`を、リポジトリの[ルールセット](https://github.com/ot-nemoto/parchiva/rules)で守る。同じリリースの仕組みを使う[ot-nemoto/partally](https://github.com/ot-nemoto/partally)と同じ設定にそろえている。例外扱い(バイパス)できる人は置かない。

| 対象 | ルール |
|---|---|
| `develop` | 削除の禁止・force pushの禁止 |
| `master` | 削除の禁止・force pushの禁止・PRの必須(承認の数は0。マージの方法はmerge commitだけ) |

> [!IMPORTANT]
> `develop`で「Require a pull request before merging」と「Require status checks to pass」を有効にしない。[bump-version.yml](../.github/workflows/bump-version.yml)が、リリースのPRの版を上げるコミットを`develop`に直接pushするため、有効にするとリリースで版が上がらなくなる。

- `master`は、リリースのPRからしか変更を入れない。マージの方法をmerge commitだけにし、SquashやRebaseを画面で選べないようにする
- 承認の数を0にするのは、自分のPRを自分では承認できないため。作成者のはっきりしない変更に追加の承認を求める項目も、リリースのPRに入るbotのコミットで止まらないようにオフにする
- 非公開のリポジトリでは、無料プランだとルールセットを使えない。非公開に戻すと保護が効かなくなる

## 参照

- [README.md](../README.md) 「デプロイする」
- [docs/pdf-distribution-design.md](pdf-distribution-design.md) セクション6(コスト最小化の既存の意思決定パターン)
- [cdk/bin/parchiva.ts](../cdk/bin/parchiva.ts)
- [package.json](../package.json)の`scripts`
- [GitHub Actions: Configuring OpenID Connect in Amazon Web Services](https://docs.github.com/en/actions/deployment/security-hardening-your-deployments/configuring-openid-connect-in-amazon-web-services)
