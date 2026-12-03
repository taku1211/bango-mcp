# 公開手順（オーナー作業）

npm と公式 MCP Registry への公開は、オーナーのアカウントで行います。

## 1. 動作確認（APIキーを使って実データで）

```bash
npm ci && npm run build
BANGO_API_KEY=xxxx npx @modelcontextprotocol/inspector node dist/index.js
```

Inspector で4つのツールを1回ずつ呼び、結果が返ることを確認します。

## 2. npm に公開

```bash
npm login            # npm の bango-mcp を持っているアカウント
npm publish          # prepublishOnly で typecheck・test・build が走る
```

公開後、`npx -y bango-mcp --version` が `package.json` の version（いまは `0.5.0`）を返せばOKです。

## 3. 公式 MCP Registry に登録

`package.json` の `mcpName` と `server.json` の `name`（`io.github.taku1211/bango-mcp`）が一致している必要があります（設定済み）。

```bash
# mcp-publisher を入れる（macOS）
brew install mcp-publisher
mcp-publisher login github     # taku1211 で認証
mcp-publisher publish          # server.json を登録
```

## 4. その他のディレクトリ

公式 Registry に載ると、多くのディレクトリ（PulseMCP など）が自動で取り込みます。手動で載せる場合は以下。

- Smithery: https://smithery.ai/new （GitHubリポジトリを指定）
- Glama: https://glama.ai/mcp/servers （リポジトリが公開なら自動で拾われることが多い）
- mcp.so: https://mcp.so/submit

## 5. バージョンを上げるとき

`src/version.ts`・`package.json`・`server.json`（2か所）の version をそろえて上げてから、2〜3 を繰り返します。

## 0.5.0（設立年月の推定の明示）

API の設立年月の定義を統一し（houjin-search#855、総点検 P1）、`established.basis` と `established.estimated` を返すようになったのに合わせました。リスト系ツールの応答に `established_basis`・`established_estimated` を足し（古い API で estimated が無いときは basis から決める）、チャット用の CSV と bango_export_companies_csv のダウンロードリンクの最後に「設立年月の根拠」列を足します（リンクに `established_basis=1`。既定の列の並びは変わらない）。絞り込みの説明は、2015年10月より前も登記の設立日が分かる会社なら絞れること、上限だけなら下限は付かないこと、「設立年月が分からない」は「2015年より前の設立」と同じではないことに直しました。

**houjin-search#855 が本番に出て（索引の作成・デプロイ・確認が済んで）から main にマージし、npm に公開します。** リモート版は main から自動で再デプロイされるため、先にマージすると説明と API の動きが食い違います。手順は 0.3.0 と同じです。

## 0.4.0（連絡先の項目ごとの来歴）

API が `contact.provenance`（電話・FAX・フォームそれぞれの出典・観測日・掲載ページ）を返すようになりました（houjin-search#852）。リスト系ツールの通常の応答は API の contact をそのまま渡すので、常に provenance が入ります。bango_export_companies_csv に `include_contact_provenance` を足し、true のときはダウンロードリンクに `contact_provenance=1` を付けて、CSV の末尾に6列を足します。書き出しが作成中のまま返ったときは、応答の `poll_arguments`（export_id と、頼んだときは include_contact_provenance）で取りに来ます。export_id だけで来ても、始めたときの指定を引き継ぎます（同じプロセスの中で覚える。リモートは要求ごとにサーバーを作るので、プロセス全体で1つの入れ物を使う）。**houjin-search#852 が本番に出てから公開します。** 手順は 0.3.0 と同じです。

## 0.3.1（並び順の既定値の修正）

bango_list_companies を order なしで呼ぶと、説明では「会社を先に（companies_first）」なのに API の既定（法人番号順）で返り、先頭に自治体などが出ていました。order なしのときも companies_first を送るように直しました。リモート版は main からの再デプロイで直ります。npm 版の利用者向けに 0.3.1 を公開します（手順は 0.3.0 と同じ）。

## 0.3.0（絞り込みと並び順の追加）

リスト系3ツールに FAX・従業員数・設立・最終確認日の絞り込み、「なし」の指定、並び順（order）を足しました（#19）。API 側の houjin-search#770 が本番に出てから公開します。手順は 0.2.0 と同じで、Railway の `bango-mcp-remote` が main から再デプロイされたことも確かめます。

## 0.2.1

0.2.0 は CSV に FAX 列が入る前（#14 より前）の内容で公開されたため、#14 を入れて 0.2.1 として出し直しました。手順は 0.2.0 と同じです。

## 0.2.0 のリリース（エリア・業種リストのツール追加）

0.2.0 では、エリア・業種で会社リストを作るツール（#10・#11）が入ります。API 側で範囲検索（`COMPANY_PROFILES_ENABLED`）を ON にした後に、次の順で進めます。

1. リモート版を更新する。Railway の `bango-mcp-remote` は、いまは OAuth 修正のコミットに固定してある。デプロイ元を `main` に戻し、デプロイが終わったら `https://mcp.bango-api.jp/mcp` のツール一覧に新しいツールが出ていることを確かめる。
2. npm に公開する（オーナーの Mac で実行）。
   ```bash
   git checkout main && git pull
   npm ci
   npm publish
   npx -y bango-mcp@0.2.0 --version   # 0.2.0 と出ればOK
   ```
3. 公式 MCP Registry を更新する（オーナーの Mac で実行）。
   ```bash
   mcp-publisher login github
   mcp-publisher publish
   ```
