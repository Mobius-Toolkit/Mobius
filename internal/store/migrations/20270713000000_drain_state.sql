CREATE TABLE drain_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    draining INTEGER NOT NULL,
    sealed INTEGER NOT NULL
);

INSERT INTO drain_state (id, draining, sealed) VALUES (1, 0, 0);

CREATE TABLE drain_untracks (
    id TEXT PRIMARY KEY
);
