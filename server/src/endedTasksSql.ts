export const endedTasksSql = `
  WITH ranked AS (
      SELECT ts.task, ts.started_at, ts.ended_at,
             ROW_NUMBER() OVER (PARTITION BY ts.task ORDER BY ts.id) AS first_rank,
             ROW_NUMBER() OVER (PARTITION BY ts.task ORDER BY julianday(ts.ended_at) DESC) AS last_rank
      FROM task_states ts
  ),
  bounds AS (
      SELECT t.id AS task, t.repository AS repository, t.issue AS issue,
             MAX(CASE WHEN r.first_rank = 1 THEN r.started_at END) AS started_at,
             MAX(CASE WHEN r.last_rank = 1 THEN r.ended_at END) AS ended_at
      FROM tasks t
      JOIN ranked r ON r.task = t.id
      WHERE t.state = 'ended'
      GROUP BY t.id
  ),
  working AS (
      SELECT ts.task, ts.started_at, ts.harness, ts.model, ts.effort
      FROM (
          SELECT ts.task, ts.started_at, ts.harness, ts.model, ts.effort,
                 ROW_NUMBER() OVER (PARTITION BY ts.task ORDER BY ts.id) AS rn
          FROM task_states ts
          WHERE ts.state = 'working'
      ) ts
      WHERE ts.rn = 1
  ),
  states AS (
      SELECT ts.task,
             SUM(CASE WHEN ts.state = 'needs_human' THEN 1 ELSE 0 END) AS needs_human,
             SUM(CASE WHEN ts.state = 'asked' THEN 1 ELSE 0 END) AS questions
      FROM task_states ts
      GROUP BY ts.task
  ),
  usage AS (
      SELECT tu.task,
             SUM(tu.input_tokens) AS input_tokens,
             SUM(tu.output_tokens) AS output_tokens,
             SUM(tu.cache_read_tokens) AS cache_read_tokens,
             SUM(tu.cache_write_tokens) AS cache_write_tokens,
             SUM(tu.cost_usd) AS cost_usd
      FROM turn_usage tu
      GROUP BY tu.task
  ),
  rounds AS (
      SELECT b.task,
             SUM(CASE WHEN s.role = 'reviewer' AND s.end_reason = 'done' THEN 1 ELSE 0 END) AS review_rounds,
             SUM(CASE WHEN s.role = 'implementer' AND (s.end_reason IS NULL OR s.end_reason NOT IN ('restart', 'moved'))
                      THEN 1 ELSE 0 END) AS implementer_sessions
      FROM bounds b
      JOIN sessions s ON s.repository = b.repository AND s.issue = b.issue
          AND julianday(s.started_at) >= julianday(b.started_at)
          AND julianday(s.started_at) <= julianday(b.ended_at)
      WHERE s.role IN ('reviewer', 'implementer')
      GROUP BY b.task
  ),
  merged AS (
      SELECT b.task, 1 AS merged
      FROM bounds b
      JOIN lead_events le ON le.kind = 'end'
          AND le.issue_repository = b.repository AND le.issue = b.issue
          AND julianday(le.time) >= julianday(b.ended_at, '-1 minute')
          AND julianday(le.time) <= julianday(b.ended_at, '+1 minute')
          AND substr(le.payload, -8) = ' merged.'
      GROUP BY b.task
  )
  SELECT b.repository AS repository,
         CAST(b.ended_at AS TEXT) AS endedAt,
         w.harness AS harness,
         w.model AS model,
         w.effort AS effort,
         w.started_at AS workingStartedAt,
         CAST(COALESCE(st.needs_human, 0) AS INTEGER) AS needsHuman,
         CAST(COALESCE(st.questions, 0) AS INTEGER) AS questions,
         CAST(COALESCE(r.review_rounds, 0) AS INTEGER) AS reviewRounds,
         CAST(COALESCE(r.implementer_sessions, 0) AS INTEGER) AS implementerSessions,
         u.input_tokens AS inputTokens,
         u.output_tokens AS outputTokens,
         u.cache_read_tokens AS cacheReadTokens,
         u.cache_write_tokens AS cacheWriteTokens,
         u.cost_usd AS costUsd,
         CAST(COALESCE(m.merged, 0) AS INTEGER) AS merged
  FROM bounds b
  LEFT JOIN working w ON w.task = b.task
  LEFT JOIN states st ON st.task = b.task
  LEFT JOIN usage u ON u.task = b.task
  LEFT JOIN rounds r ON r.task = b.task
  LEFT JOIN merged m ON m.task = b.task
  ORDER BY julianday(b.ended_at), b.task`;
