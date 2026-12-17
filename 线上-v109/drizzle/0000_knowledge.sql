CREATE TABLE IF NOT EXISTS note_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  source_key TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  facts TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev >= 1),
  UNIQUE(owner, source_key, rev)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS note_versions_owner_id ON note_versions(owner, id DESC);
