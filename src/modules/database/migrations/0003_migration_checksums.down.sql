-- Intentionally a no-op: the migration runner owns the checksum column of schema_migrations
-- (it creates it on demand), and dropping it would discard the checksums of earlier migrations.
SELECT 1;
