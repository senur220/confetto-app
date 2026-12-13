-- Tables of CONTRACT.md section 5. Applied migrations are never edited; add a new file instead.

CREATE TABLE tickets (
  code TEXT PRIMARY KEY,
  holder TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('standard', 'demo')),
  status TEXT NOT NULL DEFAULT 'free' CHECK (status IN ('free', 'used', 'blocked')),
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  ticket_code TEXT NOT NULL REFERENCES tickets (code),
  token_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('started', 'consented', 'face_ok', 'body_ok', 'queued', 'generating', 'review', 'delivered', 'blocked', 'failed', 'expired')),
  live INTEGER NOT NULL DEFAULT 1 CHECK (live IN (0, 1)),
  face_attempts INTEGER NOT NULL DEFAULT 0,
  body_attempts INTEGER NOT NULL DEFAULT 0,
  template_id TEXT,
  outfit TEXT,
  clip_id TEXT,
  fail_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- The database, not code, allows one live session per ticket.
CREATE UNIQUE INDEX sessions_one_live ON sessions (ticket_code) WHERE live = 1;
CREATE UNIQUE INDEX sessions_token ON sessions (token_hash);

CREATE TABLE consents (
  id TEXT PRIMARY KEY,
  ticket_code TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  text_version TEXT NOT NULL,
  text_shown TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'done', 'failed')),
  source TEXT NOT NULL CHECK (source IN ('real', 'simulated')),
  media_token TEXT,
  provider_request_id TEXT,
  model TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- One job per session, and at most one claimed job in the whole system.
CREATE UNIQUE INDEX jobs_one_per_session ON jobs (session_id);
CREATE UNIQUE INDEX jobs_one_claimed ON jobs (state) WHERE state = 'claimed';
CREATE INDEX jobs_queue ON jobs (state, source, created_at);
CREATE INDEX jobs_media_token ON jobs (media_token);

CREATE TABLE clips (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  file_key TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('real', 'simulated')),
  created_at TEXT NOT NULL,
  delete_after TEXT NOT NULL
);
CREATE INDEX clips_session ON clips (session_id);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  session_id TEXT,
  kind TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX events_session ON events (session_id, id);
