# このリポジトリの開発ルール

## 開発手順

@WORKFLOW.md

## このプロジェクトの注意

### 作業の前に読むもの

- 使い方・運用・デプロイの手順は `README.md`、設計は `docs/` にある（デプロイの仕組みは `docs/cd-design.md`）。仕組みや手順を変えるときは、関係する資料も同じ PR で直す。

### 検証

PR を出す前に、CI（`.github/workflows/ci.yml`）と同じ確認を、この順に通す。Node.js は 24 を使う。

```bash
npm ci
npm ci --prefix viewer
npm run check
npm run test:viewer
npm run build:viewer   # これがないと、npm test の CDK のテストが失敗する
npm test
ADMIN_EMAIL=ci@example.com npx cdk synth --all --quiet   # ダミーの値で、CDK の合成だけを確かめる
```

- コメントから起動したときは `npx cdk` を実行できないので、合成の確認は CI の結果で確かめる。
- 書式の自動修正は `npm run check:write`。
- 画面（`web/`・`viewer/`）を変えたときは、公開のあとにサイトで見て確かめる項目を、確認事項に「（人が確認）」と書く。

### ブランチとデプロイ

- 作業ブランチは `develop`（デフォルトブランチ）から切り、PR も `develop` に出す。⚠️ `develop` へのマージで、使っているサイト（環境は 1 つだけ）にデプロイされる。
- `master` へのマージ（リリース）では、タグと Release だけを作る。`master` のデプロイ先は未定。
- AWS のデプロイ用ロールは、`develop` の `ci.yml`（ワークフロー名 `CI`）だけを信頼する。`ci.yml` の `name` と、デプロイのジョブの `environment` を変えない。ほかのワークフローに `CI` という名前を付けない。
- デプロイに使う Secret は、GitHub の Environment `develop`（使えるブランチは `develop` だけ）に置く。`production` は、`master` のデプロイ先（別の AWS アカウント）が決まるまで作らない。
- デプロイ（`cdk deploy`・`ci.yml` の手動実行）は、ユーザーから指示があったときだけ行う。コメントから起動したときは行わない。
- `parchiva-cicd-stack`（GitHub Actions が使う AWS のロール）のデプロイは、ユーザーが手元で行う。変える PR には、確認事項に「（人が確認）」と手順を書く。

### リリース

- `develop` と `master` は、ルールセットで守っている（`docs/cd-design.md` の 10 章）。⚠️ `develop` で PR やチェックを必須にしない。`bump-version.yml` が直接 push できず、リリースが止まる。
- `develop` から `master` への PR は、毎朝 `auto-pr-to-master.yml` が作る（Claude は手で作らない）。急ぐときは、ユーザーに頼まれたら、このワークフローを手動で動かす。マージはユーザーが **Create a merge commit** で行う。
- 版は、取り込んだ PR が `Closes` で閉じた Issue の Label で決まる（`enhancement` があれば 2 つ目の数字、なければ 3 つ目の数字が上がる）。Issue の Label を正しく付ける。`bump:patch`・`bump:minor` は自動で付くので、手で付けない（付けると版が上がる）。
- Dependabot の PR は、Issue がなくてよい。`claude.yml` の `actions/checkout` を v5 から上げる PR は取り込まない（理由は `claude.yml` にある）。

### 守ること

- 管理者のメールアドレス・AWS のアカウント ID・トークンを、コード・資料・Issue・PR に書かない。

### ルールのファイルの扱い

- `.claude/` の `WORKFLOW.md`・`settings.json`・`hooks/`・`skills/`・`RULES_VERSION` は、別のリポジトリ（開発の土台）から配布している。このリポジトリでは書き換えない。合わない点は、Issue に「## 土台に持ち帰る知識」として書き、ユーザーに伝える。
- この `CLAUDE.md` は、このリポジトリのもの。自由に書き換えてよい。
