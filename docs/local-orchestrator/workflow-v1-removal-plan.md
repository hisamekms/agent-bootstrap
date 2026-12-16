# workflow v1 の廃止計画

2026-12-14 の人の決定を受け、ab の実行方式を v2 に統一する。運用中の wadachi と
ab-v2-sandbox は v2 を使っている。wadachi の G26-1 で同日に起きたような、v2 では
実行できない操作が Workplace に出る問題を解消し、変更時に追う実行経路を減らす。
実装に着手するかは、人がこの計画を確認してから決める。

推奨は **新規実行を v2 に一本化し、旧 Goal・Task と監査は同じ DB で履歴として読む**
こと。旧実行を止める前に処理中の副作用を解決し、旧 Goal の残作業が必要なら、
新しい Goal として通常の登録・検査を通す。

根拠の `ファイル:行` は調査時の `6cf255e8` を指す。`lo/` は
`src/local-orchestrator/`、`web/` は `src/operator-ui/web/` の略。個別プロジェクトの
設定、DB、リモートの状態はこの調査では読んでいない。

## 実装の棚卸し

### 起動・実行・公開

| 区画                              | 廃止候補                                                                                                                                                                                                                                                                                                                                                                                                                                           | v2 と履歴で使う部分                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 起動                              | `startConcierge` と CLI の v1 既定、`holdSuspendedV2Tasks("workflow-v1-configured")`、v1 用の drain 終了処理。`spike` の起動経路にも選択、旧 verification の再読込分岐、旧 Publisher の起動がある。v2 設定でも両 Publisher が動く。`lo/concierge.ts:1031,2067,2102`、`lo/cli.ts:1732,1777`、`spike/local-orchestrator/concierge.ts:619,791,823,845,1089`                                                                                           | VM 枠、verification または Checks、grading inputs、`publish.enabled` の検査を v2 起動に適用する。Workplace のスケジューラーと会話セッションの分離、停止と監査を待つ順序は維持。旧保留理由は履歴として読む。`lo/concierge.ts:1038,1560,2067`、`src/publish/tasks.ts:296`、`lo/stop-reasons.ts:168`                                                                                                                                                 |
| ActorRunner                       | `drain` の旧 Goal 分割・旧 Task 実行と統合・旧ホスト検査の再開、`#pinGoalPlanningBase`、`#scheduleGoalDecompositions`、`#scheduleTasks`、`#runPlanner` 内の旧 Task 分割・再計画・登録、旧統合専用の `#runApproval` の呼び出し。現行の `runScheduledWork` は v2 の Conductor より先に `runner.drain` を呼ぶので、混在 DB では旧候補も処理され得る。`lo/runner.ts:909,926,1007,1062,1131,2339,2620,2677`、`lo/concierge.ts:1483,1634`                | Conductor が呼ぶ `validateGoalPlannerTask`、`answerExecutorQuestion`、`explainPlannerDecision`、`investigate`、`runGoalPlanner` と、ピン留めした文脈・指示・モデル出力の検査。`#scheduleRegistrationApprovals` は Goal と Task を扱うため旧 Task 側を切り離し、Goal 承認を試験で押さえる。`lo/runner.ts:1099,1218,1276,1285,1512,1640,1708,1801,2125,2157`、`lo/concierge.ts:1566,1601`、`lo/store.ts:13814`                                      |
| Store の登録・遷移                | `#workflow` の v1 既定と稼働時切替、`decideAsync` と Goal 登録時の旧基点取得・初期公開設定・分割、旧 `goalDecomposition` の実行と再投入。旧 Task 提案・承認の分岐、`#ready`／`readyTasks`、`#setTaskStatus` と `#assertV1Task` で守る旧 Task 遷移。`lo/store.ts:2195,2736,5152,7037,7078,7137,7261,7595,7775,7839,7893,12601,14143,14272,14332`                                                                                                    | Goal 提案の承認、Goal ノート、footprint、依存関係、Task 計画・登録の整合性検査、短い参照。永続化済み workflow と stamp がない行の判定は履歴の読み取りに使う。`lo/store.ts:6892,6940,7037,7784`、`lo/workflow-store.ts:63,137,413,425`、`lo/goal-planning-store.ts:399,570`                                                                                                                                                                        |
| Task の再試行・取り下げ・置き換え | `retryTask`／`#retryTask` と追加回数・メモの書き込み、`previewWithdrawTask`／`withdrawTask`、`previewSupersedeTask`／`supersedeTask`、`draftTaskSupersede` と確認・差分・矛盾検査、旧 Task の `setTaskIntegrationPolicy`。`lo/store.ts:6424,8469,8541,8627,8683,8703,8779,8909,8931,8998,9124,9334`、`lo/supersede-contradictions.ts:44`                                                                                                           | 再試行履歴、取り下げ・後継 Task 参照、メモの再検査。v2 の `task.review` の `withdraw`／`revise`、`task-resume`、Conductor の回復は現行の権限と段階で扱う。`lo/store.ts:3890,3960,8609,9392`、`lo/operator-api.ts:1429`、`lo/operator-read.ts:3687,3932`                                                                                                                                                                                           |
| Task 実行・統合・ホスト検査       | `TaskFlow`、`createTaskExecutor().open`、`resumeHostChecks` の旧提案経路、`runTask`、`integrateApprovedProposal` と旧 Goal ref の照合。Store の `proposeIntegration`・`nextApprovedIntegration`・旧統合状態更新、`proposeHostCheck`・`beginHostCheck`・`finishHostChecks` の旧提案経路。`lo/tasks.ts:286,333,2269,2346,3105,3422,3771`、`lo/store.ts:9643,9979,10230,10933,11158,11461,11699,11867`                                                | `openV2`、共通の Actor 実行・候補・Git・環境・資格情報検査、v2 ホスト検査と共有の排他・改ざん・中断回復。旧検査による未解除の停止も回復手順で扱う。`ReviewedIntegration` は v2 の候補作成や Task レビューにも使う。`lo/tasks.ts:892,1240,2188,2793`、`lo/store.ts:10323,10422,10675,10709,10762,15825`、`src/reviewed-integration.ts:1590,2761`                                                                                                   |
| Goal ブランチと Goal PR           | `previewGoalBranchExport`、`previewGoalBaseUpdate`、旧 `previewGoalDiscard` と Store の適用・監査書き込み。`GoalPublisher` の push、PR 作成・再送、マージ、閉鎖、閉鎖後の破棄、照合と Goal 完了。旧 Goal の自動マージ設定と保護パスによる解除。`lo/tasks.ts:642,696,754`、`src/publish/goals.ts:184,352,445,683,841,974,1137,1466,2028,2138,2304`、`lo/store.ts:12123,12175,13070,13179,13202,13328,13470,13621,13753,14878,14984,15204,15341`     | `TaskPublisher` が `goals.ts` から取る `lockPublisher` は共有の置き場に移し、同じロック範囲・排他を保つ。GitHub アダプター、Task PR の照合・監査・Git 操作、v2 の Goal 破棄・自動マージ、旧 Goal PR の履歴投影に必要な型と読取部分を残す。`src/publish/goals.ts:322`、`src/publish/tasks.ts:101,383,523`、`src/publish/github-gh.ts:312`、`src/publish/journal.ts:61,77,99`、`src/publish/protocol.ts:22,67,100`、`lo/store.ts:13255,15093,15179` |
| Scope growth・委任                | `policy scope-growth`、`--binds-scope-growth`、`policy.getScopeGrowth`／`policy.setScopeGrowth`、project/Goal の `scopeGrowth` と委任の `bindsScopeGrowth` のうち旧自動付与専用の部分。旧統合承認での付与や旧 `taskEnvironmentPlan` の呼び出しも追う。`lo/cli.ts:194,519,582,1483`、`lo/operator-api.ts:2078,2092,2100`、`lo/delegation.ts:69,101`、`lo/store.ts:6053,6185,6222,6380,6612,9467`、`lo/task-environment.ts:597,736`                  | v2 は `off` を読んで保留するので、設定・操作面を含めその挙動を温存。旧付与だけに使う結び付きを廃止候補とする。パス衝突・型変化・資格情報・保護パスの検査、Goal/Task 登録の委任、履歴のスコープ表示も維持。`lo/store.ts:4242,4265,6618`、`lo/scope-growth-settings.ts:6`、`lo/scope-growth.ts:47,78,103,142,197`、`src/reviewed-integration.ts:1693,1803`、`web/scope-grants.ts:5`                                                                 |
| 読み取りと集計                    | `operatorGoalTurn`／`goalNextAction` の旧分割・旧統合承認・Goal PR 待ち・exportable、`goalPublishPreview` と旧 Task の操作可否、`operatorProblemRows` と `projectInbox` の旧操作案内。`operator-now` と stall の旧段階・監査から現在の作業や滞留を作る分岐。`lo/operator-read.ts:1320,1360,1567,1596,1698,1955,2284,2356,3147`、`lo/inbox.ts:313`、`lo/operator-now.ts:40,120`、`lo/stall-detection.ts:34,97,221`、`lo/store.ts:17441,17523,17638` | Goal/Task 詳細・タイムライン、障害の本文と由来・既存の出力上限とスクリーニング、監査 export と解析、v2 の Now・問題・判断数。旧レコードは元のステータスと履歴の表示を両立し、作業中の集計から外す。`lo/operator-read.ts:2757,3620,3687,3764,3932`、`lo/export.ts:174,531`                                                                                                                                                                         |

