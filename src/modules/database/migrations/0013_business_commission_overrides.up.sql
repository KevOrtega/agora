-- Per-business commission override (F1-3, commission). Each column is optional: a NULL column
-- falls back to the global admin-loaded setting. At least one column must be set; to remove an
-- override, delete the row. No default values: the amounts are loaded by the admin (D54).
CREATE TABLE business_commission_overrides (
  business_id uuid PRIMARY KEY REFERENCES businesses (id),
  commission_rate numeric,
  commission_min_amount_minor bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT business_commission_overrides_rate_check
    CHECK (commission_rate IS NULL OR (commission_rate >= 0 AND commission_rate <= 1)),
  CONSTRAINT business_commission_overrides_min_check
    CHECK (commission_min_amount_minor IS NULL OR commission_min_amount_minor >= 0),
  CONSTRAINT business_commission_overrides_not_empty_check
    CHECK (commission_rate IS NOT NULL OR commission_min_amount_minor IS NOT NULL)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON business_commission_overrides TO agora_app;
