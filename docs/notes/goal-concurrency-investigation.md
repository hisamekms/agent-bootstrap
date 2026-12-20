# Workflow v2 で別の Goal の Planner が待つ理由

## 結論

`pacing.goalConcurrency` は、**各 Goal が同時に進められる Task の数**の上限である。
プロジェクトの設定値を各 Goal に共通で適用する。複数の Goal を並行させるための
設定は、実際に VM を必要とする段階については `vmJobs.slots` と資源予算が関係する。

同じプロジェクトで、先行 Goal の実行中に共有 VM 枠が空いていても、後続 Goal の
Planner が起動できないのは、**Goal をまたぐ並行に関するスケジューリングの不具合**
である。実行中の Task が Conductor の tick を占有し、次の tick でも実行可能な
Task が Planner より先に選ばれる。この二つで、実装・検査・AI レビューを終えて
`human-review` に入るまで Planner が始まらなかった観測を説明できる。
同じ tick の完了待ちは、別 Goal 間でも同じ Goal 内でも Task の VM 段階の並行を妨げる。

2026-12-19 の実機観測では、Workflow v2、`goalConcurrency: 2`、VM 2 枠で、
Goal X の Executor が `sleep 600` で作業中の 14:12:29Z に Goal Y を登録した。
X の Task は 14:23:14Z に `human-review` に入り、Y の Planner はその 3 秒後の
14:23:17Z に始まった。時刻は依頼にある観測値で、コードは `6c4634c` を調べた。
実機での各時点のリース、資源予算と独占待ちの状態は未確認である。

## 起動を遅らせるコード

