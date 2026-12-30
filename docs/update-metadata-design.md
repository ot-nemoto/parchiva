# PDFメタデータ更新機能 設計

現状、アップロード済みPDFのタイトル・タグ・説明を修正する手段は、[README](../README.md)「登録済みのタイトル・属性(タグ等)を修正したい」の手動手順(`manifest.json`をGET→ETag取得→`jq`で編集→`--if-match`付きPUT)のみ。Web UIの一覧から修正できるようにする。

## 方針

- [#65](https://github.com/ot-nemoto/parchiva/issues/65)/[#69](https://github.com/ot-nemoto/parchiva/issues/69)・[#67](https://github.com/ot-nemoto/parchiva/issues/67)/[#73](https://github.com/ot-nemoto/parchiva/issues/73)で実装した「CloudFront OAC経由でLambda Function URLを呼ぶ」パターン([docs/upload-ui-design.md](upload-ui-design.md)・[docs/delete-pdf-design.md](delete-pdf-design.md))をそのまま踏襲する。認証は既存のサイト全体Basic Authのみ
- 更新用のLambdaは専用に新設し、`manifest.json`の読み書きだけができる最小権限にする(S3のPDF本体・CloudFrontには触れない)
- 更新できる項目はアップロード画面と同じ(タイトル・タグ・説明)。それ以外の属性は更新でも消さない

## 全体構成

```mermaid
flowchart LR
    Browser["ブラウザ<br/>(Basic Auth 済み)"]

    subgraph Edge["CloudFront(Basic Auth)"]
        UpdateApi["/api/update-metadata (NEW)"]
    end

    subgraph Compute["Lambda"]
        UpdateFn["update-metadata (NEW)<br/>(Function URL, AWS_IAM)"]
    end

    DataBucket["Data Bucket<br/>manifest.json"]

    Browser -- "POST {id, title, tags, description}" --> UpdateApi
    UpdateApi -- "OAC(SigV4)" --> UpdateFn
    UpdateFn -- "manifest.jsonを読み、該当エントリを更新<br/>(ETagで楽観ロック)" --> DataBucket

    classDef new fill:#dcf0e8,stroke:#0e7d5f,color:#075c45;
    class UpdateApi,UpdateFn new;
```

緑色が新規に追加する部分。アップロード・削除・配信の経路は変更しない。

## 決定事項

### 1. 呼び出し経路と、過去の実装で判明した踏襲事項

- **案A(採用)**: 専用Lambda `update-metadata`を新設し、CloudFrontに`/api/update-metadata`ビヘイビアを追加する。既存のBasic Auth Function(`withBasicAuth`)を付与し、オリジンは`FunctionUrlOrigin.withOriginAccessControl()`でFunction URLをOAC経由でプロキシする(`authType`は`AWS_IAM`のまま)
- 案B: `issue-upload-url`または`delete-pdf`に更新も受け付けさせる
- **採用理由**: 案Bだと、更新に不要な権限(`issue-upload-url`は`objects/*`へのPUT、`delete-pdf`は`objects/*`の削除・CloudFrontのinvalidation・SSM)を持つLambdaが、メタデータの書き換えも受け付けることになる。専用にすれば`manifest.json`の読み書きだけで済み、Lambdaを増やすコスト(Function URL・OAC・権限)は`delete-pdf`で確立した`apiBehavior`ヘルパー・`allowCloudFrontInvokeFunction`ヘルパーの再利用でほぼ無い

過去の実機確認で判明した注意点は、そのまま必要になる(詳細は[docs/delete-pdf-design.md](delete-pdf-design.md)決定事項1):

- `x-amz-content-sha256`ヘッダー(ボディのSHA-256)を付ける。HTTPメソッドは`POST`(JSONボディ)。実装済みの`web/common.js`の`postJson`をそのまま使う
- `lambda:InvokeFunctionUrl`に加えて`lambda:InvokeFunction`も付与する(`allowCloudFrontInvokeFunction`ヘルパーを使う)
- ビヘイビアは`apiBehavior`ヘルパー(`allowedMethods: ALLOW_ALL`、`ALL_VIEWER_EXCEPT_HOST_HEADER`など)で作る

**共通化(実装時)**: `delete-pdf`の`parseRequest`が行うリクエスト検証のうち、ボディの中身に依存しない部分(POST以外は405、`content-type`が`application/json`でなければ415、`x-amz-content-sha256`がボディのSHA-256と一致しなければ400、JSONとして不正なら400。CSRF対策。[delete-pdf-design.md](delete-pdf-design.md)決定事項5)を`lambda/common/http.ts`に`parseJsonPost(event)`として切り出し、`delete-pdf`と`update-metadata`の両方で使う。あわせて、タイトルの検証(前後の空白を除去して1〜200文字。現在`lambda/issue-upload-url/index.ts`内)も`lambda/common`に切り出して`issue-upload-url`と`update-metadata`で共有し、同じルールを保つ。`issue-upload-url`側に`parseJsonPost`を適用するかは、本Issueのスコープ外とする

### 2. 更新できる項目と更新の意味

**リクエスト**: `POST /api/update-metadata`、`content-type: application/json`

```json
{ "id": "<32桁hex>", "title": "新しいタイトル", "tags": ["タグ1", "タグ2"], "description": "説明文" }
```

- `id`は必須。`title`・`tags`・`description`は**指定した項目だけを置き換え、省略した項目は変更しない**。1つも指定されていなければ400。「指定した」とは、そのキーがJSONに存在することを指し、値は正しい型でなければならない(`null`は型が違うので400。`undefined`はJSONに現れないので、JavaScriptで`JSON.stringify`すると省略した扱いになる)
- 空の値は削除を意味する: `tags: []`は`attributes.tags`キーごと削除、`description: ""`は`attributes.description`キーごと削除(アップロード時に「指定されなければキーを持たない」としている扱い([docs/upload-script-design.md](upload-script-design.md)決定事項2)と揃える)。`title`は必須項目なので空にできない(400)
- **更新できるのはタイトル・タグ・説明のみ**。カテゴリ・公開日はアップロード画面と同じく現時点でWeb UIに出さないため([docs/upload-ui-design.md](upload-ui-design.md)決定事項5)、更新でも扱わない。CLI(`scripts/upload.sh --category`/`--published-date`)で設定した値や、手編集で足した任意のキーは、更新しても消さずそのまま残す(`attributes`全体を置き換えず、対象のキーだけを書き換える)。必要になった場合はフィールドを追加するだけで済む
- リクエストにその他のキーが含まれていても無視する(`status`など、この機能で書き換えてはいけない項目は、そもそも読まない)

**レスポンス**(200): 更新後の値。`{ "id": "...", "title": "...", "tags": [...], "description": "..." }`(`tags`が無ければ`[]`、`description`が無ければ`""`)。UIは、サーバーで正規化(前後の空白除去・重複除去)された値で表示を更新する

### 3. バリデーション

| 項目 | ルール |
|---|---|
| `id` | 32桁の小文字hex(`delete-pdf`と同じ) |
| `title` | 文字列。前後の空白を除去して1〜200文字(`issue-upload-url`と共通) |
| `tags` | 文字列の配列。各要素は前後の空白を除去して1〜50文字、空の要素は捨て、重複は最初の1つを残して除去し、50個まで |
| `description` | 文字列。前後の空白を除去して2000文字まで |

- 上限(タグ50個・50文字、説明2000文字)は、個人用アーカイブとして十分に緩い値として置いた。実装時に調整してよい
- 型が違う場合(`tags`が配列でない、要素が文字列でない等)や上限を超える場合は400。メッセージでどの項目が不正かを返す
- `issue-upload-url`は現状`attributes`の中身を検証しておらず、アップロード画面にも`tags`・`description`の長さの制限が無い。そのままだと、この上限を超える値をアップロード時に入れられてしまう。上限を超えた値を持つエントリのタイトルだけを直したいときに、触っていない項目のせいで保存できなくなるのを避けるため、次の2点で対応する:
  - 編集フォームは**変更した項目だけを送る**(決定事項2の「省略=変更なし」の意味をそのまま使う)。サーバーは送られた項目だけを検証するので、上限を超えたままの項目があっても、他の項目は保存できる
  - アップロード画面(`web/upload.html`)にも同じ上限の`maxlength`(タグ1つ50文字、説明2000文字)と、タグ50個までの制限を付ける。これでWeb UI経由では上限を超えない。`issue-upload-url`(サーバー側)の検証は、この機能では変更しない(CLI等から上限を超える値を入れたい場合の扱いは、必要なら別Issueで検討)

### 4. 対象エントリの状態と、同時更新

- 対象のidが`manifest.json`に無ければ404(`no such pdf`。UIは削除済みとして一覧から取り除く。`delete-pdf`と同じ)
- **更新できるのは`status: "confirmed"`のエントリのみ**とし、`pending`は409を返す。`pending`はアップロード途中の状態で、一覧にも表示されない(`confirmed`のみ表示)ため、UIから更新する対象ではない。`delete-pdf`と扱いをそろえる(同時に確認される場合の安全性は、下記の楽観ロックが担保するので、409の理由は競合ではない)
- **競合制御**: `manifest.json`全体のETagによる楽観ロックは、既存の`updateManifest`([lambda/common/manifest.ts](../lambda/common/manifest.ts))がそのまま行う(競合したら最新を読み直してやり直す)。書き換え関数(mutate)は最新の状態に対して「該当エントリの対象項目を置き換える」だけなので、同時に走るアップロード(エントリの追加)・確認(`pending`→`confirmed`)・削除と衝突しても、互いの変更を壊さない
- **存在・状態の確認と書き換え、レスポンスの組み立ては、すべてmutateの中で行う**(`delete-pdf`のようにmutateの前に読み込んで判断しない。`delete-pdf`は外部の副作用の前にキーを確定する必要があったが、この機能には無い)。mutateの中でエントリが無ければ404、`pending`なら409を`HttpError`で投げる(`updateManifest`はそのまま呼び出し元へ伝える)。`status`は`confirmed`から戻ることが無いので、リトライ時に再確認するのは存在だけで足りる
- `updateManifest`は競合の度にmutateをやり直すので、**200のレスポンスと「変更なしなら書き込みを省略」の判断は、最後に実行されたmutateで見えたエントリから作る**(mutate内で結果を変数に控える)。最初に読んだ状態から作ると、同時の編集があった場合に、実際に保存された値と違う内容を返し得る。書き換えの結果が現在の値と同じなら書き込みを省略して200を返す(同じ内容の保存を繰り返しても`manifest.json`を書き換えない)
- `attributes`が無い・`null`のエントリは、書き込み時に新しいオブジェクトを作る(失うものが無い)。配列・文字列などオブジェクト以外の値が入っている場合は、手編集の誤りでも誰かのデータなので、上書きせず409で拒否する(`manifest.json`を手で直す)。オブジェクトでなくても、その他のキー(タイトル)の更新や、存在しないキーの削除は通常どおり行える
- **同じエントリを2つのタブなどで同時に編集した場合は、後から保存した方が勝つ**(単独運用者のため許容する。古いフォームの内容で上書きしないよう、編集画面を開いた後の変更を検知する仕組み(更新日時の比較等)は入れない)

### 5. 認可・CSRF対策

アップロード・削除と同じく、サイト全体のBasic Authのみとする。更新は削除ほど破壊的ではないが、Basic Authだけだと第三者サイトから呼び出され得る(CSRF)点は同じなので、決定事項1の`parseJsonPost`で`content-type: application/json`・`x-amz-content-sha256`・メソッドを検証する。`OPTIONS`を含む非POSTには405を返し、CORSヘッダーは付けない(このCSRF対策はその前提に依存する。詳細は[delete-pdf-design.md](delete-pdf-design.md)決定事項5)。

| ステータス | 条件 |
|---|---|
| 200 | 更新完了(または変更なし) |
| 400 | JSONが不正、`x-amz-content-sha256`が不正、`id`の形式が不正、更新項目が1つも無い、値が不正(決定事項3) |
| 404 | `manifest.json`に該当idが無い(`no such pdf`) |
| 405 | POST以外のメソッド(`OPTIONS`を含む) |
| 409 | 該当エントリが`pending`、または`attributes`がオブジェクトでなく(手編集の誤り)、対象のキーを書き込めない |
| 415 | `content-type`が`application/json`でない |
| 500 | `manifest.json`の読み書きに失敗 |

### 6. UI

一覧(`web/index.html`/`web/app.js`)の各項目に「編集」ボタンを追加する。

- **案A(採用)**: **一覧の項目をその場で編集フォームに切り替える**(インライン編集)。タイトル(テキスト)・タグ(チップ入力)・説明(テキストエリア)と「保存」「キャンセル」を、項目の表示部分と入れ替えて出す
- 案B: 編集用の別ページ(`edit.html?id=...`)を新設する
- **採用理由**: 案Aは、編集する項目(タイトル・タグ・説明)が一覧にそのまま表示されているため、ページ遷移なしに直せる。案Bは`id`をクエリで渡して`manifest.json`を取り直す必要があり、アップロード画面と似たフォームのマークアップも重複する。案Aの`web/app.js`が大きくなる点は、編集フォームの描画を関数に切り出して抑える
- 「編集」ボタンは操作リンク(ダウンロード・別画面で開く)の並びに置く。「削除」(右端に離して配置)とは離す。編集中は当該項目の「編集」「削除」を非表示にして、誤操作を防ぐ
- 「保存」は`postJson`で`/api/update-metadata`を呼び、変更した項目だけを送る(決定事項3)。成功したらレスポンスの値(正規化済み)でクライアント側の`item`(タイトル・`attributes`)を更新し、**項目全体を描画し直して**閲覧状態に戻す。タイトルは、ダウンロードするファイル名(`download`属性)と削除の確認ダイアログでも使われるため、見出しと属性の表示だけでなく、これらも新しいタイトルになるようにする。実行中は保存ボタンを無効にして「保存中…」と表示する。失敗したら編集フォームは開いたまま、項目内にエラーを表示して再度保存できるようにする。404(`no such pdf`)は`delete-pdf`と同じく削除済みとして一覧から取り除く
- タグ入力は、Enterで確定していない入力中の文字も「保存」(・アップロード)の時にタグとして確定する(黙って捨てない)。タグの上限に達していて追加できない場合は、入力を消さずに「タグは50個までです。」と表示して、送信を止める。既存の項目の「編集」「削除」は、どちらかの通信中は互いに押せないようにする(編集フォームに差し替わった行を、削除の完了処理が更新できなくなるため)
- タイトルの必須(空にできない)はクライアントでも確認し、その他のバリデーションは、`delete-pdf`・アップロードと同じくサーバー側に委ねて、エラーメッセージをそのまま表示する
- **共通化**: タグ入力(チップの追加・削除、IMEの変換確定のEnterを無視する処理)は現在`web/upload.js`にグローバルな状態として埋め込まれている。編集フォームでも同じ入力を使うため、実装時に`web/tag-input.js`へ、コンテナ要素を受け取って初期値を持てる形(`createTagInput(container, initialTags)`)で切り出し、`upload.js`もそれを使う

### 7. 更新Lambdaの権限(最小権限)

`update-metadata`に付与する権限は`manifest.json`の読み取り・書き込み(`updateManifest`が使用。`grantRead`+`grantPut`)のみ。`objects/*`・CloudFront・SSMには一切触れない。CDKのテストで「`manifest.json`以外のS3リソース・`DeleteObject`・CloudFront・SSMの権限が無い」ことを確認する。

## テスト方針

- `lambda/update-metadata/handler.ts`に`createHandler(...)`、`index.ts`に配線(`cleanup-pending`・`delete-pdf`と同じ構成)を置き、`handler.test.ts`で以下を偽S3クライアントで検証する: 各項目の置き換え、省略した項目が変わらないこと、空値でキーが削除されること、他の属性(`category`等)が残ること、タグの正規化(空白除去・重複除去)、各バリデーションエラー(400)、404、`pending`の拒否(409)、書き込み競合のリトライ、同時削除(mutate時点でエントリが無い場合)、変更なしのとき書き込みを省略すること、`parseJsonPost`による405/415/400
- `lambda/common`に切り出した`parseJsonPost`・タイトルの検証のテストを追加する(`delete-pdf`・`issue-upload-url`の既存テストが引き続き通ること)
- `cdk/test/parchiva-stack.test.ts`に、`API_ENDPOINTS`へ`/api/update-metadata`を追加(ビヘイビア・OAC・権限の共通テスト)し、権限の最小性(決定事項7)を追加する。個数を固定で数えているテストは、Function URLが3つ(「both Function URLs keep AWS_IAM auth」。名前も実態に合わせる)・OACが5つ(S3が2つ+Function URLが3つ)になるよう更新する(`API_ENDPOINTS.length`から導くと、次に足すときに直し忘れない)
- Web: ローカルで`web/`をモックバックエンドに向けて、編集フォーム・保存・キャンセル・エラー・404を実ブラウザで確認する
- 実機確認: 1件アップロードして、タイトル・タグ・説明を編集し、①一覧の表示が更新される、②リロードしても保持される(`manifest.json`に反映されている)、③CLIで設定したカテゴリ・公開日が残る、④タグ・説明を空にすると項目が消える、を確認する

## 実装Issueの作業内容(案)

- `lambda/common`への共通化(`parseJsonPost`・タイトルの検証。`delete-pdf`・`issue-upload-url`を更新)
- `lambda/update-metadata`の実装とテスト
- CDK: Lambda・Function URL・`/api/update-metadata`ビヘイビア・`CfnPermission`・最小権限のIAM、CDKテストの追加・更新
- Web: `web/tag-input.js`の切り出し(`upload.js`も更新)、一覧の編集フォーム(インライン編集)
- READMEの更新(UIでの編集手順の追記。「登録済みのタイトル・属性を修正したい」の手動手順は、カテゴリ・公開日の修正や`manifest.json`の手直し用として残す)
- 実機確認

## 参照

- [README.md](../README.md) 「登録済みのタイトル・属性を修正したい」
- [docs/upload-ui-design.md](upload-ui-design.md)
- [docs/delete-pdf-design.md](delete-pdf-design.md)
- [lambda/common/manifest.ts](../lambda/common/manifest.ts) — ETagによる楽観的排他制御の既存実装
- [lambda/delete-pdf/handler.ts](../lambda/delete-pdf/handler.ts) — `parseRequest`(切り出し元)・`createHandler`構成
- [lambda/issue-upload-url/index.ts](../lambda/issue-upload-url/index.ts) — 既存のタイトルのバリデーション
- [web/app.js](../web/app.js)・[web/upload.js](../web/upload.js)
