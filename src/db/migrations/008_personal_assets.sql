-- Real estate property profiles and valuation history.
-- Kept compatible with both better-sqlite3 and sql.js (browser demo).

CREATE TABLE IF NOT EXISTS property_profiles (
  account_id                  INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  address_line1               TEXT NOT NULL,
  address_line2               TEXT,
  city                        TEXT NOT NULL,
  state                       TEXT NOT NULL,
  postal_code                 TEXT NOT NULL,
  country                     TEXT NOT NULL DEFAULT 'US',
  property_type               TEXT NOT NULL DEFAULT 'single_family'
                              CHECK (property_type IN ('single_family','condo','townhouse','multi_family','land','other')),
  beds                        REAL,
  baths                       REAL,
  sqft                        INTEGER,
  year_built                  INTEGER,
  purchase_price_cents        INTEGER CHECK (purchase_price_cents IS NULL OR purchase_price_cents >= 0),
  purchase_date               TEXT,
  linked_mortgage_account_id  INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  estimate_strategy           TEXT NOT NULL DEFAULT 'blended_median'
                              CHECK (estimate_strategy IN ('blended_median','primary_avm','manual_override')),
  manual_override_cents       INTEGER CHECK (manual_override_cents IS NULL OR manual_override_cents >= 0),
  avm_auto_refresh            INTEGER NOT NULL DEFAULT 1,
  last_avm_refresh_at         TEXT,
  created_at                  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at                  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS property_valuations (
  id          INTEGER PRIMARY KEY,
  account_id  INTEGER NOT NULL REFERENCES property_profiles(account_id) ON DELETE CASCADE,
  source      TEXT NOT NULL CHECK (source IN ('rentcast','zillow','redfin','realtor','appraisal','tax_assessment','manual','other')),
  value_cents INTEGER NOT NULL CHECK (value_cents >= 0),
  low_cents   INTEGER CHECK (low_cents IS NULL OR low_cents >= 0),
  high_cents  INTEGER CHECK (high_cents IS NULL OR high_cents >= 0),
  as_of_date  TEXT NOT NULL,
  comps_json  TEXT,
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS property_valuations_by_account_date
  ON property_valuations (account_id, as_of_date DESC, id DESC);
