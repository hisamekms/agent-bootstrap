# 自動再開の比較基準

`c0ec96eb83b4bfddbf3c793b9513960ff2e9596b`（PR 6a を含む origin/main）の
TaskFlow とホスト側の書き込み箇所の抜粋。Bun の preload で元の書き込みを
実行し、同じ入力で段階、保留、試行番号、監査を比較する。
