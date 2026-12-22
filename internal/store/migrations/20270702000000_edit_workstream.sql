UPDATE pending_actions SET tool = 'edit_workstream' WHERE tool = 'edit_brief';
ALTER TABLE pending_actions ADD COLUMN old_title TEXT NOT NULL DEFAULT '';
