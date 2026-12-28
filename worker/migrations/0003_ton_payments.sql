CREATE TABLE IF NOT EXISTS payment_invoices (
  reference TEXT PRIMARY KEY REFERENCES orders(reference) ON DELETE CASCADE,
  amount_nanoton TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
  transaction_hash TEXT UNIQUE,
  transaction_lt TEXT,
  notification_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  paid_at TEXT
);

CREATE TABLE IF NOT EXISTS ton_transactions (
  hash TEXT PRIMARY KEY,
  logical_time TEXT NOT NULL,
  amount_nanoton TEXT NOT NULL,
  reference TEXT,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ton_transactions_reference
  ON ton_transactions(reference);

CREATE TABLE IF NOT EXISTS ton_scan_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_lt TEXT NOT NULL DEFAULT '0'
);

INSERT OR IGNORE INTO ton_scan_state (id, last_lt) VALUES (1, '0');
