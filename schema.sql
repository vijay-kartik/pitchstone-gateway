CREATE TABLE IF NOT EXISTS transactions (
  id BIGSERIAL PRIMARY KEY,
  amount NUMERIC,
  currency TEXT,
  transaction_date TIMESTAMPTZ,
  sender TEXT,
  recipient TEXT,
  reference_id TEXT,
  status TEXT,
  raw_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