ADR 0006 が廃止候補に挙げる `importGoalBase` と `pinnedDiff` は、現在は v2 の候補準備と
公開も呼ぶ。旧 Goal ブランチの生成・更新・書き出しと、旧 Reviewer へ差分を渡す経路を
外し、共有のコミット取り込み・固定差分は残す。旧 `TaskContent.dependsOn` は旧 Task の
レディネスと一括分割の経路から外しても、保存済みの内容・digest を読める形を維持する。
`GoalContent.dependsOn` は v2 の Goal 間依存に使う。`lo/tasks.ts:547,844,2156,2175,2265`、
`src/publish/tasks.ts:236`、`lo/model.ts:67,97,285,800,868`、`lo/runner.ts:2645`、
`lo/store.ts:7856`。

### API・CLI・画面と案内

| 入口                         | 廃止候補と根拠                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 残す経路                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Operator API                 | `operatorAction` の `task.retry`、`task.withdrawPreview`、`task.withdraw`、`task.supersedePreview`、`task.supersede`、`goal.retryDecomposition`、`goal.export`、`goal.updateBase`。`goal.discard` の旧 head／closed PR／no-PR の束縛。`goalPublishAction` の `goal.publish`、`goal.merge`、`goal.closePr`、`goal.closePrAndDiscard`、`goal.completeAfterMerge` と `goal.setAutoMerge` の旧分岐。`task.setIntegrationPolicy`、`concierge.stopActions`、`concierge.actions` の旧権限と操作一覧も対象。型、検証、dev-bridge 許可リスト、通知と監査の dispatch を揃える。`lo/operator-api.ts:428,520,809,1008,1043,1494,1867,1905,2221,2462,2497,2799`、`lo/dev-bridge.ts:95,121,142,155,482`、`web/protocol.ts:436,476,648,694,1975` | v2 `goal.discard`、`goal.releaseDependency`、revision に結び付く `goal.setAutoMerge`、`task.answerQuestion`／`task.answerHostCheck`／`task.review`／`task.merge`、`goal.clearBoundaryHold`、v2 の活動記録。`proposal.*` は現役の Goal 提案と旧履歴でも使うので、旧 Task・Integration・host-check 提案への回答を閉じる。`lo/operator-api.ts:1149,1234,1392,1429,1869,2196,2462,2674`、`lo/store.ts:13157,13255`                             |
| Host API と Concierge の道具 | `v1OnlyTools` の `draft_task`、`draft_supersede`、`wait_execution` と `actionTools` の `retry_task`、`preview_withdraw_task`、`withdraw_task`、`confirm_supersede`。`request_planner` の `task-decomposition`／`replanning` も対象。`request_planner` は一律に v2 で隠されておらず、起動方法によって `requester` があるため `goal-design` は利用を確認するまで残す。列挙、直接呼び出し、引数スキーマ、wait の接続状態、監査への引数投影・拒否コードを追う。`lo/host-api.ts:119,594,605,626,653,707,719,1030,1090,1513,1528,1559,1583,1767,2230,2491,2743`、`lo/concierge.ts:1814`、`lo/runner.ts:864`                                                                                                                             | `draft_goal`、`status`、`list_goals`、`get_goal`、`get_task_failure`、`get_execution`、`get_inbox`、指示層、メモ、許可済みの調査。認証されたセッション、ホストによる道具の認可、結果のスクリーニング、認可・結果の監査を維持。`lo/host-api.ts:553,572,590,601,784,1505,1521,2254,2334,2362`                                                                                                                                                |
| Concierge の文面・監視       | `conciergeCommand` の旧 Task 分割・置き換え・回復・Monitor のガイドと v1 用の起動メッセージ。`concierge.actions: ["recovery"]` の権限付与・停止・再付与、`taskFailureSignal` の認証・消費・再送。`lo/concierge-command.ts:45,49,53,73,239`、`lo/concierge.ts:1028,1730,1860`、`lo/concierge-actions.ts:8,16,99`、`lo/store.ts:12233,12304,12371,12403,12688,12970,12997`、`lo/host-api.ts:472`、`lo/concierge-events.ts:87`、`lo/concierge-recycle.ts:398,463,490,601`                                                                                                                                                                                                                                                            | v2 の会話ガイド、メモの handoff と lifecycle signal、未送信入力・自動再起動・画面への引き継ぎは維持。Monitor 廃止時は `lo-watch` 専用の VM ポリシー・マウント・自検査も外し、secret-file の運搬・隔離の検査を残す。`lo/concierge-command.ts:77,237`、`src/concierge-events-guest.ts:1,32`、`lo/claude-policy.ts:82,150`、`src/microsandbox.ts:548`、`src/concierge-self-test-guest.ts:148,192,261`、`lo/concierge-secret-test.ts:367,1451` |
| CLI とヘルプ                 | `retry-task`、`update-goal-base`、`export-goal-branch`、`publish-goal`、`merge-goal`、`close-goal-pr`、`complete-goal`。`discard-goal` と `set-auto-merge` の旧 Goal 分岐、旧スコープ付与の引数、旧承認・統合専用のエラーと次の操作。usage・引数解析・実行・TTY 確認・`--db` 経路・ヘルプを揃える。`lo/cli.ts:162,194,403,435,519,687,707,755,812,826,839,869,1057,1557,1773,1820,1984`、`src/onboarding/help.ts:153,208,244,374,384,389,400,405,410,415,420,425`                                                                                                                                                                                                                                                                 | `status`、`show`、`show-execution`、`events`、`inbox`、`watch`、`analyze`、Goal 提案への `approve`／`reject`、v2 `task-review`／`task-merge`／`task-resume`／`task-answer`・`discard-goal`・`set-auto-merge`。`reconcile` の v2 Check、セッション、ホスト検査、Goal 破棄の回復は残し、旧 Goal ref で統合結果を判定する部分を分ける。`lo/cli.ts:169,707,839,905,1085,1341`、`lo/store.ts:15825`                                             |
| Workplace                    | Task の「やり直す」（メモ・上限超過・コマンドコピー含む）、「取り下げ」、「置き換え」（比較、Concierge への下書き依頼、確認）。Goal の「Concierge に Task 分割を頼む」や分割の再試行、旧ブランチの書き出し・基点更新、Goal PR の公開・再送・マージ・閉鎖・完了、旧破棄の確認。「Concierge に任せる操作」の旧権限表示・操作一覧・停止ボタン、作業状態の Monitor／失敗通知の文面。`web/panel.ts:4929,6666,6825,10216,10727,11028,11060,11113,11204,11313,11705,11968,12227,12725,12919,13412,13785,13901,14244,16582`、`web/protocol.ts:3115`、`web/concierge-actions-panel.ts:126,192`、`lo/operator-attention.ts:1042,1068`                                                                                                       | v2 のレビュー・修正依頼・取り下げ、再開、ホスト検査、Goal 破棄、Task PR、依存関係の解除、判断待ちの説明依頼。旧 Task の後継へのリンクは履歴として表示。Goal 一覧・Goal 詳細・Task 詳細・問題・判断一覧に同じ操作可否を適用する。`v2TaskOperatorView` が欠けても v2 Task に旧操作を出さないよう、Goal の永続 stamp を判定に使う。`web/panel.ts:2996,5189,5220,8457,8972,11158,11247,14656,16455`、`lo/operator-read.ts:1955,2356,3147`      |
| 設定                         | `workflow` は private `local.json` のみで `"v1"` と `"v2"` を受け、未指定時は起動側が v1 を選ぶ。`concierge.actions` は旧権限、`publish.autoMerge` は旧 Goal PR の初期値。型・検証・マージ・設定元の表示と `doctor` の v2 条件も追う。`src/config/layers.ts:190,844,871,1032,1067,1336,1740,1764`、`src/onboarding/prerequisites.ts:945`、`lo/store.ts:7775`                                                                                                                                                                                                                                                                                                                                                                      | `publish.enabled` の private opt-in、公開先とマージ方式、`review.autoMerge`、`concierge.idleMinutes`、Checks、verification、`recovery`、pacing、stall、ホスト検査。`version: 1` は設定形式の版。`src/config/layers.ts:813,880,956,1344,1350,1364,1752,1768`、`src/publish/tasks.ts:296`                                                                                                                                                    |

