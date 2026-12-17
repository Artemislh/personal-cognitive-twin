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
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS personal_memory_sources (
  owner TEXT NOT NULL,
  source INTEGER NOT NULL REFERENCES note_versions(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  items TEXT NOT NULL,
  PRIMARY KEY(owner, source)
);
