export const usageSessions = `
  INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at, organization) VALUES
    (1, 'Implementer', 'claude-code', 'opus', 'o/a', 1, '2026-10-04T23:00:00Z', 'o'),
    (2, 'Reviewer', 'devin', 'swe', 'o/b', 1, '2026-10-05T12:00:00Z', 'o'),
    (3, 'Reviewer', 'claude-code', 'sonnet', 'o/a', 1, '2026-10-05T13:00:00Z', 'o')`;

const turnColumns = `session, workstream, organization, repository, role, harness, model, reported_model, effort,
  started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd`;

export const usageSeed = [
  usageSessions,
  `INSERT INTO turn_usage (${turnColumns}) VALUES
    (1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'claude-opus-5', 'high',
      '2026-10-04T23:30:00.5Z', '2026-10-04T23:40:00Z', 100, 10, 1000, 5, 1.5),
    (1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'claude-opus-5', 'high',
      '2026-10-05T00:10:00Z', '2026-10-05T00:20:00Z', 50, 5, NULL, NULL, 0.5),
    (2, 1, 'o', 'o/b', 'Reviewer', 'devin', 'swe', NULL, NULL,
      '2026-10-05T12:00:00Z', '2026-10-05T12:10:00Z', 20, 2, NULL, NULL, NULL),
    (3, 1, 'o', 'o/a', 'Reviewer', 'claude-code', 'sonnet', NULL, 'low',
      '2026-10-05T23:59:59.9Z', '2026-10-06T00:10:00Z', 7, 1, NULL, NULL, 0.25),
    (3, 1, 'o', 'o/a', 'Reviewer', 'claude-code', 'sonnet', NULL, 'low',
      '2026-10-06T00:00:00Z', '2026-10-06T00:10:00Z', 1000, 1000, NULL, NULL, 100),
    (3, 1, 'o', 'o/a', 'Reviewer', 'claude-code', 'sonnet', NULL, 'low',
      '2026-10-03T23:59:59.9Z', '2026-10-04T00:10:00Z', 1000, 1000, NULL, NULL, 100)`,
];

export const contextSeed = [
  `INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at, organization,
    context_used, context_size) VALUES
    (1, 'Implementer', 'claude-code', 'opus', 'o/a', 1, '2026-10-05T10:00:00Z', 'o', 412000, 1000000),
    (2, 'Implementer', 'claude-code', 'opus', 'o/a', 1, '2026-10-05T11:00:00Z', 'o', 180000, 200000),
    (4, 'Implementer', 'claude-code', 'opus', 'o/a', 1, '2026-10-05T11:30:00Z', 'o', 95002, 200000),
    (3, 'Reviewer', 'claude-code', 'sonnet', 'o/a', 1, '2026-10-05T12:00:00Z', 'o', NULL, NULL)`,
  `INSERT INTO turn_usage (session, workstream, organization, repository, role, harness, model,
    started_at, ended_at, input_tokens, output_tokens) VALUES
    (1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', '2026-10-05T10:00:00Z', '2026-10-05T10:10:00Z', 10, 1),
    (1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', '2026-10-05T10:20:00Z', '2026-10-05T10:30:00Z', 20, 2),
    (2, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', '2026-10-05T11:00:00Z', '2026-10-05T11:10:00Z', 30, 3),
    (4, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', '2026-10-05T11:30:00Z', '2026-10-05T11:40:00Z', 40, 4),
    (3, 1, 'o', 'o/a', 'Reviewer', 'claude-code', 'sonnet', '2026-10-05T12:00:00Z', '2026-10-05T12:10:00Z', 40, 4)`,
];

export const effortSeed = [
  `INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at, organization) VALUES
    (1, 'Implementer', 'claude-code', 'opus', 'o/a', 1, '2026-10-04T23:00:00Z', 'o')`,
  `INSERT INTO turn_usage (${turnColumns}) VALUES
    (1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'claude-opus-5', 'high',
      '2026-10-04T23:30:00Z', '2026-10-04T23:40:00Z', 100, 10, NULL, NULL, NULL),
    (1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'claude-opus-5', 'medium',
      '2026-10-05T00:10:00Z', '2026-10-05T00:20:00Z', 50, 5, NULL, NULL, NULL)`,
];

