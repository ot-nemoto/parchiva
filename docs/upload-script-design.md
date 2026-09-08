# アップロードスクリプト設計

`scripts/upload.sh`: [README.md](../README.md)に記載の手動アップロード手順(presigned URL発行→PUT→確認)を1コマンドにまとめるラッパースクリプト。手動手順を置き換えるものではなく、日常運用のショートカットとして追加する。

## 方針

- bash + `aws-cli` + `jq`のみを使用。追加の依存関係は導入しない(プロジェクト全体の「フレームワーク無し・依存最小限」方針に合わせる。`web/`のvanilla JS実装と同じ考え方)
- 既存の`README.md`記載の手動手順と同じAPI呼び出し(`aws lambda invoke` → `curl -T`)をそのまま踏襲する

## 想定する使い方

```sh
./scripts/upload.sh <PDFファイルパス> --title <タイトル> [--category <値>] [--tag <値>]... [--description <値>] [--published-date <YYYY-MM-DD>]
```

例:

```sh
./scripts/upload.sh ./report.pdf \
  --title "2026年度 予算計画" \
  --category 経理 \
  --tag 重要 --tag 2026年度 \
  --description "第3四半期の実績を含む" \
  --published-date 2026-09-01
```

## 引数仕様

| 引数 | 必須 | 説明 |
|---|---|---|
| 第1位置引数 | 必須 | アップロードするPDFファイルのパス |
| `--title` | 必須 | タイトル |
| `--category` | 任意 | 分類(1つのみ) |
| `--tag` | 任意、複数指定可 | タグ。繰り返し指定でJSON配列にする |
| `--description` | 任意 | 説明文 |
| `--published-date` | 任意 | 公開日(`YYYY-MM-DD`) |

`title`のみ必須で、それ以外の属性は`issue-upload-url`(#6)の仕様通りすべて任意。

## 処理フロー

1. **引数バリデーション**
   - 第1位置引数(PDFファイルパス)が指定され、実在するファイルであること
   - `--title`が指定されていること
   - 上記を満たさない場合は使い方を表示して終了(exit code 1)
2. **presigned URL発行**(README「1. presigned URLを発行する」と同じ)
   - `--category`/`--tag`/`--description`/`--published-date`から`attributes`オブジェクトを構築し、`aws lambda invoke --function-name pdf-archive-issue-upload-url`を実行
   - 呼び出し自体が失敗した場合(Lambda実行エラー等)、エラー内容を表示して終了(exit code 2)
3. **PDFアップロード**(README「2. presigned URLへPDFをアップロードする」と同じ)
   - 発行された`uploadUrl`へ`curl -T <PDFパス> -H "Content-Type: application/pdf"`
   - HTTPステータスが200系でない場合はエラー内容を表示して終了(exit code 3)
4. **確認(ポーリング)**
   - `https://pdf.nemoto.click/manifest.json`を`-u "$BASIC_AUTH_USER:$BASIC_AUTH_PASSWORD"`付きでポーリングし、対象`id`のエントリが`confirmed`になるまで待つ
   - 最大30秒、1秒間隔でリトライ
   - タイムアウトしても失敗扱いにはしない(アップロード自体は成功しているため)。「反映待ちの可能性があります、後ほど手動で確認してください」という警告を表示して正常終了(exit code 0)
5. **結果表示**
   - 成功時: `id`・ダウンロードURL(`https://pdf.nemoto.click/objects/{id}.pdf`)・(確認できた場合)`confirmed`になった旨を標準出力に表示

## 未確定事項と推奨案

### 1. 確認ステップを自動ポーリングするか

- **推奨: する**。運用者はBasic認証情報(`BASIC_AUTH_USER`/`BASIC_AUTH_PASSWORD`)をサイト閲覧のためどのみち把握している必要があるため、スクリプトの前提条件として追加してもハードルは上がらない。「実行して終わったら確認済み」という一番シンプルな体験になる
- タイムアウト時は失敗扱いにしない(上記フロー4参照)。`update-manifest`は通常数秒で確認するため、タイムアウトは稀なケース

### 2. `--tag`複数指定の実装方法

- bash配列に`--tag`の値を蓄積し、`jq`の`--args`と`$ARGS.positional`を使ってJSON配列に変換する
  ```sh
  tags_json=$(jq -n --args '$ARGS.positional' "${tags[@]}")
  ```
- `--tag`が一度も指定されなかった場合は`attributes`に`tags`キー自体を含めない(空配列ではなく、キー省略。他の属性と同様「指定されなければ渡さない」という一貫した扱いにする)

### 3. ファイルサイズチェックの要否

- **推奨: 警告のみ、ブロックしない**。design doc上「約500MB」は目安であり、システム側(presigned URL、S3)に技術的な上限チェックの実装は無い。スクリプト側で500MBを超えるファイルに警告を出すが、アップロード自体は続行する

### 4. エラーハンドリングの粒度

- **推奨**: 各ステップ(引数バリデーション/presigned URL発行/PUT/確認)ごとに異なるexit codeを割り当て、失敗箇所が一目でわかるようにする
  - 1: 引数エラー
  - 2: presigned URL発行失敗
  - 3: アップロード(PUT)失敗
  - 0: 成功(確認タイムアウトを含む。フロー4参照)
- `set -euo pipefail`を使用し、想定外のコマンド失敗で暗黙に処理が続行しないようにする

## 参照

- [README.md](../README.md) 「PDFをアップロードする」
- [docs/pdf-distribution-design.md](pdf-distribution-design.md)
- [lambda/issue-upload-url/index.ts](../lambda/issue-upload-url/index.ts)
