# 開発への参加

人間と AI の開発者の両方がこのルールに従う。作業上の制約は
[AGENTS.md](AGENTS.md) を参照する。

## ブランチ

- `main` は保護ブランチ。直接コミットしない。
- 作業ブランチの名前は `<type>/<英語の短い説明>` とする（例：`feat/model-coordinator`、
  `fix/audit-timeout`）。`type` はコミットと同じものを使い、説明は英小文字の
  kebab-case にする。

## コミット

[Conventional Commits](https://www.conventionalcommits.org/ja/v1.0.0/) に従う。
`type` と `scope` は英語、要約と本文は日本語で書く。

```text
feat(coordinator): モデルの提案をルーターに渡すアダプターを追加

変更の理由と、検証の結果（bun verify の件数や実機スモークなど）を書く。
```

- `type`：`feat`、`fix`、`docs`、`test`、`refactor`、`chore`
- `scope`：任意。`coordinator`、`sandbox`、`audit` など変更した領域
- AI が作ったコミットには `Co-Authored-By` トレーラーを付ける。
- 秘密情報、`.local/` の内容、ホストの認証ファイルはコミットしない。

## マージ

- `main` への変更は PR だけで入る。マージ方式は squash merge のみ。PR の
  タイトルを上のコミット形式で書き、そのまま `main` のコミットメッセージにする。
- CI の `verify` ジョブ（`bun verify`）が通ったら、自動マージで取り込まれる。
  承認は必須にしない。マージ後に作業ブランチは自動で削除される。
- 作業ブランチのプッシュ、PR の作成、自動マージの有効化は、人間が頼んだ
  場合に AI も行える。リリース、リポジトリ設定と保護ルールの変更は人間が行う。

## マージ前の確認

- コミット前に `bun verify` を通す。マージ前は CI が同じ確認を行う。
- 信頼境界に関わる変更は、自動マージを有効にする前に独立したセキュリティ
  レビューを受ける。
  対象は監査、信頼されたホスト、サンドボックス、認証、Coordinator、
  モデルアダプター。
- 実機スモークはローカルの VM が必要なので必須にしない。アダプターや実行環境を
  変えたときに実行し、結果を [docs/milestones.md](docs/milestones.md) に記録する。

## ドメインモデルを変えるとき

- Conductor の仕様を変えるときは `test/conductor-equivalence.test.ts` の旧決定写しと
  `test/conductor.test.ts` の独立した期待表を同じ PR で意図して更新する。
- 止まり方の分類を変えるときは `model/workflow/stop-reasons.dt` と
  `test/stop-reasons.test.ts` の独立した期待表を同じ PR で意図して更新する。
- 再開や回復予算の仕様を変えるときは、該当する `model/workflow/*.dt` と
  `test/stop-reasons.test.ts` の独立した期待表を同じ PR で更新する。
  `test/stop-reasons-equivalence.test.ts` の写しは `main` の旧実装のまま保ち、
  意図した挙動の差を表に足す。

- `model/workflow/*.dt` を編集し、`bun run generate` を実行する。
  `src/generated/domain/` と `test/generated/domain/` の生成差分を同じ
  コミットに含める。生成物は手で編集しない。
- `model/**` と `domaintrail.jsonc` を変更する PR は人のレビューを受ける。
  agent-bootstrap 自身を開発対象として登録するときは、その対象の
  非公開 `local.json` の `review.humanPaths` にこの2項目を追加する。
  設定方法は [運用手順](docs/local-orchestrator/running.md#require-human-review-for-sensitive-paths)
  を参照する。
- 性能上の理由でドメイン知識をドメイン層の外に残す場合は、測定した費用を
  添えて人に判断を求める。承認された箇所には
  `// DOMAIN-OUTSIDE(perf): <規則> — <決定の参照>` を付け、
  [例外一覧](docs/domain-layer-exceptions.md) に記録する。

## UI を変えるとき

Workplace の画面（`src/operator-ui/web/`）を変える PR は、
[docs/operator-ui/design-system.md](docs/operator-ui/design-system.md) に沿っているかを
レビューで確かめる。

- 色、間隔、文字、角はトークンだけを使う。表にない生の値は文書の例外の節に載せる。
- 文字は決めた段と 2 つの太さに収める。
- 色は役割で選ぶ（青は押せるもの、赤は問題）。
- light と dark の両方で崩れない。
- 390px と 1440px のスクリーンショットを PR に付ける。
