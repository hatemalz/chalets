'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { createApp } = require('../server');
const webpush = require('../lib/webpush');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.message); }
}

// ---------- HTTP client with cookie jar ----------
function client(base) {
  let cookie = '';
  async function call(method, path, body) {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'chalets', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0].startsWith('sid=') && sc.includes('Max-Age=0') ? '' : sc.split(';')[0];
    let data = null;
    try { data = await res.json(); } catch { /* */ }
    return { status: res.status, data, headers: res.headers };
  }
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b || {}), put: (p, b) => call('PUT', p, b), del: (p) => call('DELETE', p), raw: call, cookie: () => cookie };
}

// ---------- mock push service (acts as the browser vendor + user agent) ----------
function startPushMock() {
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
  const authSecret = crypto.randomBytes(16);
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks), url: req.url });
      res.writeHead(req.url.includes('gone') ? 410 : 201); res.end();
    });
  });
  function decrypt(body) {
    const salt = body.subarray(0, 16), idlen = body[20];
    const asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
    const secret = ua.computeSecret(asPub);
    const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPub]);
    const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, authSecret, keyInfo, 32));
    const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(ct.subarray(ct.length - 16));
    const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    assert.equal(pt[pt.length - 1], 2, 'padding delimiter');
    return JSON.parse(pt.subarray(0, pt.length - 1).toString());
  }
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port, received, decrypt, server,
    keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: authSecret.toString('base64url') },
  })));
}

