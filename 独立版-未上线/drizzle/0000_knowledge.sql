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
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS personal_vector_sources (
  owner TEXT NOT NULL,
  generation TEXT NOT NULL,
  source INTEGER NOT NULL REFERENCES note_versions(id) ON DELETE CASCADE,
  vectors TEXT NOT NULL,
  PRIMARY KEY(owner, generation, source)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS personal_vector_active (
  owner TEXT PRIMARY KEY,
  generation TEXT NOT NULL,
  model TEXT NOT NULL,
  digest TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS personal_model_outputs (
  owner TEXT NOT NULL,
  turn INTEGER NOT NULL REFERENCES note_versions(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  reply TEXT NOT NULL,
  pins TEXT NOT NULL,
  citations TEXT NOT NULL,
  PRIMARY KEY(owner, turn)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS personal_project_sources (
  owner TEXT NOT NULL,
  source INTEGER NOT NULL REFERENCES note_versions(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  names TEXT NOT NULL,
  follow_key TEXT,
  follow_source INTEGER REFERENCES note_versions(id) ON DELETE SET NULL,
  PRIMARY KEY(owner, source)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS original_file_blobs (
  owner TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  bytes BLOB NOT NULL CHECK(typeof(bytes)='blob' AND length(bytes) BETWEEN 1 AND 8388608),
  PRIMARY KEY(owner,digest)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS original_file_revisions (
  id TEXT NOT NULL PRIMARY KEY,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK(rev>=1),
  digest TEXT NOT NULL,
  head INTEGER NOT NULL UNIQUE REFERENCES note_versions(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  UNIQUE(owner,id),
  UNIQUE(owner,name_key,rev),
  FOREIGN KEY(owner,digest) REFERENCES original_file_blobs(owner,digest)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS original_file_receipts (
  owner TEXT NOT NULL,
  request_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  PRIMARY KEY(owner,request_id),
  FOREIGN KEY(owner,revision) REFERENCES original_file_revisions(owner,id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS original_file_segments (
  source INTEGER PRIMARY KEY REFERENCES note_versions(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  revision TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(position>=1),
  page INTEGER CHECK(page>=1),
  UNIQUE(owner,revision,position),
  FOREIGN KEY(owner,revision) REFERENCES original_file_revisions(owner,id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS original_blob_after_revision_delete
AFTER DELETE ON original_file_revisions BEGIN
  DELETE FROM original_file_blobs WHERE owner=OLD.owner AND digest=OLD.digest
    AND NOT EXISTS(SELECT 1 FROM original_file_revisions WHERE owner=OLD.owner AND digest=OLD.digest);
END;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS personal_chat_tools (
  owner TEXT NOT NULL,
  turn INTEGER NOT NULL REFERENCES note_versions(id) ON DELETE CASCADE,
  skill TEXT,
  lookup TEXT,
  changed_at TEXT NOT NULL,
  PRIMARY KEY(owner,turn)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS personal_project_changes (
  owner TEXT NOT NULL,
  turn INTEGER PRIMARY KEY REFERENCES note_versions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('alias','rename','move')),
  prior TEXT,
  label TEXT NOT NULL,
  target INTEGER REFERENCES note_versions(id) ON DELETE CASCADE,
  CHECK((kind='move' AND target IS NOT NULL) OR (kind<>'move' AND target IS NULL AND prior IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS original_file_times (
  owner TEXT NOT NULL,
  source INTEGER PRIMARY KEY REFERENCES note_versions(id) ON DELETE CASCADE,
  modified_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS personal_version_times (
  owner TEXT NOT NULL,
  source INTEGER NOT NULL REFERENCES note_versions(id) ON DELETE CASCADE,
  turn INTEGER PRIMARY KEY REFERENCES note_versions(id) ON DELETE CASCADE,
  changed_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS original_file_checks (
  owner TEXT NOT NULL,
  source INTEGER PRIMARY KEY REFERENCES note_versions(id) ON DELETE CASCADE,
  base INTEGER NOT NULL REFERENCES note_versions(id) ON DELETE CASCADE,
  generation TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('complete','review','sensitive','retry','limited')),
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS original_file_needs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  source INTEGER NOT NULL REFERENCES note_versions(id) ON DELETE CASCADE,
  line INTEGER NOT NULL,
  slot INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('document','attachment')),
  name TEXT,
  size INTEGER,
  digest TEXT,
  page INTEGER,
  project TEXT,
  target INTEGER REFERENCES note_versions(id) ON DELETE SET NULL,
  method TEXT,
  turn INTEGER REFERENCES note_versions(id) ON DELETE SET NULL,
  UNIQUE(owner,source,line,slot)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS original_file_needs_target ON original_file_needs(owner,target);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS original_file_needs_turn ON original_file_needs(owner,turn) WHERE turn IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS original_need_undo BEFORE DELETE ON note_versions
BEGIN
  UPDATE original_file_needs SET target=NULL,method=NULL,turn=NULL WHERE owner=OLD.owner AND turn=OLD.id;
  UPDATE original_file_needs SET method=NULL,turn=NULL WHERE owner=OLD.owner AND target=OLD.id;
END;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS original_file_cells (
  source INTEGER PRIMARY KEY REFERENCES note_versions(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  sheet TEXT NOT NULL,
  cells TEXT NOT NULL CHECK(json_valid(cells))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS original_file_figures (
  source INTEGER PRIMARY KEY REFERENCES note_versions(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  visual TEXT NOT NULL CHECK(json_valid(visual)),
  backfilled INTEGER NOT NULL CHECK(backfilled IN (0,1))
);
