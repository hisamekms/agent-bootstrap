import assert from "node:assert/strict";
import { test } from "node:test";
import ts from "typescript";
import { enumMatchCaseMutations } from "./enum-match-mutation-cases.ts";

test("each grouped enum case can change without changing the other cases", () => {
  const tree = ts.createSourceFile(
    "match.ts",
    "(() => { const $1 = value as E; switch ($1) { case 'A': case 'B': case 'C': return true; case 'D': return false; default: return $unexpectedMatch('E', $1); } })()",
    ts.ScriptTarget.Latest,
    true,
  );
  const [statement] = tree.statements;
  assert.ok(statement && ts.isExpressionStatement(statement));
  const mutations = enumMatchCaseMutations(statement.expression);
  assert.deepEqual(
    mutations.map(({ label, replacement }) => {
      const fallback = " default: return $unexpectedMatch('E', $1); }";
      assert.ok(replacement.endsWith(fallback));
      return [label, replacement.slice(0, -fallback.length) + " }"];
    }),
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