1. **実行中の段階が tick を占有する。** プロジェクトのスケジューラーは
   `await current.tick()` で完了を待つ。Goal 承認で起床を通知しても、進行中の
   `drain` があると再実行の印を付けて戻り、次の drain は進行中のものが終了してから
   始まる。Conductor 自体も `#pending` がある間は同じ Promise を返す。
   Task の選択後は `await turn.start(...)` で段階を待ち、`implement`、`check`、
   `ai-review` はそれぞれの処理が終わるまで待つ。分割 Executor が tick を明け渡す
   のは枠を取得できず `turn.park()` したときで、共有枠を取って実行している間は
   tick が待ち続ける。空き枠があっても、この間は Y の起動枠を要求するところまで
   到達しない。
   [concierge.ts:1745–1759](../../src/local-orchestrator/concierge.ts#L1745-L1759)、
   [concierge.ts:1779–1818](../../src/local-orchestrator/concierge.ts#L1779-L1818)、
   [conductor-runtime.ts:388–419](../../src/local-orchestrator/conductor-runtime.ts#L388-L419)、
   [conductor-runtime.ts:493–498](../../src/local-orchestrator/conductor-runtime.ts#L493-L498)、
   [conductor-runtime.ts:710–733](../../src/local-orchestrator/conductor-runtime.ts#L710-L733)、
   [conductor-runtime.ts:1254–1299](../../src/local-orchestrator/conductor-runtime.ts#L1254-L1299)、
   [conductor-runtime.ts:1392–1408](../../src/local-orchestrator/conductor-runtime.ts#L1392-L1408)

2. **tick が空いても Task が先に選ばれる。** `#tickScheduledWork()` は
   `nextStartableV2Task()` または `nextRetryableV2Plan()` を先に試す。
   通常の Task 処理は `return transitioned || changed` で tick を終える。
   Planner の候補を探すのはそのループの後で、遷移や VM 枠の取得がなく、
   障害による停止がなく、新規起動が許され、Planner が設定済みの場合に限る。
   その段まで届いて初めて `nextGoalPlanningTurn()` と
   `tryVmJobSlot("base", true)` を呼ぶ。X が `implement → check → ai-review`
   と進む間、次の tick にも X の実行可能な段階がある。AI レビューが通ると
   `human-review` に遷移し、自動実行対象から外れるので、ほかに優先処理がなければ
   次の tick で Y の Planner を選べる。Check には別途、既存の独占リースの制約がある。
   [conductor-runtime.ts:649–658](../../src/local-orchestrator/conductor-runtime.ts#L649-L658)、
   [conductor-runtime.ts:739–785](../../src/local-orchestrator/conductor-runtime.ts#L739-L785)、
   [conductor.ts:85–95](../../src/local-orchestrator/conductor.ts#L85-L95)、
   [workflow-store.ts:71–74](../../src/local-orchestrator/workflow-store.ts#L71-L74)、
   [concierge.ts:1267–1282](../../src/local-orchestrator/concierge.ts#L1267-L1282)、
   [running.md:881–895](../local-orchestrator/running.md#L881-L895)

3. **Planner の候補判定は Goal ごとに行う。** `idleGoal` が調べる非終端 Task と
   保留中の Task 提案は、どちらも候補自身の Goal ID にひも付く。Y が承認済みで
   その条件を満たせば、X が実装中でも Y の `goal.registered` を起点に候補になれる。
   `nextGoalPlanningTurn()` ではホスト検査や依存による待ち、既処理のトリガー、
   境界での保留や再試行間隔などを確認する。起動まで進むと `planGoal()` は
   トリガーと Goal ノートの版を再確認して `goal.planner-authorized` を記録し、
   Runner は起動直前にも許可を照合する。X の `human-review` は Y の Planner の
   起動条件に含まれない。
   [goal-planning-store.ts:360–366](../../src/local-orchestrator/goal-planning-store.ts#L360-L366)、
   [goal-planning-store.ts:395–422](../../src/local-orchestrator/goal-planning-store.ts#L395-L422)、
   [store.ts:4506–4548](../../src/local-orchestrator/store.ts#L4506-L4548)、
   [goal-planning.ts:119–182](../../src/local-orchestrator/goal-planning.ts#L119-L182)、
   [runner.ts:1960–2018](../../src/local-orchestrator/runner.ts#L1960-L2018)

## 設定と設計の照合

- `goalConcurrency` は Store の `maxActiveTasksPerGoal` に渡る。Task の開始判定は
  同じ `goal_id` の Task を数える。Planner の指示と応答検証でも、その Goal の
  次の計画で提案できる Task 数の上限として使う。`pacing.resolved.goalActive` は、
  イベント対象の Goal に属する非終端 Task の数である。`human-review` も含むため、
  `goalActive: 1` と `goalConcurrency: 2` から、プロジェクトの稼働 Goal 数や
  VM の空きは分からない。
  [store.ts:726–733](../../src/local-orchestrator/store.ts#L726-L733)、
  [workflow-store.ts:2175–2209](../../src/local-orchestrator/workflow-store.ts#L2175-L2209)、
  [goal-planning.ts:253–260](../../src/local-orchestrator/goal-planning.ts#L253-L260)、
  [runner.ts:1904–1909](../../src/local-orchestrator/runner.ts#L1904-L1909)、
  [workflow-store.ts:830–841](../../src/local-orchestrator/workflow-store.ts#L830-L841)
- ADR 0006 D8 は、領域の異なる Goal を並行させ、承認後に Goal ごとの Planner を
  呼び、他の Goal の Task を材料として Pacing を決める。D8 の「Pacing は 1 つずつ
  順に受け付ける」は判断結果を順に反映する規則である。D16 は Goal 間の並行に
  複数 VM が必要であるとする。運用ガイドも、各 Goal の Task 上限と VM プールを
  別に説明し、共有可能な仕事と独占すべき仕事を定めている。起動可能な共有枠が
  あっても、別 Goal の実行中の Task だけを理由に Planner の枠取得を試みない現状は、
  この設計の並行性を満たしていない。独占 Check や資源不足による待ちは設計どおりである。
  [ADR 0006 D8](../local-orchestrator/adr-0006-five-stage-workflow.md#L332-L391)、
  [ADR 0006 D16](../local-orchestrator/adr-0006-five-stage-workflow.md#L617-L639)、
  [running.md:881–895](../local-orchestrator/running.md#L881-L895)、
  [running.md:1468–1485](../local-orchestrator/running.md#L1468-L1485)、
  [vm-job.ts:285–315](../../src/local-orchestrator/vm-job.ts#L285-L315)

## 修正案

1. **Planner の起動を Task の段階完了から切り離す。** 共有枠で実行できる
   Planner を、同じプロジェクトのスケジューラーから独立にポーリングする。
   最初は Planner をプロジェクト内で 1 件までにすれば、Pacing の判断を順に反映できる。
   起動には既存の VM プールで共有リースを取得し、独占待ちと資源予算を尊重する。
   枠 2 では Executor と Planner が重なり、枠 1 ではリースが起動を直列化する。
   Goal とトリガー単位の二重起動防止、起動前の監査、停止・入れ替え時の終了待ちを
   スケジューラーに組み込む。

   この案で早まるのは Planner の起動までである。Y の Planner が Task を作っても、
   X の Executor の実行中は tick が段階の完了を待つため、Y の Task の `plan` の
   処理も始められない。次の tick でも、候補は
   `coalesce(s.released, s.registered)` の古い順に選ばれる。X が枠待ちや保留に
   入らず実行可能な候補に残る間は、X が `human-review` に入るまで Y の Task が
   後回しになりうる。別 Goal の Task の実装・AI レビューも、同じ Goal 内で
   `goalConcurrency` を 2 以上にした場合の Task の VM 段階も、直列のまま残る。
   ADR 0006 D8・D16 の Task の並行を満たすには案 2 相当の変更が要る。
   [conductor-runtime.ts:710–728](../../src/local-orchestrator/conductor-runtime.ts#L710-L728)、
   [workflow-store.ts:2206–2207](../../src/local-orchestrator/workflow-store.ts#L2206-L2207)

2. **tick を段階の完了待ちから、実行中の仕事を追跡する形に変える。** Task と
   Planner の起動・完了を管理し、tick はリースを取得した段階の実行中にも他の
   候補を選べるようにする。起動順に公平性を持たせれば、Task 同士の並行にも効く。
   影響範囲は広く、単一の `#activeRecovery` は Task 単位の管理が必要になる。
   同じ Task の二重起動、段階更新時の版、Executor の枠待ちと Check の独占順序、
   停止・再起動時の監査と後始末を検証する必要がある。
   [conductor-runtime.ts:423–435](../../src/local-orchestrator/conductor-runtime.ts#L423-L435)

## 回帰テスト案

`test/conductor-runtime.test.ts` の fixture を土台に、偽時計と 2 枠の偽 VM プールを
使う。既存の「a split Executor waiting for a slot lets another Goal plan」は
Executor が**枠待ち中**に別 Goal の作成済み Task が `plan` から進むことを確かめる。
今回のテストでは、Executor が**共有枠を取得済み**で、Y は**Task をまだ持たない**
Goal とする。
[conductor-runtime.test.ts:245–290](../../test/conductor-runtime.test.ts#L245-L290)、
[conductor-runtime.test.ts:1686–1718](../../test/conductor-runtime.test.ts#L1686-L1718)

1. `nextTask` の自動生成を使わず、X の Task だけを事前に登録する。X を
   `implement` に進め、1 枠取得後に偽 Executor を未解決の Promise で止める。
   Y を承認し、`nextGoalPlanningTurn()` が Y を返すことと共有枠が一つ空いている
   ことを確認する。偽時計を進め、スケジューラー相当の起床を発生させる。
2. 現行の再現では、実行中に再度 `tick()` を呼ぶと同じ Promise が返り、Y の
   `goal.planner-authorized` も偽 Planner の起動も起きないことを確認する。
   X の Executor を解放し、後続 tick で Check と AI レビューを進め、
   `human-review` に入った次の tick で初めて Y が起動することを確認する。
3. 修正後の期待値は、X の Promise を解放する前に Y が一度だけ起動し、共有リース
   が同時に二つ必要になること。対照として 1 枠または先行する独占待ちを用意し、
   Y はリースが取得できるまで待つことを確認する。偽の完了通知で順序を制御し、
   実時間の sleep や実 VM は使わない。
