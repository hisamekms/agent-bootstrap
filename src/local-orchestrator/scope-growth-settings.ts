import { ContractError } from "./model.ts";

export const SCOPE_GROWTH_MODES = ["on", "off"] as const;
export type ScopeGrowthMode = (typeof SCOPE_GROWTH_MODES)[number];

export function scopeGrowthBinding(value: unknown) {
  if (value !== undefined && typeof value !== "boolean")
    throw new ContractError();
  return value;
}

export function migrateScopeGrowthSettings(
  db: { exec(sql: string): unknown; query(sql: string): { get(): unknown } },
  legacy: boolean,
) {
  if (
    db
      .query("SELECT 1 FROM sqlite_schema WHERE name = 'scope_growth_project'")
      .get()
  )
    return;
  db.exec(`
    CREATE TABLE scope_growth_project (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      scope_growth TEXT NOT NULL CHECK (scope_growth IN ('on', 'off')),
      binds_scope_growth INTEGER NOT NULL CHECK (binds_scope_growth IN (0, 1))
    ) STRICT;
    INSERT INTO scope_growth_project VALUES (1, 'on', 0);
    CREATE TABLE scope_growth_goals (
      goal_id TEXT PRIMARY KEY REFERENCES goals(id),
      scope_growth TEXT NOT NULL CHECK (scope_growth IN ('on', 'off'))
    ) STRICT;
    CREATE TABLE scope_growth_goal_bindings (
      goal_id TEXT NOT NULL REFERENCES goals(id),
      gate TEXT NOT NULL CHECK (gate IN ('task-registration', 'integration')),
      PRIMARY KEY (goal_id, gate)
    ) STRICT;
  `);
  if (!legacy) return;
  db.exec(`
    UPDATE scope_growth_project SET binds_scope_growth = 1
    WHERE (SELECT coalesce(json_extract(policies_json, '$.task-registration'), 'human')
      FROM project_policy WHERE id = 1) = 'human';
    INSERT INTO scope_growth_goal_bindings
    SELECT goal_id, gate FROM goal_policy WHERE value = 'human';
    UPDATE delegation_rules SET rules_json = (
      SELECT json_group_array(json(CASE
        WHEN json_extract(value, '$.enabled') = 1
          AND json_extract(value, '$.action') = 'human'
          AND json_type(value, '$.conditions.pathsWithin') IS NULL
          AND json_type(value, '$.conditions.pathsExclude') IS NULL
        THEN json_set(value, '$.bindsScopeGrowth', json('true'))
        ELSE value END) ORDER BY key)
      FROM json_each(rules_json)
    );
  `);
}