`concierge-refusals.ts` の拒否理由は、旧ドラフトのフォームを削除しても過去の監査
と出力の分類に使う。`lo/concierge-refusals.ts:1,17`、`lo/export.ts:351`。

`legacyDecisionOptions` の旧形式の質問、v2 の `legacyStageRun` と `legacyVerification`、
監査 export スキーマの `v1`、状態ディレクトリ移行、M シリーズの Coordinator とモデル
アダプターは別の互換性を持つ。`web/decision-card.ts:705`、`lo/conductor-runtime.ts:1531,2219`、
`src/audit-export.ts:19`、`src/config/migrate.ts:230`、
`docs/local-orchestrator/adr-0006-five-stage-workflow.md:449`。

## 既存データと設定の扱い

| 案                                   | 扱いと費用                                                                                                                                                                                                                                                                   |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **同じ DB で履歴を読む（推奨）**     | 明示 v1 と stamp がない旧 Goal を履歴として識別する。既存の Goal・Task ID、短縮参照、status、実行・承認・退役・PR の証拠をそのまま読める。古い記録を表示する読み取りコードと、現役の仕事から除外する条件が要る。作業ツリー・private Git ref・DB を掃除する処理は追加しない。 |
| 旧 DB を退避し新しい DB で起動       | ランタイムの問い合わせは単純になる。v2 と同じ DB に混在する場合は現役の v2 まで移す必要がある。短縮参照、Goal の依存、監査と Git の対応を保持する費用が大きい。別途バックアップや閲覧用コピーには使える。                                                                    |
| 旧 Goal／Task を v2 に変換           | ID を維持できる可能性はあるが、Goal PR と Task PR、統合承認と v2 の Check／レビュー・候補束縛は対応しない。自動変換すると承認済みに見えたり、統合済みの差分を再公開したりする危険がある。残作業は新規 v2 Goal に記述し、元の Goal 参照と実際に統合済みの作業を明記する。     |
| 旧データがあれば対象全体の起動を拒否 | 短期の切替に使えるが、完了済みの履歴があるだけで現役の v2 も止まる。拒否する条件は明示 v1 設定と、影響が未確定の旧操作に絞る。                                                                                                                                               |

