-- F1-4 business directory: zone, soft deactivation and an append-only status history.
ALTER TABLE businesses
  ADD COLUMN zone text,
  ADD COLUMN deactivated_at timestamptz;

CREATE INDEX businesses_category_zone_idx ON businesses (category, zone);

CREATE TABLE business_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses (id),
  action text NOT NULL,
  from_status text,
  to_status text NOT NULL,
  reason text,
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT business_status_history_action_check CHECK (action IN (
    'create', 'approve', 'status_change', 'blocklist', 'unblocklist', 'deactivate', 'reactivate'
  )),
  CONSTRAINT business_status_history_from_status_check
    CHECK (from_status IS NULL OR from_status IN ('proposed', 'new', 'active', 'blocklisted')),
  CONSTRAINT business_status_history_to_status_check
    CHECK (to_status IN ('proposed', 'new', 'active', 'blocklisted')),
  -- Blocklist entries and exits must say why (D35).
  CONSTRAINT business_status_history_reason_check
    CHECK (action NOT IN ('blocklist', 'unblocklist') OR length(btrim(coalesce(reason, ''))) > 0)
);
CREATE INDEX business_status_history_business_id_idx
  ON business_status_history (business_id, created_at);

-- Append-only: the application role can insert and read, never update or delete.
GRANT SELECT, INSERT ON business_status_history TO agora_app;
