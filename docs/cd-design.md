# GitHub Actionsによるcdk deploy自動化 設計

[README.md](../README.md)の「デプロイする」で運用者が手動実行している`cdk deploy`を、`develop`へのマージを契機にGitHub Actionsで自動実行する。実行環境としてGitHub Actions / AWS純正(CodePipeline等) / その他CIサービスを比較し、GitHub Actionsを採用した経緯は[#30](https://github.com/ot-nemoto/xxxapp/issues/30)を参照(既にGitHubにあるリポジトリで追加コスト無し。CodePipelineは使っていなくても月$1/パイプラインの固定費がかかるため不採用)。

## 現状の補足

このリポジトリには現時点でGitHub Actionsワークフローが一切存在しない(`.github/`には`dependabot.yml`のみ)。このIssueは実質的にこのリポジトリ初のCI/CDパイプラインを作ることになるため、デプロイだけでなく最初のPRチェック(テスト・lint)もあわせて設計する。

## 1. トリガー

- `push`(`develop`ブランチ、PRマージ時)→ テスト → デプロイ
- `pull_request`(base: `develop`)→ テストのみ(デプロイしない)
- `workflow_dispatch` → テスト → デプロイ(手元でのデプロイ失敗時の再実行用。`develop`ブランチから実行することを想定)

1本の`.github/workflows/ci.yml`に`test`ジョブ(常時実行)と`deploy`ジョブ(`needs: test`、`if: github.ref == 'refs/heads/develop' && github.event_name != 'pull_request'`)を分ける構成にする。テストジョブを分けて重複定義しないことで、PRチェックとデプロイ前ゲートを同じ定義で担保する。

## 2. 認証: GitHub OIDC + IAMロール

長期的なAWSアクセスキーをGitHub Secretsに置かない。GitHubのOIDCプロバイダをAWS側に登録し、GitHub Actions実行時に発行される短命なOIDCトークンでAWS IAMロールに`AssumeRoleWithWebIdentity`する。

### 事前調査結果(実AWS環境で確認済み)

- GitHub用のOIDCプロバイダ(`token.actions.githubusercontent.com`)は現時点でこのAWSアカウントに未登録
- CDK bootstrap(`CDKToolkit`)は`ap-northeast-1`/`us-east-1`両方で完了済み(qualifier: `hnb659fds`)。以下のロールが既に存在する:
  - `cdk-hnb659fds-deploy-role-{account}-{region}`
  - `cdk-hnb659fds-file-publishing-role-{account}-{region}`
  - `cdk-hnb659fds-lookup-role-{account}-{region}`
  - `cdk-hnb659fds-cfn-exec-role-{account}-{region}`(上記`deploy-role`が内部で使う。GitHub Actions側が直接Assumeする必要はない)
  - `cdk-hnb659fds-image-publishing-role-{account}-{region}`(コンテナイメージアセット用。このプロジェクトはDockerアセットを使わないため対象外)

### 権限設計の方針

`cdk deploy`が実際にリソースを作成・変更する権限は、bootstrap時に作られた上記ロール群(特に`deploy-role`・`file-publishing-role`)が既に持っている。GitHub Actions用のIAMロールに`AdministratorAccess`のような広い権限を直接持たせる必要は無く、**「bootstrapロール群への`sts:AssumeRole`のみ」**を許可すれば`cdk deploy`はそれらのロールを自動的に経由して動作する。これにより、GitHub Actions用ロール自体は最小権限(Assume専用)に絞れる。

- 新規IAMロール名(案): `pdf-archive-github-actions-deploy`
- 信頼ポリシー: Principalを新規作成するOIDCプロバイダに限定し、`Condition`で以下をチェック
  - `token.actions.githubusercontent.com:aud` = `sts.amazonaws.com`
  - `token.actions.githubusercontent.com:sub` = `repo:ot-nemoto/xxxapp:ref:refs/heads/develop`(`develop`ブランチからのpush・`workflow_dispatch`のみに限定。他ブランチ・PRからは`AssumeRoleWithWebIdentity`自体が拒否される)
- アタッチするポリシー: `sts:AssumeRole`を以下のARNに対してのみ許可(`ap-northeast-1`・`us-east-1`の両リージョン分)
  - `arn:aws:iam::{account}:role/cdk-hnb659fds-deploy-role-{account}-*`
  - `arn:aws:iam::{account}:role/cdk-hnb659fds-file-publishing-role-{account}-*`
  - `arn:aws:iam::{account}:role/cdk-hnb659fds-lookup-role-{account}-*`

### IaC化

このプロジェクトは全てCDKで管理する方針のため、OIDCプロバイダ・IAMロールも新規スタック`cdk/lib/cicd-stack.ts`として定義する。スタック名は`pdf-archive-cicd-stack`とする(既存の`pdf-archive-stack`/`pdf-archive-certificate-stack`と同じ命名規則。OIDCプロバイダ+IAMロールに加えて将来的にActionsまわりのリソースが増える可能性を考え、「GitHub OIDC」のような狭い名前ではなく「CI/CD」を表す汎用的な名前にした)。他のスタック同様、初回のみ運用者が手元で`cdk deploy pdf-archive-cicd-stack`を手動実行して作成する(この初回だけは「デプロイを自動化するためのデプロイ」なので手動が必須。以後の`pdf-archive-stack`の更新はGitHub Actions経由になる)。

- `OpenIdConnectProvider`(`aws-cdk-lib/aws-iam`)でプロバイダを作成(1つのAWSアカウントに1つで足りる。将来他リポジトリでも使えるが、信頼ポリシーはこのロールではリポジトリ・ブランチで絞る)
- `Role`に上記の信頼ポリシー・ポリシーを設定
- `CfnOutput`でロールARNを出力(ARN自体は機密情報ではないため、GitHub側ではSecretsではなくRepository variables(`AWS_DEPLOY_ROLE_ARN`)に設定する想定)

## 3. Basic認証の資格情報の移行

現在README「デプロイする」で運用者が手動exportしている`BASIC_AUTH_USER`/`BASIC_AUTH_PASSWORD`を、GitHub Encrypted Secretsに移す。

- 既存の値は、README「Basic認証の資格情報を確認する」の手順(デプロイ済みCloudFront Functionからbase64値を復元)で取得し、`gh secret set BASIC_AUTH_USER`/`gh secret set BASIC_AUTH_PASSWORD`で登録する(1回だけの手動作業)
- 以後、資格情報を変更したい場合はGitHub Secretsを更新して`workflow_dispatch`で再デプロイする(README側の手順もこの流れに更新する)

## 4. テストゲート

`test`ジョブで以下を実行し、いずれか失敗した場合はデプロイジョブに進まない(`needs: test`により自動的にブロックされる)。

```sh
npm ci
npm run check
npm test
```

`test`ジョブはAWS認証情報を必要としない(CDKのユニットテストは`synthTemplate()`でスタックをsynthするだけで実AWSには接続しない。ただし`BASIC_AUTH_USER`/`BASIC_AUTH_PASSWORD`環境変数は必要 — [cdk/bin/pdf-archive.ts](../cdk/bin/pdf-archive.ts)の`requireEnv`参照。CI用に固定のダミー値をワークフロー内で設定してよい。実際の認証情報を使う必要はない)。

## 5. 環境構成

現在は単一環境(本番のみ)。ステージング環境は無し(個人利用規模でオーバースペックと判断)。将来的に必要になれば別Issueで検討する。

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
  id-token: write   # OIDC用(deployジョブのみ実際に使用)
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    env:
      BASIC_AUTH_USER: ci-dummy-user
      BASIC_AUTH_PASSWORD: ci-dummy-password
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm ci
      - run: npm run check
      - run: npm test

  deploy:
    needs: test
    if: github.event_name != 'pull_request' && github.ref == 'refs/heads/develop'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm ci
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ vars.AWS_DEPLOY_ROLE_ARN }}
          aws-region: ap-northeast-1
      - run: npx cdk deploy pdf-archive-stack --require-approval never
        env:
          BASIC_AUTH_USER: ${{ secrets.BASIC_AUTH_USER }}
          BASIC_AUTH_PASSWORD: ${{ secrets.BASIC_AUTH_PASSWORD }}
