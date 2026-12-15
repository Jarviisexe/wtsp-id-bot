CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  supplier TEXT DEFAULT 'Self',
  status TEXT DEFAULT 'verified',
  guarantee_days REAL DEFAULT 0,
  created_at INTEGER NOT NULL,
  guarantee_end_at INTEGER,
  shared_with TEXT,
  shared_at INTEGER,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS processed_messages (
  msg_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
