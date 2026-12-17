# Isolated recovery prototype

Uses one SQLite-compatible prepared statement to preserve every record ID, revision,
timestamp, body and evidence reference from a small checksum-verified v2 export.
A backup's content cannot choose the target owner. Any existing record anywhere in
the target makes the whole operation a no-op. SQL failures roll back the statement.
No route, billing, deployed binding or migration is added. Tested on SQLite with a
D1-shaped adapter, **not** with hosted D1 limits, live identity or actual backups.
A production release still needs an independently provisioned empty target, an
audience/owner check from the platform, a check that full-size exports fit provider
constraints or can be staged atomically, and validation of any imported policy or
pending jobs before the new target becomes active.
