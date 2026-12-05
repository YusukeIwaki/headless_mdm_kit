// Frozen DB schema (ARCHITECTURE §6, §12 rule 1). bun:sqlite, single file.
// Device state is stored as a full snapshot JSON per device (state machine +
// SimOsState + DDM store + pendingResult) so a transition and its retained
// result commit atomically. Relational projections (ddm_* tables etc.) are a
// later refinement behind the repositories.
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS devices (
  udid TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  udid TEXT,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_udid ON events(udid, id DESC);
CREATE TABLE IF NOT EXISTS push_pending (
  token_hex TEXT PRIMARY KEY,
  udid TEXT NOT NULL,
  push_magic TEXT NOT NULL,
  topic TEXT,
  apns_id TEXT,
  received_at TEXT NOT NULL,
  expires_at TEXT
);
CREATE TABLE IF NOT EXISTS push_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hex TEXT, udid TEXT, topic TEXT, apns_id TEXT,
  result TEXT NOT NULL, ts TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS timers (
  id TEXT PRIMARY KEY, udid TEXT NOT NULL, fire_at INTEGER NOT NULL, payload TEXT NOT NULL DEFAULT '{}'
);
-- built-in stub MDM server (§11)
CREATE TABLE IF NOT EXISTS stub_enrollments (
  udid TEXT PRIMARY KEY, token_hex TEXT, push_magic TEXT, topic TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stub_commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  udid TEXT NOT NULL, command_uuid TEXT NOT NULL UNIQUE,
  command TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
  result TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;
