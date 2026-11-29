-- Per-migration checksum (SHA-256 of the up and down scripts), verified by the runner on every
-- run: an already applied migration that changed makes the runner fail. The runner itself also
-- ensures this column exists, because it must record checksums for migrations 0001 and 0002,
-- which ran before this column was declared; rows with a NULL checksum are backfilled.
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text;
