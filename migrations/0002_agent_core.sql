-- Inbox Sentinel Phase 2 — Agent Core.
-- Every meaningful state transition is persisted here, not just the
-- latest status on tasks. Phase 1 columns stay untouched.
CREATE TABLE IF NOT EXISTS task_transitions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transitions_task_created ON task_transitions(task_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_transitions_to_state ON task_transitions(to_state, created_at DESC);

ALTER TABLE tasks ADD COLUMN classification_json TEXT;
ALTER TABLE tasks ADD COLUMN context_json TEXT;
