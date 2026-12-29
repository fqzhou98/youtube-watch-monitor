CREATE TABLE IF NOT EXISTS monitor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  payload TEXT,
  lease TEXT,
  until_ms INTEGER NOT NULL DEFAULT 0,
  due INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO monitor (id) VALUES (1);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  created INTEGER NOT NULL,
  payload TEXT NOT NULL,
  wechat TEXT NOT NULL,
  email TEXT NOT NULL,
  next_ms INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS events_time ON events (created DESC);
CREATE INDEX IF NOT EXISTS events_pending ON events (next_ms) WHERE next_ms > 0;
