CREATE TABLE blocker_changes (
    repository TEXT NOT NULL,
    number INTEGER NOT NULL,
    count INTEGER NOT NULL,
    changed_at TEXT NOT NULL,
    PRIMARY KEY (repository, number)
);