`goal_workflows` は追加専用で、行がない Goal は `goalWorkflow` が v1 と解釈する。
新規 Goal には必ず v2 を記録し、既存行から v2 の `task_stages`、承認、PR を合成しない。
`events`、`goal_publish_audit`、ホスト監査・エクスポート済みの証拠を再採番・書換え・削除
しない。旧形式を読むときも通常のスクリーニングと範囲制限を通す。DB の版上げや旧テーブルの
物理削除は初回の廃止に含めず、既存のマイグレーションと fixture を維持する。
`lo/workflow-store.ts:137,413,425`、`lo/store.ts:1403,1454,2271,2471,2564,2594,2698,13585`、
`lo/operator-api.ts:428`、`lo/export.ts:174,531`。

1. 切替前に旧プロセスを停止し、プロジェクト単位で `state.db`（SQLite の確定済み内容を
   含む整合したコピー）、private `repository.git` と必要な監査出力、非公開設定を退避する。
   保存先は既存のホスト側の保護範囲とする。対象ごとに旧 Goal・未完了 Task・保留提案の
   件数、v2 からの Goal 依存、未確定の統合・ホスト検査、Goal PR と remote auto-merge の
   状態を確認する。公開の照合は人が許可したホストで行う。
2. 開いた旧 Goal PR、remote auto-merge が有効または不明な PR、`pendingMutation` や
   `closeDiscard`、統合の結果不明、実行中・未解除の旧ホスト検査があれば、該当対象の
   スケジューラー／Publisher の起動を止め、固定した理由と旧 Goal／Task の参照を示す。
   運用者が現行版の監査付きの照合や通常の PR 操作で決着を確かめる。旧 Publisher を
   外した時点で GitHub 上の auto-merge が解除されることはない。新版の起動処理に PR の
   マージ・閉鎖・ブランチ削除や、未確認のホスト検査のクリアを組み込まない。
   起動が止まっている間は `doctor --workflow-v1`、`show`、`events` で診断と履歴を読み、
   `config edit --project <name>` で設定を修正できる。旧操作の照合・回復は切替前の版で済ませる。
   `src/publish/goals.ts:445,620,953,2028,2138`、`src/publish/journal.ts:61`、
   `lo/store.ts:10675,10709,15806`。
3. 停止済みの旧 Goal は未完了でも「v1 の履歴」として表示する。永続ステータスと関連は
   元の値を履歴に表示する。旧 Goal に属する pending
   proposal、Task、execution は新ランタイムで claim せず、判断数・Now・滞留検出から
   除外する。履歴の直接参照と export は可能にし、古いクライアントによる変更は失敗を返す。
   v2 が依存する旧 Goal が `done` なら既存の充足判定を維持し、それ以外は未充足と明示する。
   旧 Goal の承認を移さず、現役の依存 Goal で既存の `goal.releaseDependency` が適用できる
   場合はその操作を使う。`lo/store.ts:1444,6892,6940,17441`。
4. 旧 `workflow-v1-configured` 保留が現役 v2 Task に残る場合は参照を示し、通常の回復経路で
   現在の設定・承認・候補を再検査して解決する。必要な解除処理は新しい監査を伴う遷移に
   する。履歴の hold 理由は保存する。`lo/store.ts:3146,3960,4066`。

### 切替前の診断と照合

1. 各プロジェクトの旧ランチャーと処理の停止を確認し、`state.db` の整合したコピー、
   private `repository.git`、必要な監査出力と非公開設定を保護された場所に退避する。
   稼働中の SQLite に `-wal` があるときは、`state.db` 単体のファイルコピーで済ませない。
2. 同じ登録情報で `agent-bootstrap doctor --workflow-v1` を実行する。
   `--json` を付けると、全登録プロジェクトの参照付きの明細が得られる。
   `read` は読み取り完了、`no-database` は DB なし、`read-failed` は診断不能を示す。
   診断不能が一つでもあれば終了コードは `1`。書き込み側を閉じ、確定済みの状態を
   読めることを確認してから再診断する。終了コード `0` は読み取りが完了したことを示す。
