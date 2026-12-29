CREATE TABLE kept_sessions (
    task_id INTEGER PRIMARY KEY,
    session INTEGER NOT NULL,
    acp_session TEXT NOT NULL,
    kept_until TEXT NOT NULL
);
