
    WITH slots AS MATERIALIZED (
      SELECT task_id, goal_id, stage, hold_reason, base_main_commit, updated_at,
        (
  SELECT CASE WHEN kind = 'task.stage-changed' THEN rowid END
  FROM events WHERE subject_kind = 'task' AND subject_id = task_id
    AND (kind = 'task.repair-slot-acquired' OR (kind = 'task.stage-changed'
      AND json_extract(data, '$.reason') = 'investigator-release-slot'))
  ORDER BY rowid DESC LIMIT 1
) AS released,
        (SELECT min(rowid) FROM events WHERE subject_kind = 'task'
          AND subject_id = task_id AND kind = 'task.stage-changed') AS registered
      FROM task_stages WHERE stage NOT IN ('done', 'withdrawn')
        AND NOT EXISTS (
    SELECT 1 FROM events e WHERE e.subject_kind = 'task' AND e.subject_id = task_stages.task_id
      AND e.kind = 'task.hold-command-rejected'
      AND json_extract(e.data, '$.recordRevision') = CAST(task_stages.revision AS TEXT)
      AND json_extract(e.data, '$.request.route') = 'stage-record'
  )
    )
    SELECT s.task_id AS taskId FROM slots AS s
    JOIN tasks AS t ON t.id = s.task_id
    JOIN goals AS g ON g.id = s.goal_id AND g.id = t.goal_id
    JOIN goal_workflows AS w ON w.goal_id = g.id AND w.workflow = 'v2'
    WHERE coalesce(g.status COLLATE BINARY IN ('active'), 0) AND t.status = 'registered'
      AND NOT 
  EXISTS (SELECT 1 FROM events discard
    WHERE discard.subject_id = g.id AND discard.subject_kind = 'goal'
      AND discard.kind = 'goal.discard-authorized'
      AND json_extract(discard.data, '$.workflow') = 'v2')
      AND ((s.base_main_commit IS NOT NULL AND s.released IS NULL) OR ((
        SELECT COUNT(*) FROM slots AS sibling
        WHERE sibling.goal_id = s.goal_id
          AND sibling.hold_reason IS NOT 'executor-question'
          AND sibling.task_id <> s.task_id
          AND ((sibling.base_main_commit IS NOT NULL AND sibling.released IS NULL)
            OR coalesce(sibling.released, sibling.registered) <
               coalesce(s.released, s.registered))
      ) + (
        SELECT COUNT(*) FROM task_stages AS quarantined
        WHERE quarantined.goal_id = s.goal_id
          AND EXISTS (
            SELECT 1 FROM executions AS e WHERE e.task_id = quarantined.task_id
              AND e.status IN ('queued', 'running')
          )
          AND EXISTS (
    SELECT 1 FROM events e WHERE e.subject_kind = 'task' AND e.subject_id = quarantined.task_id
      AND e.kind = 'task.hold-command-rejected'
      AND json_extract(e.data, '$.recordRevision') = CAST(quarantined.revision AS TEXT)
      AND json_extract(e.data, '$.request.route') = 'stage-record'
  )
      )) < ?)
      AND NOT EXISTS (
        SELECT 1 FROM executions AS e WHERE e.task_id = s.task_id
          AND e.status IN ('queued', 'running') AND e.mode <> 'advisory-check'
      )