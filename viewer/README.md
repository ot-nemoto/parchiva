# PDFビューア

[ot-nemoto/pdf-viewer](https://github.com/ot-nemoto/pdf-viewer)(コミット `59729606d2accee5b70d8f479c2d7cf44b7a4fad`)を取り込んだもの。サイト一覧の「別画面で開く」から `/viewer/index.html?pdf=<PDFのURL>` として開かれる(本番は S3 オリジンでディレクトリインデックスが無いため、`/viewer/` ではなく `index.html` まで指定する)。機能・URLパラメータの仕様は取り込み元の `docs/` を参照。

## 取り込み元からの変更点

- `vite.config.ts`: `base` を `/viewer/`、出力先を `../web/viewer/` に変更。PDF.js の worker を `.mjs` ではなく `.js` で出力する(S3 へのデプロイ時に Content-Type を確実に JavaScript にするため)
- 同一オリジンの PDF は確認ダイアログを出さずに開く(`src/App.tsx`、`isSameOrigin` in `src/lib/pdfUrl.ts`)
- lint/format はリポジトリルートの Biome 設定に統一(`biome.json` と `@biomejs/biome` を削除し、ルートの書式で整形済み)
- GitHub Pages 用のワークフロー・dev-commons 関連ファイル(`.github/`、`.claude/`、`CLAUDE.md`)、`docs/` は取り込んでいない

## コマンド(リポジトリルートから)

```sh
npm ci --prefix viewer        # 依存のインストール
npm --prefix viewer run dev   # 開発サーバー(http://localhost:5173/viewer/)
npm run test:viewer           # テスト
npm run build:viewer          # web/viewer/ へビルド(cdk deploy の前に必須)
```
