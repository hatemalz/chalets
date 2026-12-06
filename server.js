'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { openDb } = require('./lib/db');
const { hashPassword, verifyPassword, sha256, newToken, randomPassword } = require('./lib/auth');
const { ALL_PERMS, DEFAULTS, effectivePerms, can, isAdminRole, sanitizePerms } = require('./lib/permissions');
const { validateBooking, validDate, nightsBetween, SOURCES } = require('./lib/validate');
const webpush = require('./lib/webpush');
const messages = require('./lib/messages');

const PUBLIC_DIR = path.join(__dirname, 'public');
const APP_VERSION = require('./package.json').version;
const SESSION_DAYS = 7;

function createApp(opts = {}) {
  const dbFile = opts.dbFile || process.env.DB_FILE || path.join(__dirname, 'data', 'chalets.db');
  if (dbFile !== ':memory:') fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = openDb(dbFile);
  const TZ = opts.tz || process.env.TZ_NAME || 'Asia/Riyadh';
  const allowInsecurePush = !!(opts.allowInsecurePush || process.env.ALLOW_INSECURE_PUSH);
  const trustProxy = !!(opts.trustProxy || process.env.TRUST_PROXY);
  const nowIso = () => new Date().toISOString();
  const todayStr = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());

  // ---------- settings / VAPID ----------
  const getSetting = (k) => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value;
  const setSetting = (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
  let vapid;
  {
    let pub = getSetting('vapid_public'), priv = getSetting('vapid_private');
    if (!pub || !priv) {
      const k = webpush.generateVapidKeys();
      pub = k.publicKey; priv = k.privateKey;
      setSetting('vapid_public', pub); setSetting('vapid_private', priv);
    }
    vapid = { publicKey: pub, privateKey: priv, subject: process.env.VAPID_SUBJECT || 'mailto:admin@example.com' };
  }

  // ---------- bootstrap HOST ----------
  let bootstrapInfo = null;
  if (db.prepare('SELECT COUNT(*) c FROM users').get().c === 0) {
    const username = opts.hostUsername || process.env.HOST_USERNAME || 'host';
    const given = opts.hostPassword || process.env.HOST_PASSWORD;
    const password = given || randomPassword(14);
    db.prepare(`INSERT INTO users(username,password_hash,full_name,role,job_title,permissions,must_change_password,created_at)
                VALUES(?,?,?,?,?,?,?,?)`)
      .run(username, hashPassword(password), process.env.HOST_NAME || 'HOST', 'HOST', 'Owner', '[]', given ? 0 : 1, nowIso());
    bootstrapInfo = { username, password, generated: !given };
  }

  // ---------- helpers ----------
  const log = (user, action, entity, entityId, details = {}) =>
    db.prepare('INSERT INTO activity_log(at,user_id,user_name,action,entity,entity_id,details) VALUES(?,?,?,?,?,?,?)')
      .run(nowIso(), user?.id ?? null, user?.full_name ?? user?.username ?? null, action, entity, entityId ?? null, JSON.stringify(details));

  class HttpError extends Error {
    constructor(status, code, extra) { super(code); this.status = status; this.code = code; this.extra = extra; }
  }
  const E = (status, code, extra) => new HttpError(status, code, extra);

  function userPublic(u) {
    return {
      id: u.id, username: u.username, full_name: u.full_name, role: u.role, job_title: u.job_title,
      permissions: effectivePerms(u), active: !!u.active, notify: !!u.notify, lang: u.lang,
      must_change_password: !!u.must_change_password, created_at: u.created_at, last_login: u.last_login,
    };
  }

  // ---------- realtime (SSE) ----------
  const clients = new Map(); // userId -> Set(res)
  function sseSend(userId, event) {
    const set = clients.get(userId);
    if (!set) return;
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of set) { try { res.write(data); } catch { /* closed */ } }
  }
  function sseBroadcast(event, filter) {
    for (const [uid] of clients) if (!filter || filter(uid)) sseSend(uid, event);
  }
  function sseDrop(userId) {
    const set = clients.get(userId);
    if (!set) return;
    for (const res of set) { try { res.end(); } catch { /* */ } }
    clients.delete(userId);
  }
  const heartbeat = setInterval(() => {
    for (const set of clients.values()) for (const res of set) { try { res.write(': ping\n\n'); } catch { /* */ } }
  }, 25000);
  heartbeat.unref();

  // ---------- push ----------
  const pendingPushes = new Set();
  function isAllowedEndpoint(endpoint) {
    let u;
    try { u = new URL(endpoint); } catch { return false; }
    if (allowInsecurePush) return true;
    if (u.protocol !== 'https:') return false;
    const h = u.hostname;
    if (h === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':') || h.endsWith('.local') || h.endsWith('.internal')) return false;
    return true;
  }
  function pushToUser(userId, payload) {
    const subs = db.prepare('SELECT * FROM push_subscriptions WHERE user_id=?').all(userId);
    for (const sub of subs) {
      const p = webpush.sendPush(sub, payload, vapid)
        .then((r) => { if (r.gone) db.prepare('DELETE FROM push_subscriptions WHERE id=?').run(sub.id); })
        .catch((e) => console.error('[push] failed:', e.message))
        .finally(() => pendingPushes.delete(p));
      pendingPushes.add(p);
    }
  }

  function workerSees(userId, bookingId) {
    const assigned = db.prepare('SELECT COUNT(*) c FROM booking_workers WHERE booking_id=?').get(bookingId).c;
    if (!assigned) return true;
    return !!db.prepare('SELECT 1 FROM booking_workers WHERE booking_id=? AND user_id=?').get(bookingId, userId);
  }

  function notifyBooking(kind, booking, actor) {
    const recips = db.prepare('SELECT * FROM users WHERE active=1 AND notify=1 AND id<>?').all(actor.id)
      .filter((u) => u.role !== 'WORKER' || workerSees(u.id, booking.id));
    for (const u of recips) {
      const { title, body } = messages.build(kind, u.lang, booking, actor.full_name);
      const r = db.prepare('INSERT INTO notifications(user_id,kind,title,body,booking_id,created_at) VALUES(?,?,?,?,?,?)')
        .run(u.id, kind, title, body, booking.id, nowIso());
      sseSend(u.id, { type: 'notify', id: Number(r.lastInsertRowid), kind, title, body, booking_id: booking.id });
      pushToUser(u.id, { title, body, url: '/', tag: `booking-${booking.id}`, lang: u.lang, kind });
    }
  }

  // ---------- bookings ----------
  function bookingRow(id) { return db.prepare('SELECT * FROM bookings WHERE id=?').get(id); }

  function serializeBooking(b, user) {
    const out = {
      id: b.id, guest_name: b.guest_name, chalet: b.chalet, check_in: b.check_in, check_out: b.check_out,
      nights: nightsBetween(b.check_in, b.check_out), notes: b.notes, status: b.status, attendance: b.attendance,
      attendance_by_name: b.attendance_by_name, attendance_at: b.attendance_at,
      price: b.price, // visible to workers too (requested); source & admin fields stay admin-only
    };
    if (can(user, 'phone.view')) out.phone = b.phone;
    if (isAdminRole(user)) {
      out.source = b.source; out.created_by_name = b.created_by_name;
      out.created_at = b.created_at; out.updated_at = b.updated_at;
      out.workers = db.prepare('SELECT user_id FROM booking_workers WHERE booking_id=?').all(b.id).map((r) => r.user_id);
    }
    return out;
  }

  function findConflict(chalet, ci, co, excludeId) {
    return db.prepare(`SELECT id,guest_name,check_in,check_out FROM bookings
      WHERE chalet=? AND status='CONFIRMED' AND id<>? AND check_in<? AND check_out>? LIMIT 1`)
      .get(chalet, excludeId || 0, co, ci);
  }

  function validateWorkers(list) {
    if (list == null) return [];
    if (!Array.isArray(list)) throw E(400, 'validation', { errors: { workers: 'invalid' } });
    const ids = [...new Set(list.map(Number))];
    for (const id of ids) {
      const u = db.prepare("SELECT id FROM users WHERE id=? AND role='WORKER' AND active=1").get(id);
      if (!u) throw E(400, 'validation', { errors: { workers: 'invalid' } });
    }
    return ids;
  }

  const likeEsc = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);

  function listBookings(user, q) {
    const where = [], params = [];
    if (user.role === 'WORKER') {
      where.push("b.status='CONFIRMED'", 'b.check_out >= ?');
      params.push(todayStr());
      where.push(`(NOT EXISTS (SELECT 1 FROM booking_workers w WHERE w.booking_id=b.id)
                   OR EXISTS (SELECT 1 FROM booking_workers w WHERE w.booking_id=b.id AND w.user_id=?))`);
      params.push(user.id);
    } else {
      if (q.q) {
        const like = `%${likeEsc(String(q.q).trim().slice(0, 100))}%`;
        where.push("(b.guest_name LIKE ? ESCAPE '\\' OR b.phone LIKE ? ESCAPE '\\')");
        params.push(like, like);
      }
      if (q.from) { if (!validDate(q.from)) throw E(400, 'validation', { errors: { from: 'invalid' } }); where.push('b.check_out >= ?'); params.push(q.from); }
      if (q.to) { if (!validDate(q.to)) throw E(400, 'validation', { errors: { to: 'invalid' } }); where.push('b.check_in <= ?'); params.push(q.to); }
      if (q.chalet) { const c = Number(q.chalet); if (!Number.isInteger(c) || c < 1 || c > 8) throw E(400, 'validation', { errors: { chalet: 'invalid' } }); where.push('b.chalet=?'); params.push(c); }
      if (q.status) {
        const map = {
          CONFIRMED: "b.status='CONFIRMED'", CANCELLED: "b.status='CANCELLED'",
          PENDING: "b.status='CONFIRMED' AND b.attendance='PENDING'",
          ARRIVED: "b.status='CONFIRMED' AND b.attendance='ARRIVED'",
          NO_SHOW: "b.status='CONFIRMED' AND b.attendance='NO_SHOW'",
        };
        if (!map[q.status]) throw E(400, 'validation', { errors: { status: 'invalid' } });
        where.push(map[q.status]);
      }
    }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const limit = Math.min(Math.max(parseInt(q.limit || '200', 10) || 200, 1), 500);
    const offset = Math.max(parseInt(q.offset || '0', 10) || 0, 0);
    const total = db.prepare(`SELECT COUNT(*) c FROM bookings b ${w}`).get(...params).c;
    const order = user.role === 'WORKER' ? 'b.check_in ASC, b.chalet ASC' : 'b.check_in DESC, b.id DESC';
    const rows = db.prepare(`SELECT b.* FROM bookings b ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, limit, offset);
    return { items: rows.map((b) => serializeBooking(b, user)), total, today: todayStr() };
  }

  function dashboard() {
    const today = todayStr();
    const c = (sql, ...p) => db.prepare(sql).get(...p).c;
    const occupiedRows = db.prepare(`SELECT chalet, guest_name, check_in, check_out, attendance FROM bookings
      WHERE status='CONFIRMED' AND check_in<=? AND check_out>?`).all(today, today);
    const occ = new Map(occupiedRows.map((r) => [r.chalet, r]));
    const chalets = [];
    for (let n = 1; n <= 8; n++) {
      const r = occ.get(n);
      chalets.push(r ? { chalet: n, occupied: true, guest_name: r.guest_name, check_out: r.check_out, attendance: r.attendance } : { chalet: n, occupied: false });
    }
    return {
      today,
      total: c("SELECT COUNT(*) c FROM bookings WHERE status='CONFIRMED'"),
      cancelled: c("SELECT COUNT(*) c FROM bookings WHERE status='CANCELLED'"),
      today_arrivals: c("SELECT COUNT(*) c FROM bookings WHERE status='CONFIRMED' AND check_in=?", today),
      upcoming: c("SELECT COUNT(*) c FROM bookings WHERE status='CONFIRMED' AND check_in>?", today),
      occupied: occupiedRows.length,
      available: 8 - occupiedRows.length,
      arrived: c("SELECT COUNT(*) c FROM bookings WHERE status='CONFIRMED' AND attendance='ARRIVED'"),
      no_show: c("SELECT COUNT(*) c FROM bookings WHERE status='CONFIRMED' AND attendance='NO_SHOW'"),
      pending: c("SELECT COUNT(*) c FROM bookings WHERE status='CONFIRMED' AND attendance='PENDING' AND check_in<=?", today),
      chalets,
    };
  }

  const TRACKED = ['guest_name', 'chalet', 'check_in', 'check_out', 'price', 'phone', 'source', 'notes'];

  function createBooking(user, body) {
    const { errors, value } = validateBooking(body);
    if (Object.keys(errors).length) throw E(400, 'validation', { errors });
    const workers = validateWorkers(body.workers);
    const conflict = findConflict(value.chalet, value.check_in, value.check_out);
    if (conflict) throw E(409, 'overlap', { conflict });
    const ts = nowIso();
    let id;
    try {
      db.exec('BEGIN IMMEDIATE');
      const r = db.prepare(`INSERT INTO bookings(guest_name,chalet,check_in,check_out,price,phone,source,notes,created_by,created_by_name,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(value.guest_name, value.chalet, value.check_in, value.check_out, value.price, value.phone,
        value.source, value.notes, user.id, user.full_name, ts, ts);
      id = Number(r.lastInsertRowid);
      for (const w of workers) db.prepare('INSERT INTO booking_workers(booking_id,user_id) VALUES(?,?)').run(id, w);
      log(user, 'booking.create', 'booking', id, { guest_name: value.guest_name, chalet: value.chalet, check_in: value.check_in, check_out: value.check_out, price: value.price });
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* */ }
      if (String(e.message).includes('OVERLAP')) throw E(409, 'overlap', { conflict: findConflict(value.chalet, value.check_in, value.check_out) });
      throw e;
    }
    const b = bookingRow(id);
    notifyBooking('booking_created', b, user);
    sseBroadcast({ type: 'bookings' });
    return serializeBooking(b, user);
  }

  function updateBooking(user, id, body) {
    const old = bookingRow(id);
    if (!old) throw E(404, 'not_found');
    if (old.status === 'CANCELLED') throw E(409, 'booking_cancelled');
    const { errors, value } = validateBooking(body);
    if (Object.keys(errors).length) throw E(400, 'validation', { errors });
    const workers = body.workers === undefined ? null : validateWorkers(body.workers);
    const conflict = findConflict(value.chalet, value.check_in, value.check_out, id);
    if (conflict) throw E(409, 'overlap', { conflict });
    const changes = {};
    for (const f of TRACKED) if (String(old[f] ?? '') !== String(value[f] ?? '')) changes[f] = [old[f], value[f]];
    let oldWorkers = db.prepare('SELECT user_id FROM booking_workers WHERE booking_id=? ORDER BY user_id').all(id).map((r) => r.user_id);
    if (workers) {
      const a = JSON.stringify(oldWorkers), b2 = JSON.stringify([...workers].sort((x, y) => x - y));
      if (a !== b2) changes.workers = [oldWorkers, workers];
    }
    if (!Object.keys(changes).length) return serializeBooking(old, user);
    const resetAttendance = changes.check_in || changes.check_out || changes.chalet ? old.attendance !== 'PENDING' : false;
    try {
      db.exec('BEGIN IMMEDIATE');
      db.prepare(`UPDATE bookings SET guest_name=?,chalet=?,check_in=?,check_out=?,price=?,phone=?,source=?,notes=?,updated_at=?,
        attendance=CASE WHEN ? THEN 'PENDING' ELSE attendance END,
        attendance_by=CASE WHEN ? THEN NULL ELSE attendance_by END,
        attendance_by_name=CASE WHEN ? THEN NULL ELSE attendance_by_name END,
        attendance_at=CASE WHEN ? THEN NULL ELSE attendance_at END WHERE id=?`)
        .run(value.guest_name, value.chalet, value.check_in, value.check_out, value.price, value.phone, value.source, value.notes, nowIso(),
          +resetAttendance, +resetAttendance, +resetAttendance, +resetAttendance, id);
      if (workers) {
        db.prepare('DELETE FROM booking_workers WHERE booking_id=?').run(id);
        for (const w of workers) db.prepare('INSERT INTO booking_workers(booking_id,user_id) VALUES(?,?)').run(id, w);
      }
      log(user, 'booking.update', 'booking', id, { guest_name: value.guest_name, changes, attendance_reset: resetAttendance });
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* */ }
      if (String(e.message).includes('OVERLAP')) throw E(409, 'overlap', { conflict: findConflict(value.chalet, value.check_in, value.check_out, id) });
      throw e;
    }
    const b = bookingRow(id);
    notifyBooking('booking_updated', b, user);
    sseBroadcast({ type: 'bookings' });
    return serializeBooking(b, user);
  }

  function cancelBooking(user, id) {
    const b = bookingRow(id);
    if (!b) throw E(404, 'not_found');
    if (b.status === 'CANCELLED') throw E(409, 'booking_cancelled');
    db.prepare("UPDATE bookings SET status='CANCELLED', updated_at=? WHERE id=?").run(nowIso(), id);
    log(user, 'booking.cancel', 'booking', id, { guest_name: b.guest_name, chalet: b.chalet, check_in: b.check_in, check_out: b.check_out });
    const nb = bookingRow(id);
    notifyBooking('booking_cancelled', nb, user);
    sseBroadcast({ type: 'bookings' });
    return serializeBooking(nb, user);
  }

  function setAttendance(user, id, status) {
    if (!['ARRIVED', 'NO_SHOW'].includes(status)) throw E(400, 'validation', { errors: { status: 'invalid' } });
    const b = bookingRow(id);
    if (!b) throw E(404, 'not_found');
    if (user.role === 'WORKER' && !workerSees(user.id, id)) throw E(403, 'forbidden');
    if (b.status !== 'CONFIRMED') throw E(409, 'booking_cancelled');
    const ts = nowIso();
    db.prepare('UPDATE bookings SET attendance=?, attendance_by=?, attendance_by_name=?, attendance_at=?, updated_at=? WHERE id=?')
      .run(status, user.id, user.full_name, ts, ts, id);
    log(user, 'booking.attendance', 'booking', id, { guest_name: b.guest_name, chalet: b.chalet, from: b.attendance, to: status });
    const nb = bookingRow(id);
    notifyBooking(`attendance_${status}`, nb, user);
    sseBroadcast({ type: 'bookings' });
    return serializeBooking(nb, user);
  }

  // ---------- users ----------
  function validatePassword(pw) {
    if (typeof pw !== 'string' || pw.length < 8 || pw.length > 128) throw E(400, 'validation', { errors: { password: 'weak' } });
  }
  function createUser(host, body) {
    const errors = {};
    const username = String(body.username ?? '').trim();
    if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) errors.username = 'invalid';
    const full_name = String(body.full_name ?? '').trim();
    if (full_name.length < 2 || full_name.length > 80) errors.full_name = 'invalid';
    if (!['MANAGER', 'WORKER'].includes(body.role)) errors.role = 'invalid';
    if (typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 128) errors.password = 'weak';
    if (Object.keys(errors).length) throw E(400, 'validation', { errors });
    if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) throw E(409, 'username_taken');
    const perms = sanitizePerms(body.role, body.permissions);
    const r = db.prepare(`INSERT INTO users(username,password_hash,full_name,role,job_title,permissions,notify,must_change_password,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(username, hashPassword(body.password), full_name, body.role,
      String(body.job_title ?? '').trim().slice(0, 80), JSON.stringify(perms), body.notify === false ? 0 : 1, 1, nowIso());
    const id = Number(r.lastInsertRowid);
    log(host, 'user.create', 'user', id, { username, role: body.role, full_name });
    sseBroadcast({ type: 'users' }, null);
    return userPublic(db.prepare('SELECT * FROM users WHERE id=?').get(id));
  }

  function updateUser(host, id, body) {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
    if (!u) throw E(404, 'not_found');
    if (u.role === 'HOST') {
      // HOST account can only change display name / job title / notify flag
      const fn = body.full_name != null ? String(body.full_name).trim() : u.full_name;
      if (fn.length < 2 || fn.length > 80) throw E(400, 'validation', { errors: { full_name: 'invalid' } });
      db.prepare('UPDATE users SET full_name=?, job_title=?, notify=? WHERE id=?')
        .run(fn, body.job_title != null ? String(body.job_title).trim().slice(0, 80) : u.job_title, body.notify === undefined ? u.notify : +!!body.notify, id);
      return userPublic(db.prepare('SELECT * FROM users WHERE id=?').get(id));
    }
    const errors = {};
    const full_name = body.full_name != null ? String(body.full_name).trim() : u.full_name;
    if (full_name.length < 2 || full_name.length > 80) errors.full_name = 'invalid';
    const role = body.role ?? u.role;
    if (!['MANAGER', 'WORKER'].includes(role)) errors.role = 'invalid';
    if (Object.keys(errors).length) throw E(400, 'validation', { errors });
    const perms = body.permissions === undefined && role === u.role ? effectivePerms(u) : sanitizePerms(role, body.permissions);
    const active = body.active === undefined ? u.active : +!!body.active;
    const notify = body.notify === undefined ? u.notify : +!!body.notify;
    const job = body.job_title != null ? String(body.job_title).trim().slice(0, 80) : u.job_title;
    db.prepare('UPDATE users SET full_name=?, role=?, job_title=?, permissions=?, active=?, notify=? WHERE id=?')
      .run(full_name, role, job, JSON.stringify(perms), active, notify, id);
    if (!active || role !== u.role) {
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      sseSend(id, { type: 'logout' }); sseDrop(id);
    } else {
      sseSend(id, { type: 'me' });
    }
    log(host, 'user.update', 'user', id, { username: u.username, role, active: !!active, notify: !!notify, permissions: perms });
    sseBroadcast({ type: 'users' });
    return userPublic(db.prepare('SELECT * FROM users WHERE id=?').get(id));
  }

  function deleteUser(host, id) {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
    if (!u) throw E(404, 'not_found');
    if (u.role === 'HOST') throw E(403, 'forbidden');
    sseSend(id, { type: 'logout' }); sseDrop(id);
    db.prepare('DELETE FROM users WHERE id=?').run(id);
    log(host, 'user.delete', 'user', id, { username: u.username, full_name: u.full_name });
    sseBroadcast({ type: 'users' });
    return { ok: true };
  }

  function resetPassword(host, id, body) {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
    if (!u) throw E(404, 'not_found');
    if (u.role === 'HOST') throw E(403, 'forbidden');
    validatePassword(body.password);
    db.prepare('UPDATE users SET password_hash=?, must_change_password=1 WHERE id=?').run(hashPassword(body.password), id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    sseSend(id, { type: 'logout' }); sseDrop(id);
    log(host, 'user.reset_password', 'user', id, { username: u.username });
    return { ok: true };
  }

  // ---------- sessions & rate limit ----------
  const attempts = new Map(); // key -> {count, first}
  const RL_WINDOW = 15 * 60 * 1000;
  const RL_LIMITS = { ip: 60, u: 8 };
  const rlCleanup = setInterval(() => { const n = Date.now(); for (const [k, v] of attempts) if (n - v.first > RL_WINDOW) attempts.delete(k); }, 60000);
  rlCleanup.unref();
  const rlHit = (key) => { const n = Date.now(); const a = attempts.get(key); if (!a || n - a.first > RL_WINDOW) attempts.set(key, { count: 1, first: n }); else a.count++; };
  const rlBlocked = (key) => { const a = attempts.get(key); return !!a && Date.now() - a.first <= RL_WINDOW && a.count >= RL_LIMITS[key.split(':')[0]]; };

  function parseCookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  }
  function isSecure(req) { return opts.secureCookies ?? (process.env.COOKIE_SECURE === '1' || req.headers['x-forwarded-proto'] === 'https'); }
  function setSessionCookie(req, res, token, maxAgeSec) {
    const flags = ['Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSec}`];
    if (isSecure(req)) flags.push('Secure');
    res.setHeader('Set-Cookie', `sid=${token}; ${flags.join('; ')}`);
  }
  function authenticate(req) {
    const token = parseCookies(req).sid;
    if (!token) return null;
    const hash = sha256(token);
    const row = db.prepare(`SELECT u.*, s.expires_at AS s_exp FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND u.active=1`).get(hash);
    if (!row) return null;
    if (row.s_exp < Date.now()) { db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash); return null; }
    if (row.s_exp - Date.now() < (SESSION_DAYS - 1) * 86400000) {
      db.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?').run(Date.now() + SESSION_DAYS * 86400000, hash);
    }
    delete row.s_exp;
    row._tokenHash = hash;
    return row;
  }
  const clientIp = (req) => (trustProxy && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.socket.remoteAddress) || '';

  // ---------- routing ----------
  const routes = [];
  const route = (method, pattern, handler, auth = 'user') => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, auth });
  };
  const requireAdmin = (u) => { if (!isAdminRole(u)) throw E(403, 'forbidden'); };
  const requireHost = (u) => { if (u.role !== 'HOST') throw E(403, 'forbidden'); };
  const requirePerm = (u, p) => { if (!can(u, p)) throw E(403, 'forbidden'); };
  const intParam = (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw E(404, 'not_found'); return n; };

  route('GET', '/api/version', () => ({ version: APP_VERSION }), 'none');
  route('POST', '/api/login', (ctx) => {
    const username = String(ctx.body.username ?? '').trim();
    const password = String(ctx.body.password ?? '');
    const k1 = `ip:${ctx.ip}`, k2 = `u:${username.toLowerCase()}`;
    if (rlBlocked(k1) || rlBlocked(k2)) throw E(429, 'too_many_attempts');
    const u = db.prepare('SELECT * FROM users WHERE username=?').get(username);
    const ok = u ? verifyPassword(password, u.password_hash) : (verifyPassword(password, 'scrypt$00$00'), false);
    if (!u || !ok || !u.active) { rlHit(k1); rlHit(k2); throw E(401, 'invalid_credentials'); }
    attempts.delete(k2);
    const token = newToken();
    db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)').run(sha256(token), u.id, Date.now() + SESSION_DAYS * 86400000, nowIso());
    db.prepare('UPDATE users SET last_login=? WHERE id=?').run(nowIso(), u.id);
    log(u, 'auth.login', 'user', u.id, {});
    setSessionCookie(ctx.req, ctx.res, token, SESSION_DAYS * 86400);
    return { user: userPublic(db.prepare('SELECT * FROM users WHERE id=?').get(u.id)), vapidPublicKey: vapid.publicKey };
  }, 'none');

  route('POST', '/api/logout', (ctx) => {
    db.prepare('DELETE FROM sessions WHERE token_hash=?').run(ctx.user._tokenHash);
    setSessionCookie(ctx.req, ctx.res, '', 0);
    return { ok: true };
  }, 'any');

  route('GET', '/api/me', (ctx) => ({
    user: userPublic(ctx.user), vapidPublicKey: vapid.publicKey, sources: SOURCES, permissionsCatalog: ALL_PERMS,
    unread: db.prepare('SELECT COUNT(*) c FROM notifications WHERE user_id=? AND is_read=0').get(ctx.user.id).c,
    pushDevices: db.prepare('SELECT COUNT(*) c FROM push_subscriptions WHERE user_id=?').get(ctx.user.id).c,
  }), 'any');

  route('PUT', '/api/me/lang', (ctx) => {
    if (!['ar', 'en'].includes(ctx.body.lang)) throw E(400, 'validation', { errors: { lang: 'invalid' } });
    db.prepare('UPDATE users SET lang=? WHERE id=?').run(ctx.body.lang, ctx.user.id);
    return { ok: true };
  }, 'any');

  route('POST', '/api/me/password', (ctx) => {
    const { current, password } = ctx.body;
    if (!verifyPassword(String(current ?? ''), ctx.user.password_hash)) throw E(400, 'validation', { errors: { current: 'wrong' } });
    validatePassword(password);
    if (password === current) throw E(400, 'validation', { errors: { password: 'same' } });
    db.prepare('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?').run(hashPassword(password), ctx.user.id);
    db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(ctx.user.id, ctx.user._tokenHash);
    log(ctx.user, 'user.change_password', 'user', ctx.user.id, {});
    return { ok: true };
  }, 'any');

  route('GET', '/api/dashboard', (ctx) => { requireAdmin(ctx.user); return dashboard(); });
  route('GET', '/api/bookings', (ctx) => listBookings(ctx.user, ctx.query));
  route('POST', '/api/bookings', (ctx) => { requirePerm(ctx.user, 'bookings.create'); return createBooking(ctx.user, ctx.body); });
  route('GET', '/api/bookings/:id', (ctx) => {
    const b = bookingRow(intParam(ctx.params.id));
    if (!b) throw E(404, 'not_found');
    if (ctx.user.role === 'WORKER' && (b.status !== 'CONFIRMED' || !workerSees(ctx.user.id, b.id))) throw E(404, 'not_found');
    return serializeBooking(b, ctx.user);
  });
  route('PUT', '/api/bookings/:id', (ctx) => { requirePerm(ctx.user, 'bookings.edit'); return updateBooking(ctx.user, intParam(ctx.params.id), ctx.body); });
  route('POST', '/api/bookings/:id/cancel', (ctx) => { requirePerm(ctx.user, 'bookings.cancel'); return cancelBooking(ctx.user, intParam(ctx.params.id)); });
  route('POST', '/api/bookings/:id/attendance', (ctx) => { requirePerm(ctx.user, 'attendance.update'); return setAttendance(ctx.user, intParam(ctx.params.id), ctx.body.status); });
  route('GET', '/api/bookings/:id/history', (ctx) => {
    requireAdmin(ctx.user);
    const id = intParam(ctx.params.id);
    if (!bookingRow(id)) throw E(404, 'not_found');
    return { items: db.prepare("SELECT id,at,user_name,action,details FROM activity_log WHERE entity='booking' AND entity_id=? ORDER BY id DESC").all(id).map((r) => ({ ...r, details: JSON.parse(r.details) })) };
  });
  route('GET', '/api/workers', (ctx) => {
    requireAdmin(ctx.user);
    return { items: db.prepare("SELECT id,full_name,job_title FROM users WHERE role='WORKER' AND active=1 ORDER BY full_name").all() };
  });

  route('GET', '/api/users', (ctx) => { requireHost(ctx.user); return { items: db.prepare('SELECT * FROM users ORDER BY role=\'HOST\' DESC, id').all().map(userPublic) }; });
  route('POST', '/api/users', (ctx) => { requireHost(ctx.user); return createUser(ctx.user, ctx.body); });
  route('PUT', '/api/users/:id', (ctx) => { requireHost(ctx.user); return updateUser(ctx.user, intParam(ctx.params.id), ctx.body); });
  route('DELETE', '/api/users/:id', (ctx) => { requireHost(ctx.user); return deleteUser(ctx.user, intParam(ctx.params.id)); });
  route('POST', '/api/users/:id/reset-password', (ctx) => { requireHost(ctx.user); return resetPassword(ctx.user, intParam(ctx.params.id), ctx.body); });

  route('GET', '/api/logs', (ctx) => {
    if (!can(ctx.user, 'logs.view')) throw E(403, 'forbidden');
    const where = [], params = [];
    if (ctx.query.user_id) { where.push('user_id=?'); params.push(Number(ctx.query.user_id)); }
    if (ctx.query.entity && ['booking', 'user'].includes(ctx.query.entity)) { where.push('entity=?'); params.push(ctx.query.entity); }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const limit = Math.min(Math.max(parseInt(ctx.query.limit || '50', 10) || 50, 1), 200);
    const offset = Math.max(parseInt(ctx.query.offset || '0', 10) || 0, 0);
    const total = db.prepare(`SELECT COUNT(*) c FROM activity_log ${w}`).get(...params).c;
    const items = db.prepare(`SELECT * FROM activity_log ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset).map((r) => ({ ...r, details: JSON.parse(r.details) }));
    return { items, total };
  });

  route('GET', '/api/notifications', (ctx) => ({
    items: db.prepare('SELECT id,kind,title,body,booking_id,created_at,is_read FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50').all(ctx.user.id),
    unread: db.prepare('SELECT COUNT(*) c FROM notifications WHERE user_id=? AND is_read=0').get(ctx.user.id).c,
  }));
  route('POST', '/api/notifications/read', (ctx) => { db.prepare('UPDATE notifications SET is_read=1 WHERE user_id=?').run(ctx.user.id); return { ok: true }; });

  route('POST', '/api/push/subscribe', (ctx) => {
    const { endpoint, keys } = ctx.body || {};
    if (typeof endpoint !== 'string' || !keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') throw E(400, 'validation', { errors: { subscription: 'invalid' } });
    if (!isAllowedEndpoint(endpoint)) throw E(400, 'validation', { errors: { subscription: 'invalid_endpoint' } });
    db.prepare(`INSERT INTO push_subscriptions(user_id,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?)
      ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth`).run(ctx.user.id, endpoint, keys.p256dh, keys.auth, nowIso());
    return { ok: true };
  }, 'any');
  route('POST', '/api/push/unsubscribe', (ctx) => {
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?').run(String(ctx.body.endpoint ?? ''), ctx.user.id);
    return { ok: true };
  }, 'any');
  route('POST', '/api/push/test', (ctx) => {
    const m = messages.M[ctx.user.lang] || messages.M.ar;
    pushToUser(ctx.user.id, { title: m.test_title, body: m.test_body, url: '/', tag: 'test', lang: ctx.user.lang });
    return { ok: true, devices: db.prepare('SELECT COUNT(*) c FROM push_subscriptions WHERE user_id=?').get(ctx.user.id).c };
  });

  route('GET', '/api/events', (ctx) => {
    const { res, req, user } = ctx;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    if (!clients.has(user.id)) clients.set(user.id, new Set());
    clients.get(user.id).add(res);
    req.on('close', () => { const s = clients.get(user.id); if (s) { s.delete(res); if (!s.size) clients.delete(user.id); } });
    return null; // handled
  });

  // ---------- http server ----------
  const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  };
  const SEC_HEADERS = {
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  };

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > 100 * 1024) { reject(E(413, 'too_large')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(v && typeof v === 'object' ? v : {}); } catch { reject(E(400, 'bad_json')); }
      });
      req.on('error', reject);
    });
  }

  function serveStatic(req, res, pathname) {
    let rel = decodeURIComponent(pathname);
    if (rel === '/') rel = '/index.html';
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
    let target = file;
    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) target = path.join(PUBLIC_DIR, 'index.html');
    const ext = path.extname(target);
    const headers = { ...SEC_HEADERS, 'Content-Type': MIME[ext] || 'application/octet-stream' };
    headers['Cache-Control'] = ['.html', '.js', '.css', '.webmanifest'].includes(ext) ? 'no-cache' : 'public, max-age=86400';
    if (target.endsWith('sw.js')) headers['Service-Worker-Allowed'] = '/';
    res.writeHead(200, headers);
    const stream = fs.createReadStream(target);
    stream.on('error', () => { if (!res.headersSent) res.writeHead(404); res.end(); });
    stream.pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
        return serveStatic(req, res, url.pathname);
      }
      for (const [k, v] of Object.entries(SEC_HEADERS)) res.setHeader(k, v);
      res.setHeader('Cache-Control', 'no-store');
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) throw E(404, 'not_found');
      const m = url.pathname.match(r.re);
      const params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      // CSRF defence in depth: state-changing requests must be JSON/XHR (SameSite=Strict cookie is the main defence)
      if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'chalets') throw E(403, 'forbidden');
      let user = null;
      if (r.auth !== 'none') {
        user = authenticate(req);
        if (!user) throw E(401, 'unauthorized');
        if (user.must_change_password && r.auth !== 'any') throw E(403, 'must_change_password');
      }
      const body = req.method === 'GET' ? {} : await readBody(req);
      const ctx = { req, res, user, params, body, query: Object.fromEntries(url.searchParams), ip: clientIp(req) };
      const out = r.handler(ctx);
      if (out === null) return; // streaming handler
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out));
    } catch (e) {
      if (res.headersSent) return res.end();
      let status = 500, payload = { error: 'server_error' };
      if (e instanceof HttpError) { status = e.status; payload = { error: e.code, ...(e.extra || {}) }; }
      else console.error('[error]', e);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    }
  });

  async function close() {
    clearInterval(heartbeat); clearInterval(rlCleanup);
    for (const set of clients.values()) for (const r of set) { try { r.end(); } catch { /* */ } }
    await Promise.allSettled([...pendingPushes]);
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    db.close();
  }

  return { server, db, close, bootstrapInfo, vapid, flushPushes: () => Promise.allSettled([...pendingPushes]), todayStr };
}

module.exports = { createApp };

if (require.main === module) {
  const app = createApp();
  const port = Number(process.env.PORT || 3000);
  app.server.listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`Chalets Management System v${APP_VERSION} running on http://localhost:${port}`);
    console.log(`   running from: ${__dirname}`);
    console.log(`   database:     ${process.env.DB_FILE || path.join(__dirname, 'data', 'chalets.db')}`);
    if (app.bootstrapInfo) {
      console.log('------------------------------------------------------------');
      console.log(' First run: HOST account created');
      console.log(`   username: ${app.bootstrapInfo.username}`);
      console.log(`   password: ${app.bootstrapInfo.password}${app.bootstrapInfo.generated ? '   (temporary - you must change it at first login)' : ''}`);
      console.log('------------------------------------------------------------');
    }
  });
  const stop = () => app.close().then(() => process.exit(0));
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