3. `history` には明示 v1 と stamp なしの Goal、および所属する Task・提案・Goal PR が
   保存時の状態で並ぶ。`counts` の未完了 Task には失敗を含む。未登録で所属 Goal が
   決まらない申請は `unassignedPendingGoals` に数える。`v2LegacyRecords` は v2 Goal に
   残った統合提案・旧 Goal 公開記録・PR・旧自動マージ設定を示す。同じ PR の複数の観測は
   一件とし、PR ごとの最後の観測を表示する。Workplace の集計と旧操作は切替まで利用できる。
   Workplace の問題一覧にも、該当の v2 Goal ごとに参照と「v2 の Goal に旧い提案・PR の記録が残っている」が出る。
   記録の内訳は診断の JSON で照合する。
4. `sideEffects` の Goal／Task 参照を `agent-bootstrap --target <path> show <ref>` で開く。
   `agent-bootstrap --target <path> events --subject <ref>` と保存した監査で、
   状態、承認、実行、旧公開の順を確かめる。一つの PR が開いていて
   自動マージも有効であれば、要照合は二件になる。最後の観測が `merged` または
   `closed` なら、自動マージは発火せず merge queue も処理を進められないため、
   その設定やキューの記録で起動を止めない。人が `closed` の PR を reopen しても、
   その観測がローカルに記録されていなければ起動時には検出しない。
   Goal が `done` または `cancelled` で、
   記録されている PR がすべて同じく決着済み（または PR の記録がない）なら、
   公開フェーズが `complete` に達していなくても、それだけで起動を止めない。
   開いている PR、状態不明の PR、保留中の公開操作、閉鎖後の破棄、結果不明の PR 操作、
   結果の記録がないマージ・閉鎖の承認は、引き続き起動を止める。
   統合の結果不明は、承認に結び付いた base と
   candidate を private Goal ref の実際の head と照合する。ホスト検査が走行中・中断・
   tamper・host fault の場合は、実行の停止と検査・監査の記録を現行版の回復手順で確認する。
   結果のない書き出し・基点更新・破棄の承認も、対応する ref と状態に照らして結果を確かめる。
5. Goal PR は許可済みのホストで、監査に残るリポジトリ、PR 番号、head/base を GitHub の
   現状と照合する。PR の開閉・マージ、自動マージ、merge queue、push／PR 作成／閉鎖後の
   破棄の各途中段階を確認する。記録が `off` や閉鎖済みでも、最後のローカル観測から変化し得る。
   結果の分からない操作は、旧版が動いているうちに監査付きの照合・回復経路で解決し、
   再送する前に結果を確認する。切替後の版では旧操作による照合・回復が拒否される。
   起動時の判定と診断はローカルの記録を読み取る。
6. `issues` の未充足依存と、取り消し済み Goal でマージが観測された PR を照合する。完了済みの旧 Goal と既に解除した依存は充足済み。
   `workflow-v1-configured` 保留や Goal stamp とステージの不整合は Task 詳細を確認する。
   実際の残作業があれば旧 Goal の参照と統合済みの作業を記録し、新しい v2 Goal として登録する。
   残っている副作用が解決したら、停止状態で再診断して切替前の照合結果を保存する。

診断の明細は参照、保存時の状態、件数に限る。本文は `show` など既存のスクリーニングを
通る閲覧経路で確認する。SQLite は読み取り専用で開く。既存の private 設定の `workflow`、
`concierge.actions`、`publish.autoMerge` の切替時の扱いは次節を参照する。

### 設定の互換期間

