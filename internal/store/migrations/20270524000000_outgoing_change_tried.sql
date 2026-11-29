ALTER TABLE outgoing_changes ADD COLUMN tried INTEGER NOT NULL DEFAULT 0;
UPDATE outgoing_changes SET tried = 1 WHERE status = 'pending';
