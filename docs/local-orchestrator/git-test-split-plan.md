# Git を使う試験を判断とインフラに分ける計画

`test/local-orchestrator-tasks.test.ts` と `test/task-publish.test.ts` にある、同じ Git の準備を繰り返す試験を対象にする。事前計測では手元の Mac でそれぞれ約 15〜17 分と約 2.5 分だった。遅い 1 ケースのプロファイルでは Git の起動が 1,249 回、約 13 秒で、SQLite の所要時間はごく小さかった。

[#268](https://github.com/hisamekms/agent-bootstrap/pull/268) は `OrchestratorStore.operatorV2TaskAction` から操作の受付条件を [v2-task-action-rules.ts](../../src/local-orchestrator/v2-task-action-rules.ts) に取り出した。今回も、ホストが集めた事実を値で渡し、次の動作と理由を返す関数を群ごとに取り出す。操作の実行、監査、再確認は既存の呼び出し元が担う。

## 棚卸しの取り方

ホスト側では、出力が許可された既存ディレクトリを `report_dir` に指定して次を直列で実行する。各 XML の `testcase/@time`（秒）を両ファイルから集め、通過したケースを降順に並べる。起動時間を含むファイルの経過時間は別に記録する。タイムアウトや失敗のケースがあれば、原因を解消してから基準値を取り直す。

```sh
for suite in local-orchestrator-tasks task-publish; do
  bun test "test/${suite}.test.ts" --reporter=junit \
    --reporter-outfile="${report_dir}/${suite}.xml" || break
done
```

次の集計で、テスト名（fixture の引数を含む）とファイルを対応させられる。

```sh
python3 - "$report_dir" <<'PYTHON'
from pathlib import Path
import sys
import xml.etree.ElementTree as ET

report_dir = Path(sys.argv[1])
cases = []
for name in ("local-orchestrator-tasks", "task-publish"):
    for case in ET.parse(report_dir / f"{name}.xml").iter("testcase"):
        if all(case.find(kind) is None for kind in ("failure", "error", "skipped")):
            cases.append((float(case.attrib["time"]), name, case.attrib["name"]))
for rank, (seconds, name, case) in enumerate(sorted(cases, reverse=True)[:60], 1):
    print(rank, f"{seconds:.3f}", name, case, sep="\t")
PYTHON
```

短縮見込みは計測対象と同じケースの範囲で比較し、安全性を確かめるために別に残している経路の費用もファイル全体で測る。

## 暫定計測と群

`254a65e`、macOS arm64、Bun 1.4.4、Apple Git 2.54.0 で 1 回ずつ直列実行した。`local-orchestrator-tasks` は 984.16 秒（391 成功、BusyBox を使う 1 件は skip）、`task-publish` は 141.90 秒（296 成功）。この環境では JUnit の出力先に指定した `/dev/stdout` が書き込み不可だった。表では Bun の `--reporter=dots` の完了出力の間隔を宣言順のテスト名と突き合わせた値を使う。境界の処理時間も含む近似値なので、実装着手時に JUnit の `time` で順位と合計を更新する。

2 ファイルを合わせた上位 60 件、計 411.5 秒はすべて `local-orchestrator-tasks` だった。`task-publish` の上位 22 件は同じ clean sibling rebase fixture だったため、ファイル内順位で全件を補足した。実 Git の件数と秒数は表に載せた対象範囲についての見込み。維持する経路は今回の実測を足し、コミット規約だけは失敗メッセージの繰り返しを減らした短い経路を 1 件約 6 秒と仮置きした。単体試験と契約試験の追加費用は変更後の実測に含める。

| シナリオの群              | 全体順位（P は publish 内）    | 件数 | 合計秒 | 代表のテスト名                                                                                                          | 確かめている判断                                                                                                                | 実 Git の見込み（件 / 秒） |
| ------------------------- | ------------------------------ | ---: | -----: | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------: |
| stale Task の宣言再生     | 3, 4, 6, 8, 11, 23, 25         |    7 |   66.6 | `stale Task replays declarations and resolves only for …`                                                               | lock only、declared lock only、verification steps 付き、resolve no-op、retry no-op、manifest conflict、autoBuild off の再生可否 |                   4 / 39.8 |
| Goal 公開と破棄           | 2, 9, 20, 31, 39, 41, 44, 52   |    8 |   56.0 | `legacy integrations disarm auto-merge before push and restore it once the Goal finishes`                               | 最新 head を確かめて開く・観測する・停止する。ロック、確認値、PR 表示                                                           |                   7 / 50.5 |
| host check の改ざんと停止 | 18, 21, 22, 26, 38, 58–60      |    8 |   46.2 | `a host check tampered via … pauses publishing until operator clear`                                                    | `task.integrated`、`goal.auto-merge-set`、`publish.polled`、委任設定や他 Task の偽記録に対して停止。解除と disarm の扱い        |                   8 / 46.2 |
| v1 の統合・承認と復旧     | 24, 28, 29, 42, 45, 50, 51, 54 |    8 |   44.1 | `an uncertain integration pauses its Goal and reconcile handles an advanced ref`                                        | 承認の有効性、レビューの再試行、依存 Task への head 引き渡しと復旧                                                              |                   7 / 37.9 |
| host check の承認         | 30, 33, 35, 43, 48, 55         |    6 |   32.9 | `host-check revision carries approval across unrelated changes`                                                         | 入力と revision の一致、継承可否、古い承認の扱い                                                                                |                   6 / 32.9 |
| Reviewer の PR 本文       | 1, 10, 49, 56                  |    4 |   32.7 | `v2 replaces a rejected GitHub edit with the new candidate's PR text`                                                   | 本文の採用・更新、未達 criteria の差し戻しと上限                                                                                |                   2 / 23.0 |
| Actor の入力と retry      | 12, 32, 34, 57                 |    4 |   26.1 | `Worker and Task Reviewer receive fresh instruction records from the pinned Goal base on every run`                     | 固定した指示・Goal note の渡し方、retry の寿命と失敗報告                                                                        |                   4 / 26.1 |
| WorkSession の再開        | 15, 19, 40                     |    3 |   20.4 | `v2 Executor WorkSession handles checkpoint-limit`                                                                      | 復元、checkpoint 上限、Goal note の検査で停止                                                                                   |                   3 / 20.4 |
| コミット規約              | 5, 14                          |    2 |   19.2 | `commit convention revises claude messages and formats the first conforming integrated subject`（Codex も同じシナリオ） | 修正指示、最初の適合件名と Git trailer                                                                                          |                   2 / 12.0 |
| host check の実行結果     | 37, 46, 53                     |    3 |   15.7 | `a host check ending with exit 1 revises the same Task with a masked tail`                                              | 終了コード・タイムアウト・signal に応じた修正とログの扱い                                                                       |                   3 / 15.7 |
| 環境の宣言更新            | 16, 17                         |    2 |   15.2 | `local Task environment handles update workspace implicit`                                                              | 親 workspace の宣言を含む更新対象と、候補に採用する変更                                                                         |                    1 / 7.9 |
| Goal のローカル export    | 13, 47                         |    2 |   13.6 | `operator export previews read-only, checks confirmation and scanning, and audits like the CLI`                         | read-only preview、確認、監査、fast-forward と分岐での拒否                                                                      |                   2 / 13.6 |
| v2 の初回 pin             | 27, 36                         |    2 |   12.0 | `v2 real Git pins fresh main and reviews a classified candidate after configured Checks`                                | fresh main の固定、configured Checks と legacy Verification                                                                     |                   2 / 12.0 |
| Verification 選択の変更   | 7                              |    1 |   10.8 | `a changed verification step selection lapses approval and verifies a fresh proposal`                                   | 選択が変わった承認の失効と新しい検証                                                                                            |                   1 / 10.8 |
| clean sibling rebase      | P 1–22                         |   22 |   81.0 | `clean sibling rebase uses the correct review path for main-moves-while-carry-pending`                                  | patch・版・承認・Goal switch と base enforcement に応じた再検査と承認の継承                                                     |                  18 / 67.9 |

短縮の見込みは対象 82 件で約 76 秒。現時点で見込むのは判断の重複を減らした分で、両ファイル全体の短縮は各タスクの後に測る。

## Git の境界

[src/git-integration.ts](../../src/git-integration.ts) の `LocalGitIntegration` と [publish/tasks.ts](../../src/publish/tasks.ts) の `TaskPublishGit` を入口にする。最初の群で必要になった操作だけを、呼び出し箇所で狭い型にする。判断関数に渡すのはポートが取得した値で、ポートの呼び出しは外側で行う。

| 用途                            | 読み取りの候補                                                                                                                                                                                                                  | 書き込みの候補                                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| stale Task の再生、scope、Check | 固定されたコミットの tree entries（パス、OID、モード）、上限付き blob、差分のパス・モード・改名元と改名先、候補メッセージ、現在の ref。既存の `listTree`、`treeBlob`、`candidateChanges`、`candidateMessage`、`head` を利用する | `createCandidateTree` で親と変更から private な候補を作る。scope の検査と参照を付ける前の監査は既存の順序で行う                            |
| 統合と公開                      | pin の base・head・digest・所有者、履歴と内容、現在の ref、export の予定、rebase の `clean`・`conflict`・`empty`・`already-applied` と patch ID                                                                                 | `advance`、`pinTaskCandidate`、`previewGoalExport().apply`、`TaskPublishGit.rebase`。期待値付きの ref 更新と、既存の監査コールバックを保つ |
| host check の承認と検証         | 承認済み tree、固定した候補と差分、入力に含まれる設定やアーカイブの digest。承認後と実行後にも取得する                                                                                                                          | Git に関する変更は、host check の結果を書き込んでから既存の統合経路で行う                                                                  |

例えば再生の最初の小さな読み取りポートは次の形にできる。実際に必要になるまで各群で共通の汎用 Git インターフェースを作る必要はない。

```ts
type ReplayTree = ReadonlyMap<string, { oid: string; mode: string }>;

interface ReplayTreeReader {
  readTree(commit: string): Promise<ReplayTree>;
  readBlob(oid: string, maxBytes: number): Promise<Uint8Array>;
}
```

公開の段階では、例えば `previewGoalExport` を次のように狭められる。適用の引数はホストの監査処理であり、判断関数の出力だけで適用は始まらない。

```ts
interface GoalExportPort {
  prepareExport(input: {
    goalId: string;
    head: string;
    expectedPrevious: readonly string[];
  }): Promise<{
    from: string | null;
    to: string;
    apply(authorize: () => void): Promise<void>;
  }>;
}
```

fake はコミットから不変の tree、OID からバイト列、ref から所有者と head を引く Map を持つ。書き込みを試す場合は操作と期待値を記録し、一致した ref だけを更新する。未知のコミット、欠損 blob、読み取り不能、上限超過、競合を別の結果として返す。rebase はテストで指定された結果を返す。Git の patch ID、merge、パスのエスケープやリポジトリの安全検証は実アダプターで試験する。

契約テストは `gitPortContract(makeFixture)` を実装ごとに呼ぶ。同じ履歴を一時 Git リポジトリと Map で作り、fixture が返すコミット ID を使って安定した観測結果を比較する。

- tree の追加・削除・実行ビット、blob のバイト列と上限、欠損で失敗する読み取りを確認する。
- 同じ期待 head に対する 2 回の更新は片方だけが成功し、競合で ref が動かないことを確認する。所有者違いと base 違いも確認する。
- 監査コールバックで例外を起こし、観測対象の ref が変わらないことを確認する。適用が済んだ直後に再実行した場合も確認する。
- rebase をポート化する段階で、clean・競合・空・同じ変更の適用済みを両実装で確認する。実 Git 側では固定した親、pin、差分から計算した patch ID も確認する。

契約テストの成功はポートの観測結果を保証する。ホスト上の検査や公開の認可、永続監査の順序、再起動からの回復は、実 Git・実 SQLite を使う経路試験で確認する。公開先とホスト実行は既存のローカル fixture を使う。

## 分けた後の検査

- 元のケース名ごとに、残す実 Git 試験か移す単体試験の名前を対応表に記録する。1 ケースが判断と副作用を両方確かめていれば、両方を移行表に書く。拒否理由、状態、監査内容、書き込み順、副作用が起きなかったことの各 assert を照合する。
- 監査の失敗は実 SQLite の trigger など既存の fixture で再現する。権限付きの操作の前に監査が失敗したときの停止と、副作用の後に結果の記録が失敗したときの再読取・照合をそれぞれ確認する。SQLite の同期設定、トランザクション境界、監査の耐久性を保つ。
- 実 Git の pin、ref の期待値付き更新、レビュー対象の再確認、アダプターでの資格情報の検査を経路試験に残す。承認時に集めた値と実行直前の値がずれる競合も扱う。
- 群ごとに同じ Bun、Git、作業機で変更前後を直列で測る。JUnit の群の合計秒数とファイル全体の経過時間を比較し、移した試験と追加した契約テストの時間も足す。差が実行間のばらつきに埋もれる場合は同条件で再測定し、短縮を確認できなければ、その群の変更を取り込まず後続の着手を止める。

## 判断を移す場所と残す経路

以下のファイル名は `src/local-orchestrator/` からの相対名を基本とする。公開は `src/publish/`、Git と候補の作成は `src/` にある。

### stale Task の宣言再生

- **入力と出力。** Task の profile、宣言・scope grant・既存の retry、Goal の移動後の head、旧 base・候補・現在 head の tree entries を渡す。モードと OID、大小文字や親子パスの衝突、upstream の lock 変更から、再生するパスと競合を返す。さらに自動構築の設定、再生後の候補が base と同じか、Verification の設定から、宣言の update、lock の resolve、stale として停止、再検証へ進む、のいずれかを決められる。実際の tree 作成、環境の取得、再試行の永続化は I/O を伴う。
- **現在地。** `task-environment.ts` の `replayPlan`、`hasDerivedLockConflict`、`taskEnvironmentPlan().rebaseEnvironment` と、`tasks.ts` の `createTaskExecutor`、`integrateApprovedProposal`。再試行と監査の書き込みは `store.ts` の `rejectApprovedIntegration`、`finishIntegration`。
- **残す。** lock only with verification steps は実 Git で再生から新しい base・候補に対する Check と統合まで確認する。declared lock only は宣言の再適用で古い pin と grant を引き継がないことを確認する。manifest conflict は非 lock の競合で ref が動かないことを確認する。lock only resolve no-op も実 Git で通し、再生後の tree と追加の Provisioner trailer が付かないことを確認する。retry no-op と autoBuild off の判断は表駆動へ移し、retry の記録と再提案への接続は実 DB の fixture で照合する。

### コミット規約

- **入力と出力。** Task の実行 ID、Claude/Codex の成果物から読んだメッセージバイト列、型・scope・文字数・言語の設定、統合済みコミットの件名を渡す。修正を求めるか、除去・短縮した本文と信頼できる trailer を選ぶか、Goal の公開タイトルを採用・拒否するかを返す。Git ref を読むのはタイトルに使う件名を選ぶ外側の処理。
- **現在地。** `src/commit-convention.ts` の `validCommitSubject`、`src/reviewed-integration.ts` の `workerCommitCandidateMessage` と `ReviewedIntegration.#produceTree`、`tasks.ts` の `runTaskActor`、`goalCommitSubject`、`src/publish/goals.ts` の `GoalPublisher.#conventionalTitle`。既存の純粋関数に欠落、型、文字数境界、偽 trailer の表を足し、実行アダプターごとに取り出しと修正指示を試す。
- **残す。** Claude と Codex 各 1 件の短い経路で修正後に実コミットを作り、Git に残った件名・trailer と Goal PR のタイトルを確認する。規約を満たさない既存コミットの公開拒否と、未設定時の既存タイトルでの公開も実 Git の fixture で確認する。

### host check の改ざんと承認

- **入力と出力。** Task・Goal・承認済み proposal、実行前後の Git pin・実行ファイルと設定・アーカイブ・監査の digest、今回の run の結果から、通過、再承認、修正、改ざんで全経路を停止、異常で停止、の判断は値にできる。監査イベントを選ぶ SQL、起動直前と直後の読み取り、operator clear の権限と停止の適用は境界に残す。この群では、SQL の監視対象を配列だけの試験へ移さない。
- **現在地。** `tasks.ts` の `createTaskExecutor().resumeHostChecks` と `integrateApprovedProposal`、`host-checks.ts` の `readHostCheckPin`、`host-check-carry-over.ts` の `hostCheckApproval`、`store.ts` の `beginHostCheck`、`hostCheckTamperDigest`、`recordHostCheck`、`finishHostChecks`。公開停止は `src/publish/goals.ts` の `GoalPublisher.#assertNoHostCheck` と `#runCycle` が担う。
- **残す。** `task.integrated`、`goal.auto-merge-set`、`publish.polled` の改ざんを実 SQLite と実 Git の経路で確認する。準備を短くする場合も注入するイベント、停止対象、解除後の再開をすべて維持する。host check の正常実行、実行ファイル・設定の変更、他 Task の偽記録、起動時の中断検出、started/finished の監査エラーも同じ境界を通す。実行は fake runner で、ネットワーク・VM・実際のホスト検査は使わない。

### clean sibling rebase と承認の継承

- **入力と出力。** Task の stage・journal attempt・固定した base/head/PR と承認、Goal switch の revision、Check と review-rule の版、Git の rebase 結果・新旧 patch ID、AI/人の新しい判断、PR 本文 digest、remote enforcement を渡す。結果は Check へ戻す、修正へ戻す、承認の出所を引き継ぐ、再レビュー、明示承認を待つ、merge の候補にする、のいずれかと理由。merge 許可は最終的に現在の tuple を監査トランザクション内で再照合する。
- **現在地。** `merge-queue.ts` の `prepareMergeQueueCandidate`、`carriesMergeQueueApproval`、`decideMergeQueueResult`、`workflow-store.ts` の `v2RebaseApprovalSource`、`v2MergeApproval`、`v2ChecksCurrent`、`v2HumanMergeAuthorization`、`src/publish/tasks.ts` の `TaskPublisher.#rebase`、`#evaluateReviewTier`、`#carryHumanApproval`、`#mergeQueue`。既存の純粋関数を再利用し、rule と human の分岐を表で覆う。再起動、版ずれ、source を無効にする新しい判断、main の再移動、本文だけの変更も別の入力にする。
- **残す。** 次の 18 件を実 Git と実 DB で通す。継承と再起動は `carry`、`restart-while-carry-pending`、`human-approve-and-merge`。監査競合と並行変更は `retry-carry-write-race`、`main-moves-while-carry-pending`、`human-main-moves-again`、`switch-during-publish`。内容・承認の再確認は `carried-description-changed`、`carried-body-edited`、`changed-patch`、`human-changed-patch`、`human-newer-revise`、`human-review-rules-changed`。remote enforcement の拒否は `human-approve-and-merge-not-strict` と `human-approve-and-merge-unknown`。approve-only 後の merge 条件は `human-approve-only`、`human-approve-only-strict`、`human-approve-only-switch-off` で確認する。さらに `the local Git rebase pins a new candidate and exports it with an expected previous head`、`a stale-base collision returns to implementation with audited paths`、`approve with merge durably binds the human authorization before the host sends` を残す。存在する pending merge intent の照合や保護ルール不明時の拒否も引き続き経路試験で確認する。

### 環境の準備と更新

- **入力と出力。** Task の依存更新宣言、profile、Goal と Task の許可パス、候補の manifest・lock・tree の変更、cache の有無と成果物の検査結果から、再利用、構築、resolve/update、scope 要求、停止を選べる。候補の作成、アーカイブのハッシュ照合、環境配布と環境構築前の監査は実行側に残す。
- **現在地。** `task-environment.ts` の `taskEnvironment`、`taskEnvironmentPlan`、`tasks.ts` の `candidateScopeFacts` と `assessCandidateScope`、`src/reviewed-integration.ts` の `ReviewedIntegration.verifyCandidate`、`check-runner.ts` の `CheckRunner.run`。
- **残す。** `local Task environment handles build`、変更された候補の `update workspace implicit`、実 tree と競合する `tracked output collision`、成果物の `tampered` と `truncated`、`audit unavailable` と `update audit unavailable`。Check への配布は `v2 Bun verification Check handles cached environment` と、実 tree に重なる `env-output-collision` を残す。キャッシュの改ざんと scope の保護パスは監査と停止まで通す。

### Verification の選択と修正

- **入力と出力。** Task と承認時の Verification 選択、現在の設定と diff に含まれるパス、host check 承認と候補の pin から、選択を維持、承認を失効、新しい検証を要求、を決められる。結果の stderr と収集・マスク状態、タイムアウトは修正メモの分類に使う。
- **現在地。** `verification-steps.ts` の `selectVerificationSteps`、`sameVerificationSelection`、`checkVerificationSelection`、`src/reviewed-integration.ts` の `ReviewedIntegration.verificationSelection` と `#verify`、`tasks.ts` の `integrateApprovedProposal`。
- **残す。** `a changed verification step selection lapses approval and verifies a fresh proposal` で diff と再承認を通す。タイムアウト、収集・マスク失敗では記録と次の Worker への入力が遮断されることを確認する。シェル wrapper を直接実行する試験はそのまま残す。

### Goal 公開・破棄と監査

- **入力と出力。** Goal 状態と公開 journal、private ref・export した head・観測した PR の head/base、lock、操作の確認値から、公開を続ける、再読取、close/disarm、破棄を拒否、を選べる。期待する ref の更新、監査と外部呼び出しの順序、再起動照合は実行側が担う。
- **現在地。** `src/publish/goals.ts` の `GoalPublisher.#publishLocked`、`#reconcileFailedMutation`、`#continueCloseDiscard`、`actOnPullRequest`、`tasks.ts` の `previewGoalDiscard`、`previewGoalBranchExport`。
- **残す。** `Goal stays active through pending, push and PR closure, and can be published again or discarded`、`manual publish racing the timer shares the cross-connection publisher lock` と、`publication fails closed or reconciles after a failed … audit` の 3 件を実 Git と実 DB で通す。ref を先に読んでから checkout や head が動く経路と、承認していない head に対する close・merge の拒否も残す。最終候補だけを PR に表示して過去の修正回数を付ける判断は、`buildGoalPullRequest` に履歴を渡して試す。

### WorkSession の再開・修正・保留

- **入力と出力。** Task の stage・attempt と所有者、候補/チェックポイントの pin、保存状態の有無と検査結果、回数上限、モデルの返答種別から、再開、新規実行、修正、質問を待つ、保留を返せる。保存した transcript の読み書きや資格情報のスクリーニング、チェックポイント用 ref の作成と監査は経路に残す。
- **現在地。** `tasks.ts` の `createTaskExecutor` 内の `runWorker`、`src/work-session.ts` の `selectWorkSession` と `WorkSessionStore`、`workflow-store.ts` の `v2ExecutorCheckpoint` と `saveExecutorCheckpoint`、`conductor-runtime.ts` の `Conductor.#implement` と `#answerQuestion`。
- **残す。** 正常 restore の `resume`、監査エラーの `audit-fault` と `secret-mode-mismatch-audit-fault`、候補と試行を結び直す `checkpoint-feedback`、古い実行の `stale-task-stage` を維持する。秘密検出・検査不能の既存の停止経路も保持する。資格情報の実値の代わりに fixture 内の検査用データを用いる。

### v2 Task 公開、承認の照合と撤回

- **入力と出力。** Task の publish intent/結果、Goal の規則、ローカル head・patch ID・Check 定義、fake provider が返す PR/head/base/本文 digest、過去の承認と意図、試行回数や時刻を渡す。PR 更新、再レビュー、merge の保留、既存操作の再照合、withdraw、lease 付き枝削除の候補を返せる。現物を再度読んでからの認可、監査、push/merge/close/delete は trusted host に残す。
- **現在地。** `src/publish/tasks.ts` の `TaskPublisher.#reconcilePublish`、`#reassessObservedPr`、`#mergeQueue`、`#observeTerminal`、`#withdraw`、`#deleteWithdrawnBranch` と `workflow-store.ts` の `v2MergeApproval`。PR 本文との照合で使う観測値は `src/publish/observed-pr.ts` にある。
- **残す。** `Task publication audits each mutation, includes review evidence, and completes the Goal after a human merge`、`publish intent failure prevents the matching side effect`、`a failed task.merge-precheck write prevents the merge and rolls back the precheck transaction`、`a failed task.publish-authorized write prevents the merge and rolls back the precheck transaction` を維持する。撤回では `already-applied withdrawal audits the comment, close and leased branch deletion in order`、`withdrawal cleanup records a terminal skip when the remote head moves after close`、`a failed branch deletion authorization leaves the withdrawn Task and branch intact` を残す。

### Reviewer の PR 本文と差し戻し

- **入力と出力。** Task の固定 candidate/check、Reviewer が返した本文と criteria、要求を出した回数、レビュー済み・観測済みの本文 digest を渡す。候補のための本文採用、PR 更新、差し戻し、回数上限で保留を決められる。本文・差分のスクリーニング、候補への結び付け、実際の PR 更新は外側に残す。
- **現在地。** `tasks.ts` の `createTaskExecutor` 内の `reviewerPullRequest`、`conductor-runtime.ts` の `Conductor.#recordReview`、`#review`、`review-criteria.ts` の `assessReviewCriteria`、`criterionRevisionNotes`、`src/publish/tasks.ts` の `TaskPublisher.#reassessObservedPr`、`#publish`。
- **残す。** `v2 publishes the Reviewer PR text and updates it after a message-only revision` と `v2 replaces a rejected GitHub edit with the new candidate's PR text` を通し、実候補に結び付いた本文だけが更新されることを確認する。資格情報で止める試験と、実 PR head が変わる競合を残す。

### Actor に渡す入力と retry の境界

- **入力と出力。** Task/Goal の版、Git に固定した指示と diff のサイズ、retry の理由・試行 ID、検査済み Goal note と選択した言語から、添付するファイル、優先する枠、表示する理由、次の試行で消す添付を決められる。実ファイルの読み取り、スクリーニングと起動前監査は経路に残す。
- **現在地。** `tasks.ts` の `createTaskExecutor` と `runTaskActor`、`src/reviewed-integration.ts` の `ReviewedIntegration.#readInstructions`、`#recordInstructionLayers`、`#candidateFiles`、`goal-note.ts` の `sliceForActor` と `goalNoteFiles`。
- **残す。** `Worker and Task Reviewer receive fresh instruction records from the pinned Goal base on every run` と `v2 Reviewer reserves Goal note files in the near-limit candidate diff budget` で固定した tree と入力の上限を確認する。retry のノートが別 attempt に渡ることを拒む経路と、未検査の report を保存しない経路を残す。

### 統合の承認と復旧、v2 の初回 pin

- **入力と出力。** Task・Goal・proposal の revision と承認、Git の現在 head、固定 base/head/diff、必要 Check と人レビューの状態、復旧時の ref で、許可・失効・再検証・保留・復旧完了を判断できる。候補の内容を読んで認可する順序、試行を跨ぐ所有権、ref と監査の確定は実行側が担う。
- **現在地。** v1 は `tasks.ts` の `integrateApprovedProposal`、`reconciliationIntegrationHeads`、`store.ts` の `assertIntegrationAuthorization`、`beginIntegration` と `finishIntegration`、`runner.ts` の `ActorRunner.#runApproval`。v2 の初回 pin は `conductor-runtime.ts` の `Conductor.#plan` と `tasks.ts` の `localMainCommit`、`importGoalBase`。
- **残す。** 正常な統合から依存 Task への head の引き渡し、古い承認を使った ref 更新の拒否、M5 前の base/head/digest 不一致、実 ref が進んだ場合と進んでいない場合の再起動照合を実 Git で通す。v2 の fresh main の pin は configured Checks と legacy Verification の各 1 件を残す。CLI は `real Git composes tree mode, path rejection, verification, review and operator CLI (output language: unset)` を残し、言語設定の差を Actor への入力を検査する試験へ移す。試行の理由の表示も値で比較できる。

## 実装の順番

1 行を 1 タスクとする。目安は表の現在秒数と見込みの差で、大きい順に進める。各タスクで元の assert の移行先を確認してから計測し、短縮が確認できた段階で次へ進む。

| 順序 | 群                        | 削減見込み | 触れる信頼境界                                                             |
| ---: | ------------------------- | ---------: | -------------------------------------------------------------------------- |
|    1 | stale Task の宣言再生     |    26.8 秒 | Git 統合、再試行監査。ホストでの環境構築は既存の認可経路を使う             |
|    2 | clean sibling rebase      |    13.1 秒 | Git 統合・公開、監査、ホストの merge 認可                                  |
|    3 | Reviewer の PR 本文       |     9.7 秒 | Git の候補 pin、監査、ホストの公開と内容検査                               |
|    4 | 環境の宣言更新            |     7.3 秒 | Git の候補、監査、ホストによる環境作成と配布                               |
|    5 | コミット規約              |     7.2 秒 | Git 統合とホストの公開タイトル。判断の切り出しは認可後の監査書き込みと独立 |
|    6 | v1 の統合・承認と復旧     |     6.2 秒 | Git 統合、監査、ホストでの復旧                                             |
|    7 | Goal 公開と破棄           |     5.5 秒 | Git 統合・公開、監査、ホストの公開ロック                                   |
|    8 | host check の改ざんと停止 |       0 秒 | 監査とホストの書き込み停止。実 Git の改ざん経路を維持                      |
|    9 | host check の承認         |       0 秒 | Git pin、承認監査、ホストでの実行認可                                      |
|   10 | Actor の入力と retry      |       0 秒 | Git から読む入力の pin、監査、ホストのスクリーニング                       |
|   11 | WorkSession の再開        |       0 秒 | Git の checkpoint、監査、ホストでの復元                                    |
|   12 | host check の実行結果     |       0 秒 | 監査とホスト実行、修正メモのスクリーニング                                 |
|   13 | Goal のローカル export    |       0 秒 | Git ref と監査、ホストによる操作の認可                                     |
|   14 | v2 の初回 pin             |       0 秒 | Git の base と候補、監査、ホストの実行開始                                 |
|   15 | Verification 選択の変更   |       0 秒 | Git の diff と承認の結び付け、監査、ホストでの再検証                       |

8 以降は、保護する経路が対象ケースの大部分を占めるため、前のタスクに着手する時点では実施候補にとどめる。新しい計測で効果が見えた群から着手する。特に Goal のローカル export は競合と認可を実 Git で通すことが主な目的で、`previewGoalBranchExport` と `LocalGitIntegration.previewGoalExport` の計画から確認値と拒否理由を値として取り出せる場合に限って再検討する。