```

## 8. 確定事項(旧: 未確定事項)

| 項目 | 確定値 | 根拠 |
|---|---|---|
| 新規スタック名 | `pdf-archive-cicd-stack` | セクション2「IaC化」参照 |
| Node.jsバージョン | 24系(`actions/setup-node`に`node-version: 24`) | 実AWS環境で確認したところ、現在デプロイ済みの3つのLambda(`issue-upload-url`/`update-manifest`/`cleanup-pending`)は全て`nodejs24.x`ランタイムで稼働中(`aws lambda get-function-configuration`で確認)。ローカル開発環境も`node --version`で`v24.19.0`と一致しており、CIだけ異なるバージョンにする理由が無い |

`npm ci`は現行の`package-lock.json`と整合していることを確認済み(`npm ci --dry-run`でエラー無し)。

`package.json`に`engines`フィールドは現時点で無い(`.nvmrc`も無し)。CIワークフロー側で`node-version: 24`を明示すれば足りるため、このIssueのスコープでは`engines`フィールドの新設は行わない(バージョンのズレを機械的に防ぎたくなった場合の将来対応として留保)。

## 参照

- [README.md](../README.md) 「デプロイする」「Basic認証の資格情報を確認する」
- [docs/pdf-distribution-design.md](pdf-distribution-design.md) セクション6(コスト最小化の既存の意思決定パターン)
- [cdk/bin/pdf-archive.ts](../cdk/bin/pdf-archive.ts)
- [package.json](../package.json)の`scripts`
- [GitHub Actions: Configuring OpenID Connect in Amazon Web Services](https://docs.github.com/en/actions/deployment/security-hardening-your-deployments/configuring-openid-connect-in-amazon-web-services)
