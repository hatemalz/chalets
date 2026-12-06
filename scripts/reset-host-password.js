'use strict';
// Recover access when the HOST password is forgotten. Run ON THE SERVER/COMPUTER that holds the database:
//   node --no-warnings scripts/reset-host-password.js "NewPassword123"
// Optional: DB_FILE=/path/chalets.db (defaults to ./data/chalets.db), HOST_USERNAME=host
const path = require('node:path');
const { openDb } = require('../lib/db');
const { hashPassword } = require('../lib/auth');

const password = process.argv[2] || process.env.NEW_PASSWORD;
if (!password || password.length < 8) { console.error('Usage: node --no-warnings scripts/reset-host-password.js "NewPassword" (min 8 characters)'); process.exit(1); }
const dbFile = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'chalets.db');
if (!require('node:fs').existsSync(dbFile)) { console.error('Database not found: ' + dbFile); process.exit(1); }
const db = openDb(dbFile);
const host = process.env.HOST_USERNAME
  ? db.prepare("SELECT * FROM users WHERE username=? AND role='HOST'").get(process.env.HOST_USERNAME)
  : db.prepare("SELECT * FROM users WHERE role='HOST' ORDER BY id LIMIT 1").get();
if (!host) { console.error('No HOST account found in ' + dbFile); process.exit(1); }
db.prepare('UPDATE users SET password_hash=?, must_change_password=0, active=1 WHERE id=?').run(hashPassword(password), host.id);
db.prepare('DELETE FROM sessions WHERE user_id=?').run(host.id);
db.prepare('INSERT INTO activity_log(at,user_id,user_name,action,entity,entity_id,details) VALUES(?,?,?,?,?,?,?)')
  .run(new Date().toISOString(), host.id, host.full_name, 'user.host_password_recovery', 'user', host.id, JSON.stringify({ via: 'local script' }));
console.log(`OK. HOST account "${host.username}" now uses the new password. All its sessions were signed out.`);
