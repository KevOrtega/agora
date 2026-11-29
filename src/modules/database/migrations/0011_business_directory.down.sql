DROP TABLE business_status_history;
DROP INDEX businesses_category_zone_idx;
ALTER TABLE businesses
  DROP COLUMN deactivated_at,
  DROP COLUMN zone;
