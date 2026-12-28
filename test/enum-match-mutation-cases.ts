import assert from "node:assert/strict";
import ts from "typescript";

export function withoutParens(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression))
    expression = expression.expression;
  return expression;
}

export function generatedMatchBody(expression: ts.Expression) {
  const call = withoutParens(expression);
  if (!ts.isCallExpression(call) || call.arguments.length !== 0) return;
  const callee = withoutParens(call.expression);
  if (!ts.isArrowFunction(callee) || !ts.isBlock(callee.body)) return;
  const [binding, statement] = callee.body.statements;
  if (
    callee.body.statements.length !== 2 ||
    !binding ||
    !ts.isVariableStatement(binding)
  )
    return;
  return statement;
}

export function enumMatchCaseMutations(
  expression: ts.Expression,
  mutateResult = (result: ts.Expression) => `!(${result.getText()})`,
) {
  const statement = generatedMatchBody(expression);
  if (!statement || !ts.isSwitchStatement(statement)) return [];
  const block = statement.caseBlock;
  const source = block.getText();
  return block.clauses.flatMap((clause, index, clauses) => {
    if (!ts.isCaseClause(clause)) return [];
    const arm = clauses.slice(index).find((clause) => clause.statements.length);
    const statement = arm?.statements[0];
    assert.ok(
      arm &&
        ts.isCaseClause(arm) &&
        statement &&
        ts.isReturnStatement(statement) &&
        statement.expression,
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
    return [
      {
        node: block,
        label,
        result,
        replaceResult,
        replacement: replaceResult(mutateResult(result)),
      },
    ];
  });
}