export const timesSeed = [
  usageSessions,
  `INSERT INTO turn_usage (session, workstream, organization, repository, role, harness, model, reported_model,
    started_at, ended_at) VALUES
    (1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'claude-opus-4', '2026-10-04T23:30:00Z', '2026-10-04T23:40:00Z'),
    (1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'claude-opus-5', '2026-10-05T00:10:00Z', '2026-10-05T00:20:00Z'),
    (1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', NULL, '2026-10-05T00:30:00Z', '2026-10-05T00:40:00Z'),
    (3, 1, 'o', 'o/a', 'Reviewer', 'claude-code', 'sonnet', NULL, '2026-10-05T14:00:00Z', '2026-10-05T14:10:00Z')`,
  `INSERT INTO step_times (kind, session, task, issue, workstream, organization, repository, role, harness, model, effort,
    started_at, ended_at, attempt, result) VALUES
    ('queue', 1, 1, 1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'high',
      '2026-10-04T23:30:00.5Z', '2026-10-04T23:30:10.5Z', NULL, NULL),
    ('check', 1, 1, 1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'high',
      '2026-10-05T00:10:00Z', '2026-10-05T00:12:00Z', 1, 'fail'),
    ('check', 1, 1, 1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'high',
      '2026-10-05T00:20:00Z', '2026-10-05T00:21:00Z', 2, NULL),
    ('queue', 2, 2, 2, 1, 'o', 'o/b', 'Reviewer', 'devin', 'swe', NULL,
      '2026-10-05T12:00:00Z', '2026-10-05T12:00:30Z', NULL, NULL),
    ('queue', 3, 1, 1, 1, 'o', 'o/a', 'Reviewer', 'claude-code', 'sonnet', 'low',
      '2026-10-05T23:59:59.9Z', '2026-10-06T00:00:04.9Z', NULL, NULL),
    ('ci', NULL, 1, 1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'high',
      '2026-10-05T10:00:00.000Z', '2026-10-05T10:05:00Z', NULL, 'stopped'),
    ('queue', 1, 1, 1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'high',
      '2026-10-06T00:00:00Z', '2026-10-06T00:00:10Z', NULL, NULL),
    ('queue', 1, 1, 1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'opus', 'high',
      '2026-10-03T23:59:59.9Z', '2026-10-04T00:00:10Z', NULL, NULL)`,
  `INSERT INTO task_states (task, state, issue, workstream, organization, repository, session, role, harness, model, effort,
    started_at, ended_at) VALUES
    (1, 'working', 1, 1, 'o', 'o/a', 1, 'Implementer', 'claude-code', 'opus', 'high',
      '2026-10-05T00:00:00.000Z', '2026-10-05T00:30:00.000Z'),
    (2, 'approval', 2, 1, 'o', 'o/b', NULL, NULL, NULL, NULL, NULL,
      '2026-10-05T01:00:00.000Z', '2026-10-05T03:00:00.000Z')`,
];

export const skillsSeed = [
  `INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at, organization) VALUES
    (1, 'Implementer', 'claude-code', 'opus', 'o/a', 1, '2026-10-04T23:00:00Z', 'o'),
    (2, 'Reviewer', 'claude-code', 'opus', 'o/a', 1, '2026-10-05T12:00:00Z', 'o'),
    (3, 'Reviewer', 'devin', 'swe', 'o/b', 1, '2026-10-05T13:00:00Z', 'o'),
    (4, 'Judge', 'other', 'swe', 'o/other', 1, '2026-10-03T13:00:00Z', 'o')`,
  `INSERT INTO session_skills (session, organization, repository, role, harness, skill, copied_at) VALUES
    (1, 'o', 'o/a', 'Implementer', 'claude-code', 'review-diff', '2026-10-04T23:00:00.5Z'),
    (1, 'o', 'o/a', 'Implementer', 'claude-code', 'commit', '2026-10-04T23:00:00.5Z'),
    (2, 'o', 'o/a', 'Reviewer', 'claude-code', 'review-diff', '2026-10-05T12:00:00Z'),
    (4, 'o', 'o/other', 'Judge', 'other', 'old-copy', '2026-10-03T23:59:59.9Z'),
    (4, 'o', 'o/other', 'Judge', 'other', 'edge-copy', '2026-10-06T00:00:00Z')`,
  `INSERT INTO skill_uses (session, organization, repository, role, harness, skill, source, used_at) VALUES
    (1, 'o', 'o/a', 'Implementer', 'claude-code', 'review-diff', 'mobius', '2026-10-05T00:10:00Z'),
    (1, 'o', 'o/a', 'Implementer', 'claude-code', 'review-diff', 'mobius', '2026-10-05T00:20:00Z'),
    (2, 'o', 'o/a', 'Reviewer', 'claude-code', 'review-diff', 'mobius', '2026-10-05T23:59:59.9Z'),
    (3, 'o', 'o/b', 'Reviewer', 'devin', 'frontend-design', 'harness', '2026-10-05T13:30:00Z'),
    (4, 'o', 'o/other', 'Judge', 'other', 'old', 'harness', '2026-10-03T23:59:59.9Z'),
    (4, 'o', 'o/other', 'Judge', 'other', 'edge', 'harness', '2026-10-06T00:00:00Z')`,
];

