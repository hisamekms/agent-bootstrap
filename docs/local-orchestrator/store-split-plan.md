# Store の判断と SQLite の読み書きを分ける計画

最初の対象は v2 Task の操作表示とする。2026-12-14 に v1 の廃止が決まったため、当初の再試行枠の判定から、候補表の 3 番目に変更した。[v2 Task の分割結果](#v2-task-の操作表示の分割結果)に実装と比較を記録する。2026-12-13 の [Git を使う試験の分割計画](git-test-split-plan.md) は短縮効果が小さく見送った。今回は変更の局所性を主指標に置き、試験時間も副指標として扱う。

## 直近 30 日の候補

調査基準は `ebe52f0`。コミッター日時で 2026-11-14 12:13:50 から 2026-12-14 12:13:50 まで（日本時間）を集計した。この期間に `store.ts` を触ったのは 125 コミット。候補ごとに基準時点の行範囲を起点に `git log -L` で履歴をたどり、区画に差分が出たコミットを 1 回ずつ数えた。区画の追加も 1 回に含む。同じコミットが複数の区画を変えた場合は各区画に数える。別ファイルへ移ったロジックの履歴は集計の外に置く。

| 候補                                          | 行範囲      | 回数 | 判断と I/O の混ざり方                                                                                                                                                      |
| --------------------------------------------- | ----------- | ---: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `decide`、`decideAsync`、`#decide` と登録処理 | 7253–7837   |   29 | 提案、応答者、ダイジェスト、依存関係、適用ルールを照合しながら、提案と Goal・Task の状態、応答、監査を書き込む。非同期の入口では Goal note の検査や Git の読み取りも行う。 |
| `inboxRows`                                   | 17756–18055 |   20 | v2 の待ち状態と表示用の操作を選び、SQL に渡す。SQL が提案・イベント・状態を読みながら解決済みかを判断し、問題の重複を除き、表示優先順と件数を決める。                      |
| `v2TaskOperatorView` と `#v2TaskOperatorView` | 3201–3478   |   11 | Task の段階、Check と承認の履歴、マージ認可・保留を読みながら、操作画面で誰を待つか、どのマージ操作を表示するかを組み立てる。                                              |
| `retryTask`、`#retryWithNote`、`#retryTask`   | 8469–8607   |   10 | 入口で確認値とメモを検査し、書き込みトランザクション内で認可、Task・Goal・host check の状態、通常枠と追加枠を確認して、状態・メモ・監査を確定する。                        |
| `discardGoal`                                 | 15341–15453 |    8 | 公開記録と PR の確認値から破棄可否を判断し、認可を監査に記録する。再確認と実行の取り消しを経て Git の ref を削除し、Goal・Task の状態と監査を更新する。                    |

[調査対象の store.ts](../../src/local-orchestrator/store.ts)

再集計する場合は `-L` の行範囲を表の値に置き換える。例えば `#retryTask` 本体（8541–8607）も単独で 10 回だった。

```sh
git log --no-patch --format='%H' \
  --since-as-filter='2026-11-14T12:13:50+09:00' \
  --until='2026-12-14T12:13:50+09:00' \
  -L '8541,8607:src/local-orchestrator/store.ts' ebe52f0
```

## 最初に分ける箇所

以下の再試行枠の設計と測り方は、対象変更前の計画として残す。

`#retryTask` の通常枠・追加枠の判定（8566–8579 行）を分ける。状態を更新する入口と書き込みトランザクションが一つで、回数の境界を表形式の試験にできる。提案の承認は複数の状態遷移を持ち、受信箱は SQL の絞り込みと並べ替えが絡む。v2 の操作表示と Goal の破棄も、公開の状態や Git と合わせて確認する範囲が広い。再試行枠なら既存の拒否・競合・監査失敗の試験を使って、切り出し前後の振る舞いを照合できる。

### 純粋な関数の入出力

`src/local-orchestrator/task-retry-rules.ts` に次の形の `decideTaskRetryBudget` を置く。回数は `#write` 内で読んだ値を使い、上限には既存の `MAX_TASK_RETRIES` と `MAX_TASK_RETRY_OVERRIDES` を渡す。

```ts
type RetryBudgetInput = Readonly<{
  retries: number;
  limits: Readonly<{ normal: number; override: number }>;
  request: { kind: "normal" } | { kind: "override"; used?: number };
}>;

type RetryBudgetDecision =
  | { kind: "read-override-count" }
  | {
      kind: "refused";
      code:
        | "task-retry-limit"
        | "task-retry-available"
        | "task-retry-override-limit";
    }
  | { kind: "accepted"; retries: number; overrides?: number };

declare function decideTaskRetryBudget(
  input: RetryBudgetInput,
): RetryBudgetDecision;
```

通常の要求は通常上限未満なら次の回数を返し、上限以上なら `task-retry-limit` を返す。追加枠の要求は通常上限未満なら `task-retry-available` を返す。通常上限以上で `used` が未取得なら、追加枠の使用回数が必要だと返す。取得済みなら、追加枠の使用回数と通常・追加を合計した総回数の上限をそれぞれ検査し、どちらかに達していれば `task-retry-override-limit` を返す。成功時の `overrides` は使用後の回数で、通常の要求では省く。関数が扱うのは数値と要求の種類だけで、`read-override-count` は呼び出し側が解決する。

### Store と呼び出し側に残す処理

- `retryTask` と `#retryWithNote` は、正規化した Task ID に結び付いた確認値、Workplace チャネル、メモの検証と資格情報の検査を引き続き扱う。CLI、Workplace の `operator-api.ts`、Concierge の `host-api.ts` は既存の `store.retryTask` を呼び、引数、戻り値、エラーコードと同期・非同期の契約を維持する。
- `#retryTask` は同じ `#write`（`BEGIN IMMEDIATE` 相当）の中で、既存の順序で、運用者チャネルでの v2 host check の実行有無、Task が v1 であること、起点の認可、期待する再試行回数、host check、Task と Goal の状態を検査する。メモの非同期検査後もこのトランザクションで再確認する。その後に純粋関数を呼び、`read-override-count` のときだけ同じトランザクションで `#taskRetryOverrideCount` を呼んで判定し直す。通常枠が残っているときなどに余計な照会が増えないようにする。
- `refused` は既存の `OrchestratorStoreError` に対応させる。`accepted` の回数を使い、`#setTaskStatus` で `registered` に戻し、検査済みメモがあれば `task_retry_notes` に記録し、`task.retried` を追記する。`budgetReset`、追加枠の回数、メモのダイジェストと文字数、呼び出し元を既存の形で記録し、同じトランザクションで確定する。監査を含めた書き込みに失敗したときは既存のロールバックと書き込み停止の経路を使う。

### 試験

- `test/local-orchestrator-task-retry-rules.test.ts` を追加し、値を渡すだけの単体試験で、通常枠の上限直前・到達、追加枠を要求するのが早い場合、使用回数の取得要求、取得後の最初と最後の許可、追加枠と合計枠それぞれの上限を試す。上限付近の組み合わせはここで網羅する。SQLite の準備は不要。
- `test/local-orchestrator-store.test.ts` の `retry override grants one attempt per confirmation, with a separate hard cap` は、確認値の使い回し拒否、上限の適用、監査と保存結果を確認する経路として残す。`retry override refusals leave the task, audit and retry notes unchanged`、`retry override rechecks the count after asynchronous credential screening`、`retry override rolls back the status and instruction when the audit write fails`、`upgrades v13 state and preserves existing Tasks and retry events` も維持する。再オープン後のメモ、失敗時の状態・監査・メモ、競合で確認値が古くなることを引き続き確認する。
- `test/local-orchestrator-concierge-actions.test.ts` では委任の認可が再試行より先に記録され、監査に失敗すれば再試行が走らない試験を維持する。2026-12-11 の方針どおり、耐久性・監査・復旧の試験にはファイルの DB と `synchronous=FULL` を使い続ける。既存のテスト名はそのまま使う。

## 信頼境界、差分、戻し方

再試行を許可する判断と監査に記録する回数に触るため、実装タスクは `publish: pr` とし、信頼境界の変更として独立したセキュリティレビューを受ける。トランザクション、スキーマ、書き込み順、委任・確認・資格情報検査の条件を維持したうえで、実装時の差分は Store と純粋関数、単体試験の 3 ファイルで追加・削除合わせて 100〜150 行程度を見込む。

主なリスクは、確認後に他の要求が枠を使う競合、拒否理由の優先順の変化、追加枠の回数のずれ、監査書き込み失敗後に Task が再開できてしまうこと。実装レビューでは、回数をトランザクション内で読んでいること、監査失敗時のロールバック、公開 API の拒否コードと既存のイベント形式が同じことを確認する。問題があれば切り出しのコミットを戻し、従来の `#retryTask` に判定を戻す。DB の移行や過去の監査の書き換えを伴わないため、旧コードで同じ DB を開ける。

## 2 か所目に進む判断

- **変更の局所性。** 実装前の基準と実装後の候補に、同じ二つの変更案（通常上限の変更、追加枠の拒否条件の変更）をそれぞれ当てはめる。差分を `git diff --stat` と `git diff --unified=0` で確認し、本番コードと試験で触るファイル・関数、SQLite や監査の区画に入った差分を記録する。新しい拒否条件が純粋関数と単体試験に収まり、トランザクションや API の変更を要さず、レビューで追う範囲が小さくなれば次の候補を検討する。実際のルール変更が入ったときも同じ項目を記録する。
- **試験時間。** 同じホスト・Bun で、分割前の Store の再試行ケースと、分割後の同じケースに新しい単体試験を加えた組を各 5 回直列で測る。`bun test <file> --test-name-pattern` で既存ケース名を固定する。単体試験だけ、既存ケースだけ、両方の合計の経過時間の中央値を秒で記録する。監査と復旧を含む対象ファイル全体の経過時間も前後で測り、追加した単体試験の費用を含めて比較する。秒数の改善が小さくても、変更が局所化し既存の保護経路が通るなら候補に進める。判断のたびに Store と純粋関数の両方を直す必要が出る場合は、この一か所で止めて分け方を見直す。

## v2 Task の操作表示の分割結果

`#v2TaskOperatorView` は SQLite から Task の段階、Check と承認の履歴、マージ認可・保留などを読み、値を `buildV2TaskOperatorView` に渡す。純粋関数が待ち先、次の自動処理、表示するマージ操作を決める。Git のレビュー差分は、純粋関数が表示を求めたときに Store が取得する。監査、認可、書き込みは既存の実行経路が引き続き担う。

変更の局所性は、同じ表示条件の変更案を分割前後のコードに仮適用し、差分の位置を比べた。両案とも本番コードの差分は 1 か所だった。現在の表示条件は維持している。

| 変更案                                                                | 分割前に触るファイル・関数                                                                                                                                                          | 分割後に触るファイル・関数                                                                                                                                                               |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| squash 拒否後に代替の merge 操作も隠す                                | `store.ts` の `#v2TaskOperatorView` の `actions` 条件、`test/task-publish.test.ts` の `resume after a rejected method waits for a replacement authorization`                        | `v2-task-operator-view.ts` の `buildV2TaskOperatorView` の `actions` 条件、`test/local-orchestrator-v2-task-operator-view.test.ts` の `rejected squash leaves merge`                     |
| レビュー区分の証跡がないときは公開済みでも Publisher を待つと表示する | `store.ts` の `#v2TaskOperatorView` の `humanWait` 条件、`test/task-publish.test.ts` の `operator inbox matches uncached Task views and reads shared merge inputs once per request` | `v2-task-operator-view.ts` の `buildV2TaskOperatorView` の `humanWait` 条件、`test/local-orchestrator-v2-task-operator-view.test.ts` の `published human review requests review details` |

分割後は SQLite を読む関数を編集せず、試験 1 ファイルで値を渡して表示条件を確認できる。実際に公開表示を変える際は、同じ表示を検査する既存の統合テストの期待値も合わせる。試験時間の前後比較は、v2 の同じケースと追加の単体試験を同じホストで各 5 回計測する段階に残す。
