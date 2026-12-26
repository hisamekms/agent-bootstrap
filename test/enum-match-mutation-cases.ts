import assert from "node:assert/strict";
import ts from "typescript";

export function enumMatchCaseMutations(
  expression: ts.Expression,
  mutateResult = (result: ts.Expression) => `!(${result.getText()})`,
) {
  while (ts.isParenthesizedExpression(expression))
    expression = expression.expression;
  if (!ts.isCallExpression(expression) || expression.arguments.length !== 0)
    return [];
  let callee: ts.Expression = expression.expression;
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
  if (!ts.isArrowFunction(callee) || !ts.isBlock(callee.body)) return [];
  const [statement] = callee.body.statements;
  if (
    callee.body.statements.length !== 1 ||
    !statement ||
    !ts.isSwitchStatement(statement) ||
    !ts.isAsExpression(statement.expression)
  )
    return [];

  const block = statement.caseBlock;
  const source = block.getText();
  return block.clauses.map((clause, index, clauses) => {
    assert.ok(ts.isCaseClause(clause));
    const arm = clauses.slice(index).find((clause) => clause.statements.length);
    const statement = arm?.statements[0];
    assert.ok(
      statement && ts.isReturnStatement(statement) && statement.expression,
    );
    const result = statement.expression;
    const label = `case ${clause.expression.getText()}`;
    // Preserve the original return for preceding labels that fall through here.
    const previous = clauses[index - 1];
    const precedingReturn =
      previous?.statements.length === 0 ? `return ${result.getText()}; ` : "";
    const start = clause.getStart() - block.getStart();
    const end = clause.getEnd() - block.getStart();
    const replaceResult = (replacement: string) =>
      source.slice(0, start) +
      precedingReturn +
      `${label}: return ${replacement};` +
      source.slice(end);
    return {
      node: block,
      label,
      result,
      replaceResult,
      replacement: replaceResult(mutateResult(result)),
    };
  });
}