| 入力                                                        | v2 一本化時の扱い                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflow` なし                                             | 実行は v2。起動前に現在の v2 の前提を同じ強さで確認する。`publish.enabled` を書き足したり opt-in したりせず、設定不足の場合はキーと修正手順を示す。                                                                                                                                                                                                                                      |
| private `local.json` の `"workflow": "v2"`                  | 当面は互換入力として受け付ける。新規の例では省略し、設定元には互換入力であることが分かるようにする。撤去時期は利用を確認してから決める。                                                                                                                                                                                                                                                 |
| private `local.json` の `"workflow": "v1"`                  | 実行・変更を開始する前に固定コード（案 `workflow-v1-removed`）と対象名・設定箇所を返す。履歴と旧副作用を確認してから `agent-bootstrap config edit --project <name>` で `workflow` を外すか `"v2"` に直す手順を示す。設定の編集、`doctor`、監査の読み取りが同じ検証で一律に詰まらないようにする。実行可否の検査を共通化し、CLI の `--db` と別の起動入口からも旧実行へ戻れないようにする。 |
| `workflow` の未知の値、ユーザー層・プロジェクト宣言での指定 | 既存どおり設定誤りとして扱う。`"v2"` の互換入力で許可する層を広げない。                                                                                                                                                                                                                                                                                                                  |
| `concierge.actions`、`publish.autoMerge`                    | 互換期間は既存の型と層を検証し、効かない旧項目として修正箇所を案内する。旧権限の監査を再適用せず、旧自動マージ設定を `review.autoMerge` や v2 Goal の設定に引き継がない。実行・書き込みを担うコードを外したあと、互換入力の受け付けを廃止できる。                                                                                                                                        |

診断では旧 Goal／Task の参照や件数と設定キーを出す。設定の本文、モデルの出力、認証情報
は従来の読み取り・スクリーニングの経路で扱う。起動時の検査で拒否しても、監査を読む
経路や設定を直す経路は確保する。`src/config/layers.ts:844,871,1336,1740,1764`、
`src/onboarding/prerequisites.ts:945`、`src/publish/tasks.ts:296`。

## テストの振り分け

行番号はケースまたは fixture の起点。v1 が既定の fixture には共有機能の試験も含まれる。
混在ファイルでは、下表の v1 操作を直接成立させるケースと、同じ fixture 上で共有の
契約を調べるケースを分けて扱う。

| 転用先          | v1 専用のケースと混在ファイルでの扱い                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 消す            | `test/local-orchestrator-supersede-contradictions.test.ts:5` の旧置き換え特有の矛盾検出。`test/local-orchestrator-task-supersede.test.ts:267,489,730,774,989,1017,1069,1460,1715` の旧置き換え／取り下げの確認・scope 追加・ドラフト・競合。`test/local-orchestrator-concierge-actions.test.ts:227,285,327,447,476,528,624,739,883,1021,1205,1251,1316,1467,1686,2063,2099,2213,2249,2303,2359,2424,2465,2566` の旧 grant・停止・Task 回復・Monitor と `test/local-orchestrator-concierge.test.ts:468` の Monitor 専用の起動確認、`test/concierge-events.test.ts:34,86,141` のイベント配信。`test/concierge-secret-test.test.ts:121,334` と `test/microsandbox.test.ts:3041,3119` は旧マウントと watcher の検査だけ外し、秘密の隔離・起動引数の検査を残す。否認・表示・監査に関する残すケースは下の行に挙げる。 |
| 消す            | `test/local-orchestrator-tasks.test.ts:1208,1469,1805,9852,9998,10269,12655,13118,13356,13819,14680,14919,15191,15500,15636,15989,16292,16655,17545,17637` を含む旧 Goal 基点更新・export・GoalPublisher・Goal PR の閉鎖／破棄・旧自動マージの各ケース。`test/local-orchestrator-store.test.ts:2380,2531,2582,2599`、`test/local-orchestrator-cli.test.ts:122,1540` の旧 Goal 破棄・旧分割再試行・`retry-task`。`test/conductor-store.test.ts:459,479,655,838` の切り戻し起動・旧 Publisher と旧 API の拒否は、切替後の履歴・直接呼び出しの拒否に置き換える。                                                                                                                                                                                                                                                   |
| 消す            | `test/local-orchestrator-runner.test.ts:92,285,354,516,652,739,838,904,1456,1557,1663,2144,2265,3645,3935` の旧 queue・Planner 分割と登録・旧統合承認固有の処理。`test/local-orchestrator-refs-activity.test.ts:204,266,301` の旧分割が作る手番。現役の Goal 承認、Planner 入力・出力の検査、Actor の隔離と監査は v2 ケースに移す。                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 消す            | `test/local-orchestrator-host-api.test.ts:798,1230,1356,1394,2171,2289,2321,2660,2704,2724,2801,3561` の v1 専用ツールの成功・入力・待機・失敗シグナル分岐。`test/operator-ui-decision.test.ts:1759,1813,1875,1899,5721,5795,6473,6752,7173,8514,8764,9160,9530,9624,10817`、`test/operator-ui-protocol.test.ts:245,1003,1464` の旧ボタン・依頼文・RPC 確認。旧失敗から再試行や置き換えを勧める `test/local-orchestrator-inbox.test.ts:133` と、旧 PR 状態・旧操作可否の `test/local-orchestrator-operator-read.test.ts:72,2490` も同様。                                                                                                                                                                                                                                                                       |
| v2 に書き換える | `test/config-layers.test.ts:1910,1957,2109,2173` と `test/local-orchestrator-concierge.test.ts:256,2753,3101` の設定／起動の v1 側を、未指定・明示 v2・明示 v1 拒否・実行と診断の区別・誤設定で副作用なしの試験に更新。v2 での grading inputs 検査と verification・Checks の読直しを残す。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| v2 に書き換える | `test/local-orchestrator-concierge-actions.test.ts:1369,1389`、`test/local-orchestrator-host-api.test.ts:238,1010,2631,3018` の混在ケース。過去の grant があっても旧ツールは一覧にも直接呼び出しにも出ず、v2 の `draft_goal`・`get_execution`・`get_inbox` と監査失敗時の停止は確認できるようにする。`test/local-orchestrator-runner.test.ts:675,1689`、`test/local-orchestrator-store.test.ts:1455,1533,1596`、`test/local-orchestrator-host-api.test.ts:2359` の共有部分を v2 Goal の登録・計画・依存・入力検査で確認する。                                                                                                                                                                                                                                                                                   |
| v2 に書き換える | `test/local-orchestrator-tasks.test.ts:3257,7705,8413,9449,9811,10484,17151,17545,17719,17983,18144,18307` のうち共有する安全性の主張を、v2 の候補・Check／ホスト検査・Task PR に移す。主張ごとに `test/conductor-runtime.test.ts`、`test/v2-host-check-store.test.ts`、`test/task-publish.test.ts` の既存試験と突き合わせ、欠けている競合、監査失敗、資格情報遮断、保護パスを補う。`test/local-orchestrator-cli.test.ts:706,1405`、`test/local-orchestrator-operator-api.test.ts:936` は scope growth の `off` と v2 の回復の契約を維持し、旧付与専用の検査だけ外す。                                                                                                                                                                                                                                          |
| v2 に書き換える | Goal・Task のメニューと手番の混在ケース `test/operator-ui-decision.test.ts:410,572,3575,4002,8241,8556,8853` と `test/local-orchestrator-inbox.test.ts:171`。v2 の Task ビューが欠けた場合も旧操作が出ず、通常の v2 では再開・修正依頼・取り下げが出ることを、Goal 詳細・Task 詳細・問題一覧で確認する。旧後継リンクは履歴ケースに移す。                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 残す            | 旧 DB／混在 DB とその閲覧。`test/local-orchestrator-tasks.test.ts:3911`、`test/goal-planning.test.ts:525,4242,4458`、`test/conductor-store.test.ts:173,198,492`、`test/local-orchestrator-store.test.ts:2895,5424,5783`、`test/fixtures/goal-planning-v26.sqlite.gz`。旧実行を fixture 内で起動する箇所は保存済み状態から始める形に替え、stamp がない旧 Goal・明示 v1・v2 の混在、既存監査の一致、現役集計からの除外を確認する。`test/local-orchestrator-host-api.test.ts:1170` の旧 Goal 読取も履歴として維持する。                                                                                                                                                                                                                                                                                            |
| 残す            | 過去の記録の表示・スクリーニング。`test/local-orchestrator-task-supersede.test.ts:204` の履歴の `supersedes` デコードを残す。`test/local-orchestrator-task-timeline.test.ts:79,234,319`、`test/local-orchestrator-goal-timeline.test.ts:200,583`、`test/local-orchestrator-operator-read.test.ts:1324,1721`、`test/local-orchestrator-cli.test.ts:1677` は旧記録が読めることを fixture で確認する。監査形式の v1 を扱う `test/audit-v4.test.ts:127` と `test/audit-v5.test.ts:399` は独立して残す。                                                                                                                                                                                                                                                                                                             |
| 残す            | v2 の `test/conductor-store.test.ts:173`、`test/conductor-runtime.test.ts:771,2420`、`test/task-publish.test.ts:749,4662,6515,7991`、`test/operator-ui-decision.test.ts:6348,11916`。共有の `test/goal-publish-adapter.test.ts:137,209,355,415,789,830,863` はファイル名に反して Task PR からも使う GitHub の境界を検証する。`test/local-orchestrator-scope-directories.test.ts:16`、`test/reviewed-integration.test.ts:963` のような汎用の検査や出力形式の旧版の試験も残す。                                                                                                                                                                                                                                                                                                                                   |

後続 PR の横断確認には、書込み前に監査を失敗させたケース、旧 PR の結果不明とリモート
auto-merge の残存、旧ホスト検査が未解除のケースを含める。ローカル fixture で旧処理の
再送・claim・誤表示がなく、同居する v2 の計画・Check・Task PR・回復が成立することを
確かめる。旧監査は行内容と並びを比較する。

## PR の順序と依存

各 PR は単独でテストが通る状態にする。差分規模はソース・試験・関連する案内を合わせた
概算で、重なりのある区画は前の PR で切り出してから見積もり直す。境界に触れる PR は
`publish: pr` とし、[CONTRIBUTING.md](../../CONTRIBUTING.md) の独立したセキュリティ
レビューを受ける。

| 順序                                      | 差分の見込み                                                                                                                                                                                                                                                                     | 依存                                                                                                  | 信頼境界と publish                                                                                                                                                                                         |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. v2 の画面から旧操作を除く              | 数ファイルから 10 ファイル程度。v2 stamp を使って read model が旧操作可否を返さないよう統一し、表示・ボタン・案内を直す。混在 fixture と G26-1 相当の回帰を追加する。                                                                                                            | なし。旧 v1 の実行・API がまだある段階で出せる。                                                      | ホストの read model・Operator API 応答とスクリーニングを含むため `publish: pr`。Coordinator・認証・モデルアダプターの契約は維持。                                                                          |
| 2. 切替前の診断と履歴の読み取り           | 約 5〜12 ファイル。無変更の事前診断、旧データを履歴に分類する投影とカウンター、混在 DB fixture、実際の状態を人が照合する手順。                                                                                                                                                   | 1。現行版で旧リモート操作を解決する経路が使えるうちに出し、対象ごとの診断を行う。                     | DB と監査の読み取り、ホストの診断と本文のスクリーニングに触れるため `publish: pr`。                                                                                                                        |
| 3. v2 に切り替え、旧副作用を閉じる        | 約 10〜20 ファイル。設定、起動、`doctor`、CLI／`--db`、socket／dev-bridge の dispatch。両 Publisher／旧 drain から旧実行へ行く経路、旧提案への回答、既存の grant による実行を同時に閉じる。実装を消す前に、旧クライアントからの呼び出しと結果不明時の停止を fixture で確かめる。 | 2。対象ごとの旧副作用の照合後。PR 3 以降は旧 Goal 履歴がある v2 の定常運用を前提にできる。            | ホストが行う起動・認可・処理の有無、監査に触れるため `publish: pr`。v2 の資格情報・外部公開の opt-in を維持。                                                                                              |
| 4. 旧操作と Concierge の委任を削除        | 約 15〜25 ファイル。旧 Task 操作、RPC と検証、CLI、Concierge 側の旧道具・prompt、grant と failure signal、lo-watch の VM 配線と専用試験。履歴 decoder と現役の v2 活動表示を先に分ける。                                                                                         | 3。旧外部操作の呼び出し元がなくなった後。VM 配線と secret-file 自検査の差分が大きければ別 PR にする。 | Concierge の host/guest、認証情報の運搬・隔離に隣接する経路、認可・監査、モデルへの案内に触れるため `publish: pr`。                                                                                        |
| 5. 旧 GoalPublisher を削除                | 約 10〜15 ファイル。`lockPublisher` の移設を先に行い、旧 Goal PR、旧 export・基点変更・破棄の実装と関連試験を外す。旧 PR の読み取りと TaskPublisher は維持する。                                                                                                                 | 3。型・API の共有箇所は 4 との順を合わせ、一方の PR で撤去する。                                      | ホストの Git/GitHub 操作、監査と公開の排他に触れるため `publish: pr`。                                                                                                                                     |
| 6. 旧 ActorRunner・Store・Task 実行を削除 | 約 12〜25 ファイル。旧実行・分割キュー、統合承認・旧ホスト検査、v1 登録・遷移と関連 fixture。旧ホスト検査の処理と Store の掃除をレビューできる単位に分割できる。                                                                                                                 | 4、5。共有の Goal 承認・Planner／Executor／Reviewer と `reconcile` の v2 経路を先に確認する。         | ホスト、監査、Actor のゲートとモデルへの入力・出力の処理に触れるため `publish: pr`。M シリーズの Coordinator やモデルアダプター本体に手を入れる必要が判明した場合は、その変更を別の `publish: pr` とする。 |
| 7. 案内と ADR の追補                      | 下表の Markdown。設定例、CLI/API の表、アーカイブの見方、残作業を新規 Goal に起こす手順を更新する。実行入口ごとのヘルプと手順の変更は対応する PR で先に反映し、ここで横断確認する。                                                                                              | 3〜6 の仕様確定。                                                                                     | 文書のみで実行境界の変更なし。通常の文書 PR。                                                                                                                                                              |

後続で VM の配線や secret-file 自検査を変えた場合は、許可を得たホストでその変更に
対応する既存の実機検査を行う。Workplace の各変更は light／dark と 390px／1440px で
メニュー・履歴・v2 の操作を確認する。公開やローカル Git の挙動はまず fake provider と
fixture で検証する。

## 危険と戻し方

PR 4（#310）では Concierge の起動プロンプトが常に v2 の文面になり、Concierge の封じ込めの
指紋が変わった。この版の Workplace を起動する前に、Concierge に secret-file を付けた各
target で `agent-bootstrap secrets test <VAR> --target <path>` をやり直す。

| 危険                                                        | 検出と対処                                                                                                                                                                                                                 |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v1 の残作業を v2 として再開、または旧ジョブが稼働し続ける   | stamp なしを含む旧 Goal と pending proposal を混在 fixture に入れ、同じ DB に対する起動・CLI・API の全入口を確認する。切替前に旧ランチャーと実行が終わったことを確認する。復旧でもランチャーを二重起動しない。             |
| 旧 remote auto-merge が発火、または結果不明の副作用を再送   | 停止前に監査とリモートを照合し、既存の operator 操作で処理する。切替失敗時は両 Publisher を止めたまま対象・ブランチ・PR・head/base と意図を照合してから再開する。バイナリや DB を戻しても、remote の効果は取り消されない。 |
| 旧ホスト検査の tamper・中断を無視、または v2 の保護を弱める | 中断・tamper・audit failure と並行操作の試験を残す。証拠が揃うまで既存の回復・解除の順序を維持し、v2 の認可、Check と候補の束縛に従う。                                                                                    |
| v2 Goal の依存、判断待ち、停止中の Task が画面から消える    | 旧 Goal だけを現在の集計から外し、v2 からの未充足依存は参照付きで表示する。Goal stamp と v2 Task ビューが不整合なら v2 の状態を診断できる形で出す。表示の問題には対応 PR の revert を優先し、監査・履歴を保持する。        |
| 旧監査が読めない、または差分に秘匿漏れが生じる              | 固定した混在 DB で旧タイムラインと export の比較を行い、同じスクリーニングの失敗ケースを維持する。必要なら履歴 reader を revert する。既存の監査を変換して辻褄を合わせる手順は設けない。                                   |

ロールバックはまず対象のランチャーを止め、影響 PR またはバイナリを直前の互換版に
戻す。`workflow` 省略を v1 と解釈する版に戻す場合は、起動前に private `local.json` に
明示 `"workflow": "v2"` を戻す。その版では v2 設定でも旧スケジューラーや Publisher が
旧 DB 行を拾うので、旧履歴がある対象では読み取りにとどめるか、先に旧作業・PR・
ホスト検査の整合を確認する。本切替後の書き込みがある DB をバックアップで上書き
すると新しい v2 の監査が失われる。退避コピーは別に開いて調査し、DB 自体の復元が
必要な場合は現用 DB・監査を先に保存し、private refs と remote の現状を照合したうえで
運用者が復元範囲を決める。

## 更新する文書

| 文書                                                                                                                                                                                                                                                                                  | 該当箇所と更新内容                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/local-orchestrator/README.md:23`、`docs/getting-started.md:124`、`README.md:43`                                                                                                                                                                                                 | 現行の起動例から workflow の選択を外す。v2 の起動前提、旧設定で止まった場合の参照先、Task PR 単位の手順を案内する。                                                                                                                                                 |
| `docs/local-orchestrator/running.md:116,302,484,608,917,1407,1550,1570,1612,1709,1787,1848,1888,1932,1962,2050,2071,2498,2525,2652,2665,2912,3020`                                                                                                                                    | 起動・回復・verification・scope growth の説明から旧実行手順を抜く。旧 retry／置き換え／Concierge 回復、旧 refs と道具の例、旧基点更新・Goal 破棄・export・Goal PR、旧 auto-merge を v2 の Task 操作・公開と履歴参照の手順にそろえる。旧保留理由は移行の説明に移す。 |
| `docs/agent-guide.md:195,270,295,323,415`、`docs/operator-ui/activity-api.md:112,176,205,233`                                                                                                                                                                                         | approve と export を結ぶ例、旧 Goal コマンド・Problem の retry 案内・RPC の旧確認 payload・状態フィールドを更新する。ショート ref、v2 の操作、履歴の読み取り・拒否コードを説明する。                                                                                |
| `docs/configuration/adr-0001-configuration-layers.md:201,215,237,300,319`、`docs/trust-model.md:20,24,62,98,106`                                                                                                                                                                      | 旧 workflow、旧 `publish.autoMerge` と `concierge.actions` の扱いを追補し、ADR 0004 の一時委任が終了したことを記す。v2 の自動マージ、ホスト検査、監査の境界を現行として読めるようにする。                                                                           |
| `docs/local-orchestrator/adr-0001-local-orchestrator.md:290,320`、`docs/local-orchestrator/adr-0002-task-scope-growth.md:121,138`、`docs/local-orchestrator/adr-0004-concierge-actions.md:26,121,155`、`docs/local-orchestrator/adr-0006-five-stage-workflow.md:413,449,832,897,1010` | ADR 本文の当時の決定・実装順は証拠として残す。廃止・有効な v2 の条件・引き続き使う共通部品を追補し、現行手順へリンクする。                                                                                                                                          |
| `docs/local-orchestrator/v2-actors-and-recovery.md:280,341`、`docs/host-checks/adr-0001-host-checks.md:329`、`docs/claude-code-auth.md:29`、`docs/secrets/adr-0001-secret-files.md:544,731`、`docs/operator-ui/workplace-screens.md:29,149`                                           | v2 を現行方式として表記する。ホスト検査の addendum と secret-file の案内は有効な手順を保ち、旧 Monitor を扱う節には廃止の追補を入れ、Workplace の Monitor 案内を外して履歴の扱いを追記する。                                                                        |
| `docs/local-orchestrator/release-notes.md:5`、`docs/local-orchestrator/stage2.md`、`docs/local-orchestrator/stage3.md`、`docs/local-orchestrator/stage23-live.md`、`docs/local-orchestrator/git-test-split-plan.md:139,163`                                                           | リリースノートには互換期間と旧環境の切替を追記。旧 Stage の実機記録・性能計測は当時の結果として残し、実行例のあるページには現行手順へのリンクを添える。旧テストの初回整理が他の計画と重なる場合は実施済み範囲だけ追補する。                                         |