export const skillEmptyRoleSeed = [
  `INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at, organization) VALUES
    (1, 'Implementer', 'claude-code', 'opus', 'o/a', 1, '2026-10-04T23:00:00Z', 'o')`,
  `INSERT INTO skill_uses (session, organization, repository, role, harness, skill, source, used_at) VALUES
    (1, 'o', 'o/a', '', 'claude-code', 'review-diff', 'mobius', '2026-10-05T00:10:00Z')`,
];

export const qualitySeed = [
  `INSERT INTO tasks (id, repository, workstream_repository, issue, workstream, state, dispatched_at) VALUES
    (1, 'o/a', 'o/a', 1, 1, 'ended', '2026-10-03T23:00:00Z'),
    (2, 'o/a', 'o/a', 2, 1, 'ended', '2026-10-03T20:00:00Z'),
    (3, 'o/a', 'o/a', 3, 1, 'ended', '2026-10-05T23:00:00Z'),
    (4, 'o/b', 'o/b', 1, 1, 'ended', '2026-10-05T22:00:00Z'),
    (5, 'o/a', 'o/a', 4, 1, 'ended', '2026-10-03T22:00:00Z'),
    (6, 'o/a', 'o/a', 5, 1, 'checks', '2026-10-04T10:00:00Z')`,
  `INSERT INTO sessions (id, role, harness, model, repository, workstream, issue, started_at, organization, end_reason) VALUES
    (1, 'implementer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-02T10:00:00Z', 'o', 'done'),
    (2, 'reviewer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-04T06:00:00Z', 'o', 'done'),
    (3, 'reviewer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-04T07:00:00Z', 'o', 'done'),
    (4, 'reviewer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-04T08:00:00Z', 'o', 'restart'),
    (5, 'reviewer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-04T09:00:00Z', 'o', 'failed'),
    (6, 'implementer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-04T10:00:00Z', 'o', 'done'),
    (7, 'implementer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-04T11:00:00Z', 'o', 'done'),
    (8, 'implementer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-04T12:00:00Z', 'o', 'done'),
    (9, 'implementer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-04T13:00:00Z', 'o', 'restart'),
    (10, 'reviewer', 'devin', 'swe', 'o/b', 1, 1, '2026-10-04T14:00:00Z', 'o', 'done'),
    (11, 'reviewer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-05T02:00:00Z', 'o', 'done'),
    (12, 'implementer', 'claude-code', 'opus', 'o/a', 1, 2, '2026-10-04T21:30:00Z', 'o', 'done'),
    (13, 'reviewer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-02T12:00:00Z', 'o', 'done'),
    (14, 'implementer', 'claude-code', 'sonnet', 'o/a', 1, 1, '2026-10-04T14:30:00Z', 'o', 'moved')`,
  `INSERT INTO task_states (task, state, issue, workstream, organization, repository, session, role, harness, model, effort,
    started_at, ended_at) VALUES
    (1, 'dispatched', 1, 1, 'o', 'o/a', NULL, NULL, NULL, NULL, NULL,
      '2026-10-03T23:00:00Z', '2026-10-04T00:30:00Z'),
    (1, 'working', 1, 1, 'o', 'o/a', 6, 'implementer', 'claude-code', 'opus', 'high',
      '2026-10-04T00:30:00Z', '2026-10-04T01:00:00Z'),
    (1, 'needs_human', 1, 1, 'o', 'o/a', NULL, NULL, NULL, NULL, NULL,
      '2026-10-04T01:00:00Z', '2026-10-04T02:00:00Z'),
    (1, 'asked', 1, 1, 'o', 'o/a', NULL, NULL, NULL, NULL, NULL,
      '2026-10-04T02:00:00Z', '2026-10-04T03:00:00Z'),
    (1, 'needs_human', 1, 1, 'o', 'o/a', NULL, NULL, NULL, NULL, NULL,
      '2026-10-04T03:00:00Z', '2026-10-04T04:00:00Z'),
    (1, 'approval', 1, 1, 'o', 'o/a', NULL, NULL, NULL, NULL, NULL,
      '2026-10-04T04:00:00Z', '2026-10-05T01:00:00Z'),
    (2, 'dispatched', 2, 1, 'o', 'o/a', NULL, NULL, NULL, NULL, NULL,
      '2026-10-03T20:00:00Z', '2026-10-04T20:00:00Z'),
    (2, 'working', 2, 1, 'o', 'o/a', 12, 'implementer', 'claude-code', 'sonnet', 'high',
      '2026-10-04T20:00:00Z', '2026-10-04T21:00:00Z'),
    (2, 'working', 2, 1, 'o', 'o/a', 12, 'implementer', 'dsh', 'deepseek-account/deepseek-flash', 'high',
      '2026-10-04T21:00:00Z', '2026-10-04T22:00:00Z'),
    (3, 'dispatched', 3, 1, 'o', 'o/a', NULL, NULL, NULL, NULL, NULL,
      '2026-10-05T23:00:00Z', '2026-10-05T23:30:00Z'),
    (4, 'dispatched', 1, 1, 'o', 'o/b', NULL, NULL, NULL, NULL, NULL,
      '2026-10-05T22:00:00Z', '2026-10-06T00:00:00Z'),
    (5, 'dispatched', 4, 1, 'o', 'o/a', NULL, NULL, NULL, NULL, NULL,
      '2026-10-03T22:00:00Z', '2026-10-03T23:00:00Z'),
    (6, 'dispatched', 5, 1, 'o', 'o/a', NULL, NULL, NULL, NULL, NULL,
      '2026-10-04T10:00:00Z', '2026-10-04T11:00:00Z')`,
  `INSERT INTO turn_usage (session, task, issue, workstream, organization, repository, role, harness, model, effort,
    started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd) VALUES
    (2, 1, 1, 1, 'o', 'o/a', 'Reviewer', 'claude-code', 'sonnet', 'high',
      '2026-10-04T06:00:00Z', '2026-10-04T06:10:00Z', 100, 10, 1000, 5, 1.5),
    (6, 1, 1, 1, 'o', 'o/a', 'Implementer', 'claude-code', 'sonnet', 'high',
      '2026-10-04T10:00:00Z', '2026-10-04T10:10:00Z', 50, 5, NULL, NULL, 0.5),
    (2, 3, 3, 1, 'o', 'o/a', 'Reviewer', 'claude-code', 'sonnet', 'high',
      '2026-10-05T23:10:00Z', '2026-10-05T23:20:00Z', NULL, NULL, NULL, NULL, NULL)`,
  `INSERT INTO lead_events (repository, workstream, kind, payload, time, issue_repository, issue) VALUES
    ('o/a', 1, 'end', 'The pull request #0 merged.', '2026-10-02T00:00:00Z', 'o/a', 1),
    ('o/a', 1, 'end', 'The pull request #1 merged.', '2026-10-05T01:00:30Z', 'o/a', 1),
    ('o/a', 1, 'end', 'The pull request #2 closed with no merge.', '2026-10-04T22:00:30Z', 'o/a', 2),
    ('o/a', 1, 'end', 'The pull request #3 merged.', '2026-10-01T00:00:00Z', 'o/a', 3)`,
];
