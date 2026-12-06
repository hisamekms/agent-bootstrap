# ADR 0004: Concierge に操作を一時的に任せる

- Status: accepted
- Date: 2026-12-05

## 背景

wadachi の開発が進まない。失敗した Task の後始末、計画のやり直し、判断待ちの回答が、
どれも Workplace で人が操作するのを待って止まる。人は Concierge と話しながら次の一手を
決めているが、決めたあとで Workplace に移って同じことをもう一度確かめて押す必要がある。

今の境界は次のとおりである。

- Concierge は読む、下書きする、Planner を頼む、調べる、だけができる。
  [ADR 0001 D6](adr-0001-local-orchestrator.md#d6-run-the-concierge-as-the-front-ui) は
  「Concierge は決して承認しない」と定める。
- Concierge が下書きした提案には `concierge-proposal` の不変条件が付き、人が判断する。
- 人は D5 のとおり、Claude Code のセッションに 1 回ずつ委任して答えさせることができる
  （委任回答）。
- [信頼の境界](../trust-model.md)は「人だけのゲートをエージェントが代わりに答える」を
  ハードストップに挙げる。

人は当面 Concierge にできることを強めて開発を進め、必要な機能が見えたらそれを作って
Concierge の権限を戻す、と決めた。この ADR は、その一時的な委任の範囲と仕組みを定める。

## 決定

[信頼の境界](../trust-model.md)の「止める、許す、記録する」に従う。
この ADR は、人が private の設定で明示したときに限り、ハードストップ
「人だけのゲートを代わりに答える」の一部を Concierge に委任する例外を定める。
権限を広げるのは人であり、エージェントは自分の権限を広げられない。
ほかのハードストップは委任しない。監査の書き込みが失敗したら、どの操作も閉じる。

| 対象                                                                | 分類   | 根拠                                     |
| ------------------------------------------------------------------- | ------ | ---------------------------------------- |
| Task のやり直し（上限内、指示なし）                                 | グレー | 人が委任した。記録して Workplace に出す  |
| 失敗した Task の取り下げ（ほかの Task が残る場合）                  | グレー | 同上                                     |
| Concierge 自身の下書きによる Task の置き換えの確定                  | グレー | 同上。自分の下書きの確定も委任に含む     |
| Task が失敗したときに Concierge を起こす host の合図                | グレー | 同上。合図は承認ではない                 |
| 分割のやり直し、依存を外す、ベースの更新（後の PR）                 | グレー | 同上                                     |
| `human` ゲートの Goal、Task、統合の承認と却下（後の PR）            | グレー | 同上                                     |
| Goal を終わらせる取り下げ、上限を越えるやり直し、指示付きのやり直し | 止める | 人に残す                                 |
| human-review-paths、注意のパス、矛盾の警告がある置き換え            | 止める | 人の確認が要るものとして決めたもの       |
| 実効の方針が `agent` のゲートへの回答                               | 止める | AI Reviewer の判断を横取りしない         |
| 方針の緩め（loosening）を含む承認                                   | 止める | エージェントがエージェントの権限を広げる |
| host-check の承認とブロック解除                                     | 止める | VM の境界を越える                        |
| 機密情報の検出による停止の解除、秘密の扱い                          | 止める | 秘密の漏えい                             |
| 人が調べる失敗（Workplace の「調べる」）の Task の後始末            | 止める | 人の注意の一覧から消さない               |
| 失敗していない Task の取り下げ                                      | 止める | 後始末は失敗の片付けに限る               |
| `policy.*`、`settings.*`、任せ方の変更、Workplace の停止            | 止める | 自分の権限を広げる、運用を止める         |
| 公開とマージ（publish、merge、setAutoMerge、closePr、discard）      | 止める | 外への不可逆な効果                       |
| 監査を書けない操作                                                  | 止める | 監査なしの副作用                         |

1. **設定は人が private の local 層でだけオンにする。** キーは `concierge.actions` で、
   値は群の配列（`recovery`、`planning`、`answers`）である。既定はオフ。user 層、
   approved 層、リポジトリの `project.json` では拒否する。Concierge は設定を変える
   手段を持たない。local.json は host の設定ディレクトリにあり、Concierge の VM には
   マウントしない。
2. **host は Concierge の起動時に許可を監査に書く。** 値が変わったときだけ
   `concierge.actions-enabled`（群の一覧）か `concierge.actions-disabled` を書く。
   人は Workplace の「Concierge の操作を止める」でいつでも `disabled` を書ける。
   止めたときに host は local.json の inode、大きさ、変更時刻（ctime）を記録する。
   止めたあとは、人が始めた起動（Workplace の最初の起動か、Workplace からの
   Concierge の再起動）で、local.json がその記録と違い、ctime が停止より後で今より
   先でないときだけオンに戻る。寿命による自動の入れ替えでは戻らない。ctime は
   書き込みのたびに kernel が付けるので、`cp -p` や復元、同期の道具で古い mtime の
   ファイルを置いても、時計が先に飛んでも、黙って戻ることはない。値を外す
   （オフが記録される）か群を変えれば、記録に関係なく値に従う。
   Workplace からオンにする手段（再開のボタン）は作らない。operator ソケットは
   host 上のほかのプロセスもなりすませる（trust-model の「Task scope and retirement」）ので、
   そこから権限を広げられるようにすると、local.json だけが広げるという前提が崩れる。
   止める向きは安全なので、Workplace に置く。
3. **Concierge は決めるだけで、副作用は host が起こす。** 確定のツールは、host が作った
   確認文、revision、digest をそのまま受け取る。host は preview を作り直して照合し、
   止める対象に当たらないことを確かめ、`concierge.action-authorized` を書いてから、
   人の操作と同じ store のメソッドを呼ぶ。止める対象には次を含む。
   - 取り下げは `failed` の Task だけで、Goal を終わらせるもの（`complete` /
     `no-success`）は拒否する。失敗した Task を 1 件ずつ取り下げても、最後の 1 件で止まる。
   - 置き換えは、もとの Task から引き継ぐ方針（`policies`）が今の Goal や
     プロジェクトの方針より緩い場合を拒否する。引き継ぐパスも含めて
     human-review-paths に当たる場合も拒否する。
   - Workplace が「調べる」に分ける失敗（`credential-leak`、`config-tampered`、
     `volume-quarantined` など、未知のコードを含む）と、`secret-test-required`、
     `host-check-verification-required`、`host-check-tampered`、`host-check-fault`
     の Task は、やり直し、置き換え、取り下げのどれもしない。

   store は書き込みのトランザクションの中で、
   その許可の記録が同じセッション、同じ操作、同じ Task のものであること、まだ使われて
   いないこと、許可を書いた時点の grant が今も最新でオンであること、セッションが
   動いていることを確かめる。許可のあとで人が止めると、その許可は使えない。

4. **置き換えの確定は委任回答として記録する。** 置き換えの Task 提案の出どころは
   Concierge、承認の回答者は `human` の委任回答（`delegate.agent = "concierge"`、
   `session`、`authorization = concierge-action:<許可の記録の ID>`）とする。
   この形は host だけが書く。CLI や Workplace から送られた `concierge` の委任回答は拒否する。
   この ADR より前の版は `delegate.agent = "concierge"` の承認を読めない。
   この版に戻せなくなる既知の制限として受け入れる。
5. **すべての操作に理由を付ける。** 理由（500 字まで、制御文字と見えない文字は不可）は
   認証情報の検査を通し、監査に保存する。人に頼まれたか自分の判断か（`basis`）の
   自己申告も残す。自己申告は信頼しない入力として扱う。監査の書き出しには理由の
   SHA-256 と長さだけを出す。
6. **回数の上限と在席の条件は付けない。** まず記録を見て、必要なら後で足す。
   Task のやり直しの上限（6 回）は変えない。
7. **Workplace に「Concierge がしたこと」を出す。** 「任せ方」の画面に、設定の状態、
   止めるボタン、操作の一覧（時刻、操作、対象、結果、理由、自己申告）を出す。
   元に戻す操作は作らない。
8. **Task が失敗したら host が Concierge を起こす。** `recovery` がオンで Concierge が
   auto モードのとき、host は新しい失敗をまとめて 1 回の合図
   `[agent-bootstrap host task-failure signal <id>]` を Concierge の端末に入れる。
   既存のライフサイクルの合図と同じ貼り付け、表示の確認、人の入力中の抑止を使い、
   引き継ぎの時間帯には送らない。合図を貼る前に `concierge.task-failure-signal`
   （`pending`）を書き、送ったら `submitted`、やめたら `aborted` を書く。
   Concierge は `get_inbox` の `taskFailures.signalId` が合図の ID と一致したときだけ
   後始末に進む。host は各 ID を 1 回の `get_inbox` にだけ載せ、渡したことを
   `delivered` として記録するので、古い ID を使い回せない。合図は人の依頼でも承認でもない。
   秘密ファイル方式の Concierge では Monitor を主な経路にし、貼り付けは予備にする
   （[secret files ADR S11 の追補](../secrets/adr-0001-secret-files.md#追補-monitor-で失敗の知らせを届ける)）。
9. **見直して戻す。** 2 週間後か Goal 10 件のどちらか早い方で、記録をもとに必要な
   機能を決め、設定をオフに戻す。この ADR はその時点で superseded にする。

## 監査

| イベント                                               | 書く時点                                    | 主な項目                                                                      |
| ------------------------------------------------------ | ------------------------------------------- | ----------------------------------------------------------------------------- |
| `concierge.actions-enabled` / `-disabled`              | Concierge の起動時（値の変化）、人の停止    | 群の一覧、出どころ（`local` か `workplace`）                                  |
| `host-api.authorized`                                  | ツールの実行前（既存）                      | callId、ツール                                                                |
| `concierge.action-authorized`                          | 副作用の前                                  | 操作、群、Task、callId、grant、照合した値、理由、理由の SHA-256 と長さ、basis |
| `task.retried` / `task.withdrawn` / `task.superseded`  | 副作用と同じトランザクション                | `origin` は Concierge のセッションと許可の記録の ID                           |
| `proposal.decided`                                     | 置き換えの承認と同じトランザクション        | `delegated`、`agent: "concierge"`、`session`                                  |
| `concierge.task-failure-signal`                        | 合図の前、送信、中止、inbox で渡したとき    | signalId、outcome、対象の Task、watermark、delivery（monitor か paste）       |
| `concierge.monitor`                                    | Monitor の待ち受けの申告、解除              | outcome（armed か disarmed）、armedUntil、reason                              |
| `concierge.signal-blocked`（`reason: "task-failure"`） | 合図を待たせた理由ごとにセッション内で 1 回 | blockReason（人の入力、出力中、実行中、端末の状態、`signal-failed`）          |
| `host-api.call`                                        | ツールの終了時（既存）                      | callId、結果、コード                                                          |

## 影響

- ADR 0001 D5 と D6 に、この ADR の設定がオンのときの例外を追記する。
- [信頼の境界](../trust-model.md)に、この例外と、オンのときは人のいないループ
  （失敗 → 合図 → 後始末）が起こりうることを書く。公開とマージは人の操作か、
  人が Goal ごとに選んだ auto-merge に残る。
- operator ソケットのなりすましの問題（trust-model の「Task scope and retirement」）は
  変わらない。Concierge の操作は vsock のソケットとセッションに結び付く。
- export で、Concierge の委任回答を人の回答と分けて数える（`agent = concierge`）。
  `task.retried`、`task.withdrawn`、`task.policy-set` の `origin` は export にまだ出さない
  （後で足す）。

## 実装

| PR  | 内容                                                                               |
| --- | ---------------------------------------------------------------------------------- |
| 1   | この ADR、設定、止めるボタン、「Concierge がしたこと」、後始末のツール、失敗の合図 |
| 2   | 計画まわり（分割のやり直し、依存を外す、ベースの更新）                             |
| 3   | 判断待ちへの回答と統合の差分の読み出し                                             |

## 追補: AI が登録した Task は Concierge が置き換える（2026-12-06）

Planner が登録した Task が中身や範囲の誤りで失敗すると（`no-changes`、範囲からの逸脱、
Task の外のファイルへの参照など）、人が Workplace で置き換えを確定するまで Goal が止まっていた。
人は、AI が登録した Task は AI が置き換えてよいと決めた。Concierge は自分で書き直して
`confirm_supersede` で確定し、人を待たない。範囲は host が置き換えの確定ごとに強制する。

| 場合                                                                                | 扱い                                     | 拒否の理由（`reason`）               |
| ----------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------ |
| Planner か Concierge が登録した Task を、Goal の範囲の中で置き換える                | Concierge が確定する（記録と表示は既存） | —                                    |
| 置き換えに Goal の範囲の外のパスが要る（`scopeDelta.outsideGoalScope` が空でない）  | 人に回す（範囲の拡大と同じ）             | `outside-goal-scope`                 |
| 人が登録した Task、人が確定した置き換え（提案の出どころが `operator`）              | 人に回す                                 | `human-task`                         |
| 同じ系統の Task を Concierge がすでに 2 回続けて置き換えた                          | 人に回す（堂々めぐりを止める）           | `replacement-limit`                  |
| 人が調べる失敗、方針の緩め、human-review-paths と注意のパス、追加ファイルを除く記述 | 人に回す（既存）                         | `operator-only-failure` ほか（下記） |
| 製品の仕様の判断                                                                    | 人に回す（指示の上の決まり）             | —（host は判定しない）               |

1. **人が登録したかは提案の出どころで決める。** Task の提案（`tasks.proposal_id` の
   `proposals.source_json`）が `operator` なら人の Task とする。人が Workplace で確定した
   置き換えも出どころは `operator` になる。Task の中身は置き換えでしか変わらないので、
   「人が編集した」もこれで表せる。Planner、Concierge、host の提案は AI の Task として扱う。
   Concierge が下書きして人が承認した Task も AI の Task である。
2. **続けての置き換えは系統をさかのぼって数える。** `task_supersessions` を置き換え先から
   もとへたどり、提案の出どころが Concierge の置き換えを数える。Concierge 以外の置き換えで
   数え直す。2 回続いたら 3 回目は人に回す。ただし Concierge 以外の置き換えは
   人が確定したものだけで、その Task は `human-task` で人に残るので、数え直しは
   実際には起きない。
3. **拒否は理由で区別する。** ワイヤーのコードは今までどおり `concierge-action-refused` で、
   結果に `reason` と短い説明を足す。理由は `host-api.call` の監査にも書く。
   既存の拒否にも理由を付ける（`policy-loosening`、`human-review-path`、`excluded-file`、
   `operator-only-failure`、`retry-note-or-beyond-limit`、`withdraw-not-cleanup`、
   `not-current-draft`）。理由の一覧は `src/local-orchestrator/concierge-refusals.ts` にある。
   人の Task の取り下げも `human-task` で人に残す。
   Goal の範囲の外には、パスのほか、Goal の `scope.profiles` にないプロファイルと
   `scope.actors` にないアクター（置き換えは Executor になる）も含める。
   Task の数の上限は置き換えの既存の検査に残す。
4. **下書きの前に分かるようにする。** `recovery` がオンのとき、`get_task_failure` は
   Task だけで決まる拒否（人の Task、続けての置き換え、人が調べる失敗）を返す。
   `draft_supersede` は下書きを保存したうえで、Concierge が確定できるか
   （`conciergeMayConfirm`）と理由を返す。下書きは人が Workplace で確定できるので残す。
5. **Workplace で理由を見せる。** Concierge が確定できない下書きは、案の比較に
   「Concierge は自分で確定せず、あなたに回しました」と理由を出す。
   許可の前に断った操作は、host が `concierge.action-refused`（操作、Task、callId、
   拒否の理由、Concierge の理由と basis）を書く。許可のあとで断った操作は、許可の記録と
   `host-api.call` の `reason` で分かる。どちらも「Concierge がしたこと」に
   「人に回した理由」として日本語で出す。export には理由の本文を出さず、
   SHA-256 と長さだけを出す。拒否の記録には最初は回数の上限を付けない（決定 6 と同じく、
   記録を見て決める）。止まったセッションの拒否は記録しない。
6. **指示を変える。** Concierge の後始末の指示は、Planner が登録した Task が中身や範囲の誤りで
   失敗したら自分で書き直して確定し、上の表で人に回すものと製品の仕様の判断だけを人に
   伝える、とする。拒否の理由が返ったら回り道をせず、理由を人に伝える。
7. **非対称は意図したものである。** Concierge が `draft_task` で出す Task の提案は、
   これまでどおり必ず人が承認する。一方、AI の Task を Concierge が置き換えるときは、
   Goal の範囲の中なら説明と完了条件を人なしで書き換えられる。置き換えの結果は
   Reviewer、検証、human-review-paths の検査を通る。範囲を広げる新しい Task は人が見て、
   範囲の中の書き直しは記録して許す。これは「本当に危ないものだけを止め、ほかは許して
   記録する」という設計の原則に従う。
