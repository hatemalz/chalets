'use strict';
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('HOST','MANAGER','WORKER')),
  job_title TEXT NOT NULL DEFAULT '',
  permissions TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1,
  notify INTEGER NOT NULL DEFAULT 1,
  lang TEXT NOT NULL DEFAULT 'ar',
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_login TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guest_name TEXT NOT NULL,
  chalet INTEGER NOT NULL CHECK (chalet BETWEEN 1 AND 8),
  check_in TEXT NOT NULL,
  check_out TEXT NOT NULL,
  price REAL NOT NULL CHECK (price > 0),
  phone TEXT NOT NULL,
  source TEXT,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','CANCELLED')),
  attendance TEXT NOT NULL DEFAULT 'PENDING' CHECK (attendance IN ('PENDING','ARRIVED','NO_SHOW')),
  attendance_by INTEGER,
  attendance_by_name TEXT,
  attendance_at TEXT,
  created_by INTEGER,
  created_by_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (check_out > check_in)
);
CREATE INDEX IF NOT EXISTS idx_bookings_chalet ON bookings (chalet, check_in, check_out);
CREATE INDEX IF NOT EXISTS idx_bookings_dates ON bookings (check_in, check_out);

-- Database-level protection against double booking (checkout day is free for a new check-in).
CREATE TRIGGER IF NOT EXISTS trg_bookings_no_overlap_ins
BEFORE INSERT ON bookings
WHEN NEW.status = 'CONFIRMED'
BEGIN
  SELECT RAISE(ABORT, 'OVERLAP') WHERE EXISTS (
    SELECT 1 FROM bookings
    WHERE chalet = NEW.chalet AND status = 'CONFIRMED'
      AND check_in < NEW.check_out AND check_out > NEW.check_in);
END;
CREATE TRIGGER IF NOT EXISTS trg_bookings_no_overlap_upd
BEFORE UPDATE ON bookings
WHEN NEW.status = 'CONFIRMED'
BEGIN
  SELECT RAISE(ABORT, 'OVERLAP') WHERE EXISTS (
    SELECT 1 FROM bookings
    WHERE id <> NEW.id AND chalet = NEW.chalet AND status = 'CONFIRMED'
      AND check_in < NEW.check_out AND check_out > NEW.check_in);
END;

CREATE TABLE IF NOT EXISTS booking_workers (
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (booking_id, user_id)
);

CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  user_id INTEGER,
  user_name TEXT,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id INTEGER,
  details TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_log_entity ON activity_log (entity, entity_id);
CREATE INDEX IF NOT EXISTS idx_log_at ON activity_log (at);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  booking_id INTEGER,
  created_at TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications (user_id, id);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

module.exports = { openDb };
