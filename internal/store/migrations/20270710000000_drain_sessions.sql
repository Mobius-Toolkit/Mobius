CREATE TABLE drain_sessions (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    uncounted INTEGER NOT NULL DEFAULT 0
);
