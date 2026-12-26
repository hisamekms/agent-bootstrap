import assert from "node:assert/strict";
import { test } from "node:test";
import ts from "typescript";
import { enumMatchCaseMutations } from "./enum-match-mutation-cases.ts";

test("each grouped enum case can change without changing the other cases", () => {
  const tree = ts.createSourceFile(
    "match.ts",
    "(() => { switch (value as E) { case 'A': case 'B': case 'C': return true; case 'D': return false; } })()",
    ts.ScriptTarget.Latest,
    true,
  );
  const [statement] = tree.statements;
  assert.ok(statement && ts.isExpressionStatement(statement));
  const mutations = enumMatchCaseMutations(statement.expression);
  assert.deepEqual(
    mutations.map(({ label, replacement }) => [label, replacement]),
    [
      [
        "case 'A'",
        "{ case 'A': return !(true); case 'B': case 'C': return true; case 'D': return false; }",
      ],
      [
        "case 'B'",
        "{ case 'A': return true; case 'B': return !(true); case 'C': return true; case 'D': return false; }",
      ],
      [
        "case 'C'",
        "{ case 'A': case 'B': return true; case 'C': return !(true); case 'D': return false; }",
      ],
      [
        "case 'D'",
        "{ case 'A': case 'B': case 'C': return true; case 'D': return !(false); }",
      ],
    ],
  );
});
