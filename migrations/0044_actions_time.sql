-- Actions past their project's retention, found by time instead of by reading them all every hour
CREATE INDEX actions_time ON actions (project_id, timestamp);