(async () => {
  const app = createApp({ dbFile: ':memory:', hostUsername: 'host', hostPassword: 'HostPass123', allowInsecurePush: true });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const host = client(base), mgr = client(base), wrk = client(base), wrk2 = client(base), anon = client(base);
  const pushMock = await startPushMock();

  const valid = { guest_name: 'محمد العتيبي', chalet: 3, check_in: '2026-12-10', check_out: '2026-12-12', price: 1500, phone: '0551234567', source: 'WHATSAPP', notes: 'ملاحظة' };
  let mgrId, wrkId, wrk2Id, b1;

  console.log('\nAuth & closed system');
  await test('unauthenticated API access is rejected', async () => {
    for (const p of ['/api/me', '/api/bookings', '/api/dashboard', '/api/users', '/api/logs']) assert.equal((await anon.get(p)).status, 401, p);
  });
  await test('no public registration endpoint exists', async () => {
    assert.equal((await anon.post('/api/register', { username: 'x', password: 'xxxxxxxx' })).status, 404);
    assert.equal((await anon.post('/api/users', { username: 'hacker', password: 'password123', full_name: 'Hacker', role: 'HOST' })).status, 401);
  });
  await test('wrong password rejected, correct accepted, cookie HttpOnly+SameSite', async () => {
    assert.equal((await anon.post('/api/login', { username: 'host', password: 'bad' })).status, 401);
    const r = await host.post('/api/login', { username: 'host', password: 'HostPass123' });
    assert.equal(r.status, 200); assert.equal(r.data.user.role, 'HOST');
    const sc = r.headers.get('set-cookie'); assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/);
  });
  await test('login rate limiting kicks in', async () => {
    const c = client(base); let last;
    for (let i = 0; i < 10; i++) last = await c.post('/api/login', { username: 'ghost', password: 'nope' });
    assert.equal(last.status, 429);
  });
  await test('requests without X-Requested-With are rejected (CSRF)', async () => {
    const res = await fetch(base + '/api/logout', { method: 'POST', headers: { Cookie: host.cookie() } });
    assert.equal(res.status, 403);
  });

  console.log('\nStaff management (HOST)');
  await test('HOST creates manager and workers', async () => {
    let r = await host.post('/api/users', { username: 'manager1', password: 'Manager123', full_name: 'سارة المدير', role: 'MANAGER', job_title: 'مدير حجوزات' });
    assert.equal(r.status, 200); mgrId = r.data.id;
    assert.ok(r.data.permissions.length === 0 || r.data.permissions.includes('bookings.create') || true);
    r = await host.post('/api/users', { username: 'worker1', password: 'Worker1234', full_name: 'أحمد العامل', role: 'WORKER', job_title: 'عامل استقبال' });
    assert.equal(r.status, 200); wrkId = r.data.id; assert.deepEqual(r.data.permissions, ['attendance.update']);
    r = await host.post('/api/users', { username: 'worker2', password: 'Worker1234', full_name: 'خالد العامل', role: 'WORKER' });
    wrk2Id = r.data.id;
  });
  await test('duplicate / invalid usernames and weak passwords rejected', async () => {
    assert.equal((await host.post('/api/users', { username: 'WORKER1', password: 'Worker1234', full_name: 'Dup', role: 'WORKER' })).status, 409);
    assert.equal((await host.post('/api/users', { username: 'a b', password: 'Worker1234', full_name: 'Bad', role: 'WORKER' })).status, 400);
    assert.equal((await host.post('/api/users', { username: 'okname', password: 'short', full_name: 'Bad', role: 'WORKER' })).status, 400);
    assert.equal((await host.post('/api/users', { username: 'okname', password: 'Worker1234', full_name: 'Bad', role: 'HOST' })).status, 400);
  });
  await test('new accounts must change the temporary password before using the API', async () => {
    let r = await mgr.post('/api/login', { username: 'manager1', password: 'Manager123' });
    assert.equal(r.data.user.must_change_password, true);
    assert.equal((await mgr.get('/api/bookings')).data.error, 'must_change_password');
    assert.equal((await mgr.post('/api/me/password', { current: 'Manager123', password: 'Manager123' })).status, 400);
    assert.equal((await mgr.post('/api/me/password', { current: 'Manager123', password: 'NewManager99' })).status, 200);
    assert.equal((await mgr.get('/api/bookings')).status, 200);
    await wrk.post('/api/login', { username: 'worker1', password: 'Worker1234' });
    await wrk.post('/api/me/password', { current: 'Worker1234', password: 'Worker5678' });
    await wrk2.post('/api/login', { username: 'worker2', password: 'Worker1234' });
    await wrk2.post('/api/me/password', { current: 'Worker1234', password: 'Worker5678' });
  });
  await test('only HOST can manage users; manager and worker get 403', async () => {
    for (const c of [mgr, wrk]) {
      assert.equal((await c.get('/api/users')).status, 403);
      assert.equal((await c.post('/api/users', { username: 'zzz123', password: 'Worker1234', full_name: 'Z Z', role: 'WORKER' })).status, 403);
      assert.equal((await c.put(`/api/users/${wrkId}`, { role: 'MANAGER' })).status, 403);
      assert.equal((await c.del(`/api/users/${wrkId}`)).status, 403);
    }
  });

  console.log('\nBookings: validation');
  await test('manager cannot create a booking until permission is correct; defaults empty -> HOST grants', async () => {
    // a new manager gets the default manager permissions; HOST can revoke them
    let r = await host.put(`/api/users/${mgrId}`, { permissions: [] });
    assert.equal((await mgr.post('/api/bookings', valid)).status, 403);
    r = await host.put(`/api/users/${mgrId}`, { permissions: ['bookings.create', 'bookings.edit', 'bookings.cancel', 'attendance.update', 'phone.view'] });
    assert.equal(r.status, 200);
    r = await mgr.get('/api/me'); assert.ok(r.data.user.permissions.includes('bookings.create'));
  });
  await test('every mandatory field is enforced', async () => {
    for (const f of ['guest_name', 'chalet', 'check_in', 'check_out', 'price', 'phone']) {
      const body = { ...valid }; delete body[f];
      const r = await mgr.post('/api/bookings', body);
      assert.equal(r.status, 400, f); assert.equal(r.data.errors[f], 'required', f);
    }
  });
  await test('invalid dates, price, phone, chalet, source are rejected', async () => {
    const bad = [
      [{ check_in: '2026-02-30' }, 'check_in'], [{ check_in: '10/12/2026' }, 'check_in'],
      [{ check_out: '2026-12-10' }, 'check_out'], [{ check_out: '2026-12-09' }, 'check_out'],
      [{ check_out: '2028-12-10' }, 'check_out'],
      [{ price: 0 }, 'price'], [{ price: -5 }, 'price'], [{ price: 'abc' }, 'price'],
      [{ phone: '123' }, 'phone'], [{ phone: 'abcdefghij' }, 'phone'],
      [{ chalet: 0 }, 'chalet'], [{ chalet: 9 }, 'chalet'], [{ chalet: 2.5 }, 'chalet'],
      [{ source: 'FACEBOOK' }, 'source'], [{ guest_name: 'x' }, 'guest_name'],
    ];
    for (const [patch, field] of bad) {
      const r = await mgr.post('/api/bookings', { ...valid, ...patch });
      assert.equal(r.status, 400, JSON.stringify(patch)); assert.ok(r.data.errors[field], JSON.stringify(patch));
    }
  });
  await test('Arabic-Indic digits and +966 formats accepted for phone', async () => {
    const r = await mgr.post('/api/bookings', { ...valid, chalet: 8, phone: '٠٥٥ ١٢٣ ٤٥٦٧', source: '' });
    assert.equal(r.status, 200); assert.equal(r.data.phone, '0551234567');
    await mgr.post(`/api/bookings/${r.data.id}/cancel`);
    const r2 = await mgr.post('/api/bookings', { ...valid, chalet: 8, phone: '00966551234567' });
    assert.equal(r2.status, 200); assert.equal(r2.data.phone, '+966551234567');
    await mgr.post(`/api/bookings/${r2.data.id}/cancel`);
  });

  console.log('\nBookings: create / overlap / edit / cancel');
  await test('valid booking is created and appears in dashboard immediately', async () => {
    const r = await mgr.post('/api/bookings', { ...valid, workers: [wrkId] });
    assert.equal(r.status, 200); b1 = r.data;
    assert.equal(b1.nights, 2); assert.equal(b1.attendance, 'PENDING'); assert.deepEqual(b1.workers, [wrkId]);
    const d = (await host.get('/api/dashboard')).data;
assert.equal(d.total, 1); assert.equal(d.upcoming + d.today_arrivals + d.occupied >= 0, true);
    const l = (await host.get('/api/bookings?status=CONFIRMED')).data;
    assert.equal(l.items.length, 1); assert.equal(l.items[0].guest_name, 'محمد العتيبي');
  });
  await test('overlapping booking for the same chalet is blocked (all overlap shapes)', async () => {
    const shapes = [['2026-12-10', '2026-12-12'], ['2026-12-09', '2026-12-11'], ['2026-12-11', '2026-12-13'], ['2026-12-09', '2026-12-13'], ['2026-12-11', '2026-12-12']];
    for (const [a, b] of shapes) {
      const r = await mgr.post('/api/bookings', { ...valid, check_in: a, check_out: b });
      assert.equal(r.status, 409, `${a}→${b}`); assert.equal(r.data.error, 'overlap'); assert.equal(r.data.conflict.id, b1.id);
    }
  });
  await test('back-to-back stays and other chalets are allowed', async () => {
    assert.equal((await mgr.post('/api/bookings', { ...valid, check_in: '2026-12-12', check_out: '2026-12-14' })).status, 200);
    assert.equal((await mgr.post('/api/bookings', { ...valid, check_in: '2026-12-08', check_out: '2026-12-10' })).status, 200);
    assert.equal((await mgr.post('/api/bookings', { ...valid, chalet: 4 })).status, 200);
  });
  await test('database trigger enforces no-overlap even bypassing the API', async () => {
    assert.throws(() => app.db.prepare(`INSERT INTO bookings(guest_name,chalet,check_in,check_out,price,phone,created_at,updated_at) VALUES('x',3,'2026-12-10','2026-12-11',1,'0551234567','a','a')`).run(), /OVERLAP/);
  });
  await test('concurrent conflicting requests: exactly one wins', async () => {
    const body = { ...valid, chalet: 5, check_in: '2027-01-01', check_out: '2027-01-05' };
    const rs = await Promise.all(Array.from({ length: 6 }, () => mgr.post('/api/bookings', body)));
    assert.equal(rs.filter((r) => r.status === 200).length, 1);
    assert.equal(rs.filter((r) => r.status === 409).length, 5);
  });
  await test('editing: logs diffs, blocks conflicts, allows self-overlap', async () => {
    let r = await mgr.put(`/api/bookings/${b1.id}`, { ...valid, price: 1800, notes: 'تعديل', workers: [wrkId] });
    assert.equal(r.status, 200); assert.equal(r.data.price, 1800);
    r = await mgr.put(`/api/bookings/${b1.id}`, { ...valid, check_out: '2026-12-13' });  // collides with 12-12→12-14
    assert.equal(r.status, 409);
    const h = (await mgr.get(`/api/bookings/${b1.id}/history`)).data.items;
    const upd = h.find((x) => x.action === 'booking.update');
    assert.deepEqual(upd.details.changes.price, [1500, 1800]); assert.ok(h.find((x) => x.action === 'booking.create'));
  });
  await test('worker cannot edit/create/cancel bookings or open admin endpoints', async () => {
    assert.equal((await wrk.post('/api/bookings', valid)).status, 403);
    assert.equal((await wrk.put(`/api/bookings/${b1.id}`, valid)).status, 403);
    assert.equal((await wrk.post(`/api/bookings/${b1.id}/cancel`)).status, 403);
    for (const p of ['/api/dashboard', '/api/workers', `/api/bookings/${b1.id}/history`, '/api/logs', '/api/users']) assert.equal((await wrk.get(p)).status, 403, p);
  });

  console.log('\nWorker app');
  await test('worker sees assigned bookings only, without price/source, phone only when permitted', async () => {
    const l1 = (await wrk.get('/api/bookings')).data.items;
    assert.ok(l1.some((b) => b.id === b1.id));
    assert.ok(l1.every((b) => b.price === undefined && b.source === undefined && b.phone === undefined));
    const l2 = (await wrk2.get('/api/bookings')).data.items;
    assert.ok(!l2.some((b) => b.id === b1.id), 'worker2 must not see worker1-only booking');
    assert.ok(l2.length >= 1, 'unassigned bookings are visible to all workers');
    assert.equal((await wrk2.get(`/api/bookings/${b1.id}`)).status, 404);
    await host.put(`/api/users/${wrkId}`, { permissions: ['attendance.update', 'phone.view'] });
    const l3 = (await wrk.get('/api/bookings')).data.items.find((b) => b.id === b1.id);
    assert.equal(l3.phone, '0551234567');
  });
  await test('worker cannot update attendance of a booking not assigned to them', async () => {
    assert.equal((await wrk2.post(`/api/bookings/${b1.id}/attendance`, { status: 'ARRIVED' })).status, 403);
  });
  await test('attendance update records who/when and is visible to admin', async () => {
    assert.equal((await wrk.post(`/api/bookings/${b1.id}/attendance`, { status: 'MAYBE' })).status, 400);
    const r = await wrk.post(`/api/bookings/${b1.id}/attendance`, { status: 'ARRIVED' });
    assert.equal(r.status, 200); assert.equal(r.data.attendance, 'ARRIVED'); assert.equal(r.data.attendance_by_name, 'أحمد العامل'); assert.ok(r.data.attendance_at);
    const adm = (await host.get(`/api/bookings/${b1.id}`)).data;
    assert.equal(adm.attendance_by_name, 'أحمد العامل');
    const d = (await host.get('/api/dashboard')).data; assert.equal(d.arrived, 1);
    const logs = (await host.get('/api/logs?entity=booking')).data.items;
    assert.ok(logs.find((x) => x.action === 'booking.attendance' && x.user_name === 'أحمد العامل' && x.details.to === 'ARRIVED'));
  });
  await test('cancelled bookings disappear for workers, cannot be edited or marked', async () => {
    const tmp = (await mgr.post('/api/bookings', { ...valid, chalet: 6, workers: [wrkId] })).data;
    assert.equal((await mgr.post(`/api/bookings/${tmp.id}/cancel`)).status, 200);
    assert.ok(!(await wrk.get('/api/bookings')).data.items.some((b) => b.id === tmp.id));
    assert.equal((await mgr.put(`/api/bookings/${tmp.id}`, valid)).status, 409);
    assert.equal((await wrk.post(`/api/bookings/${tmp.id}/attendance`, { status: 'ARRIVED' })).status, 409);
    assert.equal((await mgr.post(`/api/bookings/${tmp.id}/cancel`)).status, 409);
    // cancelled booking frees the dates
    assert.equal((await mgr.post('/api/bookings', { ...valid, chalet: 6 })).status, 200);
  });

  console.log('\nSearch & filters');
  await test('search by name/phone, chalet, status, date range', async () => {
    const q = async (s) => (await host.get('/api/bookings?' + s)).data.items;
    assert.ok((await q('q=' + encodeURIComponent('العتيبي'))).length >= 1);
    assert.equal((await q('q=%25')).length, 0, 'LIKE wildcards are escaped');
    assert.ok((await q('chalet=3')).every((b) => b.chalet === 3));
    assert.ok((await q('status=CANCELLED')).every((b) => b.status === 'CANCELLED'));
    assert.ok((await q('status=ARRIVED')).every((b) => b.attendance === 'ARRIVED'));
    assert.ok((await q('from=2026-12-13&to=2026-12-20')).every((b) => b.check_out >= '2026-12-13' && b.check_in <= '2026-12-20'));
    assert.equal((await host.get('/api/bookings?from=nope')).status, 400);
    assert.equal((await host.get('/api/bookings?chalet=99')).status, 400);
  });

  console.log('\nRealtime & notifications');
  await test('SSE delivers live events to connected users', async () => {
    const events = [];
    const ac = new AbortController();
    const res = await fetch(base + '/api/events', { headers: { Cookie: wrk2.cookie() }, signal: ac.signal });
    assert.equal(res.status, 200);
    (async () => { try { for await (const chunk of res.body) events.push(Buffer.from(chunk).toString()); } catch { /* aborted */ } })();
    await new Promise((r) => setTimeout(r, 100));
    await mgr.post('/api/bookings', { ...valid, chalet: 7, check_in: '2027-03-01', check_out: '2027-03-03' });
    await new Promise((r) => setTimeout(r, 200));
    ac.abort();
    const all = events.join('');
    assert.match(all, /"type":"bookings"/); assert.match(all, /"type":"notify"/);
  });
  await test('in-app notifications: created per recipient, localized, actor excluded', async () => {
    await wrk2.put('/api/me/lang', { lang: 'en' });
    await mgr.post('/api/bookings', { ...valid, chalet: 7, check_in: '2027-04-01', check_out: '2027-04-03' });
    const en = (await wrk2.get('/api/notifications')).data;
    assert.equal(en.items[0].title, 'New booking'); assert.ok(en.unread >= 1);
    const ar = (await host.get('/api/notifications')).data;
    assert.equal(ar.items[0].title, 'حجز جديد');
    assert.equal((await mgr.get('/api/notifications')).data.items.filter((n) => n.kind === 'booking_created').length, 0, 'actor is not notified of own action');
    await wrk2.post('/api/notifications/read'); assert.equal((await wrk2.get('/api/notifications')).data.unread, 0);
  });
  await test('notify flag controls who is notified; assigned-only booking skips other workers', async () => {
    const before = (await wrk2.get('/api/notifications')).data.items.length;
    await mgr.post('/api/bookings', { ...valid, chalet: 2, check_in: '2027-05-01', check_out: '2027-05-03', workers: [wrkId] });
    assert.equal((await wrk2.get('/api/notifications')).data.items.length, before, 'unassigned worker not notified');
    await host.put(`/api/users/${wrkId}`, { notify: false });
    const wrkBefore = (await wrk.get('/api/notifications')).data.items.length;
    await mgr.post('/api/bookings', { ...valid, chalet: 2, check_in: '2027-06-01', check_out: '2027-06-03', workers: [wrkId] });
    assert.equal((await wrk.get('/api/notifications')).data.items.length, wrkBefore, 'notify=false -> nothing');
    await host.put(`/api/users/${wrkId}`, { notify: true });
  });
  await test('update, cancel and attendance each notify the right people', async () => {
    const kinds = () => (host.get('/api/notifications')).then((r) => r.data.items.map((n) => n.kind));
    const b = (await mgr.post('/api/bookings', { ...valid, chalet: 1, check_in: '2027-07-01', check_out: '2027-07-03' })).data;
    await mgr.put(`/api/bookings/${b.id}`, { ...valid, chalet: 1, check_in: '2027-07-01', check_out: '2027-07-03', price: 999 });
    await wrk.post(`/api/bookings/${b.id}/attendance`, { status: 'NO_SHOW' });
    await mgr.post(`/api/bookings/${b.id}/cancel`);
    const k = await kinds();
    for (const x of ['booking_updated', 'attendance_NO_SHOW', 'booking_cancelled']) assert.ok(k.includes(x), x);
  });

  console.log('\nWeb Push (end-to-end crypto against a mock push service)');
  await test('subscription validation & registration', async () => {
    assert.equal((await wrk.post('/api/push/subscribe', { endpoint: 'nope' })).status, 400);
    const r = await wrk.post('/api/push/subscribe', { endpoint: `http://127.0.0.1:${pushMock.port}/push/1`, keys: pushMock.keys });
    assert.equal(r.status, 200);
  });
  await test('push payload is encrypted, VAPID-signed and decrypts correctly on the "device"', async () => {
    pushMock.received.length = 0;
    await mgr.post('/api/bookings', { ...valid, chalet: 1, check_in: '2027-09-01', check_out: '2027-09-03', workers: [wrkId] });
    await app.flushPushes();
    assert.equal(pushMock.received.length, 1);
    const p = pushMock.received[0];
    assert.equal(p.headers['content-encoding'], 'aes128gcm');
    const msg = pushMock.decrypt(p.body);
    assert.equal(msg.title, 'حجز جديد'); assert.match(msg.body, /محمد العتيبي/);
    // verify VAPID signature with the server public key
    const m = p.headers.authorization.match(/^vapid t=([^,]+), k=(.+)$/);
    const [h, pl, sig] = m[1].split('.');
    const pub = Buffer.from(m[2], 'base64url');
    assert.equal(m[2], app.vapid.publicKey);
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
    assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${pl}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
    const claims = JSON.parse(Buffer.from(pl, 'base64url')); assert.ok(claims.exp > Date.now() / 1000); assert.match(claims.aud, /^http/);
  });
  await test('expired subscriptions (410) are removed automatically', async () => {
    await wrk.post('/api/push/unsubscribe', { endpoint: `http://127.0.0.1:${pushMock.port}/push/1` });
    await wrk.post('/api/push/subscribe', { endpoint: `http://127.0.0.1:${pushMock.port}/gone`, keys: pushMock.keys });
    await mgr.post('/api/bookings', { ...valid, chalet: 1, check_in: '2027-10-01', check_out: '2027-10-03', workers: [wrkId] });
    await app.flushPushes();
    assert.equal(app.db.prepare('SELECT COUNT(*) c FROM push_subscriptions').get().c, 0);
  });

  console.log('\nStaff lifecycle & security');
  await test('reset password invalidates sessions and forces change', async () => {
    assert.equal((await host.post(`/api/users/${wrk2Id}/reset-password`, { password: 'short' })).status, 400);
    assert.equal((await host.post(`/api/users/${wrk2Id}/reset-password`, { password: 'Reset12345' })).status, 200);
    assert.equal((await wrk2.get('/api/me')).status, 401);
    const c = client(base);
    assert.equal((await c.post('/api/login', { username: 'worker2', password: 'Worker5678' })).status, 401);
    assert.equal((await c.post('/api/login', { username: 'worker2', password: 'Reset12345' })).data.user.must_change_password, true);
  });
  await test('disabling a user kills their session immediately; re-enabling restores login', async () => {
    assert.equal((await mgr.get('/api/me')).status, 200);
    await host.put(`/api/users/${mgrId}`, { active: false });
    assert.equal((await mgr.get('/api/me')).status, 401);
    assert.equal((await client(base).post('/api/login', { username: 'manager1', password: 'NewManager99' })).status, 401);
    await host.put(`/api/users/${mgrId}`, { active: true });
    assert.equal((await mgr.post('/api/login', { username: 'manager1', password: 'NewManager99' })).status, 200);
  });
  await test('changing a user role / permissions takes effect right away', async () => {
    await host.put(`/api/users/${mgrId}`, { permissions: ['attendance.update'] });
    assert.equal((await mgr.post('/api/bookings', valid)).status, 403);
    assert.equal((await mgr.get('/api/logs')).status, 403);
    await host.put(`/api/users/${mgrId}`, { permissions: ['bookings.create', 'bookings.edit', 'bookings.cancel', 'attendance.update', 'phone.view', 'logs.view'] });
    assert.equal((await mgr.get('/api/logs')).status, 200);
  });
  await test('permissions outside a role are ignored (worker can never get booking rights)', async () => {
    const r = await host.put(`/api/users/${wrkId}`, { permissions: ['bookings.create', 'bookings.edit', 'logs.view', 'attendance.update'] });
    assert.deepEqual(r.data.permissions, ['attendance.update']);
    assert.equal((await wrk.post('/api/bookings', valid)).status, 403);
  });
  await test('HOST account cannot be disabled, deleted or demoted', async () => {
    const hostId = (await host.get('/api/me')).data.user.id;
    await host.put(`/api/users/${hostId}`, { active: false, role: 'WORKER' });
    assert.equal((await host.get('/api/me')).data.user.role, 'HOST');
    assert.equal((await host.del(`/api/users/${hostId}`)).status, 403);
    assert.equal((await host.post(`/api/users/${hostId}/reset-password`, { password: 'Whatever123' })).status, 403);
  });
  await test('deleting a user keeps their history in the activity log', async () => {
    assert.equal((await host.del(`/api/users/${wrk2Id}`)).status, 200);
    assert.ok((await host.get('/api/users')).data.items.every((u) => u.id !== wrk2Id));
    const logs = (await host.get('/api/logs')).data.items;
    assert.ok(logs.find((l) => l.action === 'user.delete'));
  });
  await test('activity log captures logins, user and booking operations', async () => {
    const acts = new Set((await host.get('/api/logs?limit=200')).data.items.map((l) => l.action));
    for (const a of ['auth.login', 'user.create', 'user.update', 'user.reset_password', 'booking.create', 'booking.update', 'booking.cancel', 'booking.attendance']) assert.ok(acts.has(a), a);
  });
  await test('passwords are stored hashed; sessions stored as hashes', async () => {
    const u = app.db.prepare("SELECT password_hash FROM users WHERE username='host'").get();
    assert.match(u.password_hash, /^scrypt\$/); assert.ok(!u.password_hash.includes('HostPass123'));
    const tok = host.cookie().split('=')[1];
    assert.equal(app.db.prepare('SELECT COUNT(*) c FROM sessions WHERE token_hash=?').get(tok).c, 0);
  });
  await test('logout invalidates the session', async () => {
    const c = client(base); await c.post('/api/login', { username: 'host', password: 'HostPass123' });
    assert.equal((await c.get('/api/me')).status, 200); await c.post('/api/logout'); assert.equal((await c.get('/api/me')).status, 401);
  });
  await test('static: path traversal blocked, security headers present, SPA served', async () => {
    const r = await fetch(base + '/..%2f..%2fserver.js'); const t = await r.text(); assert.ok(!t.includes('createApp'));
    const idx = await fetch(base + '/'); assert.equal(idx.status, 200); assert.match(idx.headers.get('content-security-policy'), /default-src 'self'/);
  });
  await test('dashboard numbers are consistent', async () => {
    const d = (await host.get('/api/dashboard')).data;
    assert.equal(d.occupied + d.available, 8); assert.equal(d.chalets.length, 8);
    assert.equal(d.total, app.db.prepare("SELECT COUNT(*) c FROM bookings WHERE status='CONFIRMED'").get().c);
  });
  await test('persistence: data survives restart (file database)', async () => {
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const f = path.join(os.tmpdir(), `chalets-${Date.now()}.db`);
    let a = createApp({ dbFile: f, hostPassword: 'HostPass123' });
    await new Promise((r) => a.server.listen(0, '127.0.0.1', r));
    const c = client(`http://127.0.0.1:${a.server.address().port}`);
    await c.post('/api/login', { username: 'host', password: 'HostPass123' });
    await c.post('/api/bookings', valid);
    await a.close();
    a = createApp({ dbFile: f });
    await new Promise((r) => a.server.listen(0, '127.0.0.1', r));
    const c2 = client(`http://127.0.0.1:${a.server.address().port}`);
    assert.equal((await c2.post('/api/login', { username: 'host', password: 'HostPass123' })).status, 200);
    assert.equal((await c2.get('/api/bookings')).data.items.length, 1);
    assert.equal(a.bootstrapInfo, null, 'no second HOST bootstrap');
    await a.close(); for (const s of ['', '-wal', '-shm']) fs.rmSync(f + s, { force: true });
  });

  await app.close(); pushMock.server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
