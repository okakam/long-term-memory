-- Workerだけが使うweb login・telemetryの表(Cloudflare移行Phase 2)。
-- Cloud RunはFirebase Auth・Firestoreを使うので、ルートのsrc/lib/auth/schema.sqlに対応するDDLはない。

-- 一度でもWebでログインしたFirebase user。member追加のemail検索に使う(設計書9章)。emailは小文字で保存する。
CREATE TABLE IF NOT EXISTS users (
  uid TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,
  last_sign_in_at TEXT NOT NULL
);

-- Web session。cookieの平文IDは保存せず、SHA-256のhex(id_hash)だけを持つ。
CREATE TABLE IF NOT EXISTS web_sessions (
  id_hash TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS web_sessions_uid_idx
  ON web_sessions(uid);

-- MCPの利用状況。TelemetryRowと同じ列とexpires_at(tsの400日後)だけを持ち、本文・tool inputを持たない。
CREATE TABLE IF NOT EXISTS telemetry_events (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('tool_call', 'connect')),
  project_id TEXT NOT NULL,
  session_id TEXT,
  user_id TEXT,
  tool TEXT,
  kind TEXT,
  ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
  error_code TEXT,
  duration_ms INTEGER NOT NULL,
  result_count INTEGER,
  result_chars INTEGER,
  maintenance INTEGER NOT NULL CHECK (maintenance IN (0, 1)),
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS telemetry_events_ts_idx
  ON telemetry_events(ts);
CREATE INDEX IF NOT EXISTS telemetry_events_project_ts_idx
  ON telemetry_events(project_id, ts);
CREATE INDEX IF NOT EXISTS telemetry_events_expires_idx
  ON telemetry_events(expires_at);
