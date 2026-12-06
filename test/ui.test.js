'use strict';
// End-to-end browser test (Chromium via Playwright). Run: NODE_PATH=$(npm root -g) node test/ui.test.js
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { createApp } = require('../server');

const SHOTS = process.env.SHOTS || path.join(__dirname, '..', 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0, failed = 0;
let pagesForDebug = [];
async function step(name, fn) { try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; for (const [i, pg] of pagesForDebug.entries()) { try { await pg.screenshot({ path: `${SHOTS}/FAIL-${failed}-${i}.png` }); } catch { /* */ } } console.log('  ✗', name, '\n     ', e.message.split('\n').slice(0, 4).join('\n      ')); } }

(async () => {
  const app = createApp({ dbFile: ':memory:', hostUsername: 'host', hostPassword: 'HostPass123', allowInsecurePush: true });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const browser = await chromium.launch();
  const errors = [];
  const watch = (page, tag) => {
    page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/Failed to load resource/.test(m.text())) errors.push(`${tag}: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`${tag} pageerror: ${e.message}`));
  };

  // --- seed staff via API (as HOST) to keep the UI test focused
  const api = async (ctx, method, p, body) => { const r = await ctx.request.fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'chalets' }, data: body }); return r.json(); };

  const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'ar-SA' });
  const admin = await adminCtx.newPage(); watch(admin, 'admin'); pagesForDebug.push(admin);
  await admin.goto(base);

  await step('login page is Arabic + RTL by default', async () => {
    assert.equal(await admin.getAttribute('html', 'dir'), 'rtl'); assert.equal(await admin.getAttribute('html', 'lang'), 'ar');
    assert.match(await admin.textContent('h1'), /نظام إدارة الأكواخ/);
    await admin.screenshot({ path: `${SHOTS}/01-login-ar.png` });
  });
  await step('wrong password shows an error, correct password enters dashboard', async () => {
    await admin.fill('input[name=username]', 'host'); await admin.fill('input[name=password]', 'wrong'); await admin.click('button[type=submit]');
    await admin.waitForSelector('.alert.err:not(.hidden)');
    await admin.fill('input[name=password]', 'HostPass123'); await admin.click('button[type=submit]');
    await admin.waitForSelector('#create-booking');
  });

  await step('dashboard shows stat tiles, 8 chalets and the create button', async () => {
    assert.equal(await admin.locator('.stat').count(), 8);
    assert.equal(await admin.locator('.chalet').count(), 8);
    assert.match(await admin.textContent('#create-booking'), /إنشاء حجز \+/);
  });

  // create staff through the UI
  await step('HOST creates a worker from the Staff screen (UI)', async () => {
    await admin.click('.nav button:has-text("الموظفون")');
    await admin.click('#add-staff');
    await admin.fill('input[name=full_name]', 'أحمد العامل'); await admin.fill('input[name=username]', 'ahmad'); await admin.fill('input[name=password]', 'Worker1234');
    await admin.selectOption('select[name=role]', 'WORKER');
    await admin.click('button[form=user-form]');
    await admin.waitForSelector('.ucard[data-user=ahmad]');
    await admin.screenshot({ path: `${SHOTS}/02-staff.png` });
  });

  await step('create-booking form: empty submit shows field errors and does not save', async () => {
    await admin.click('.nav button:has-text("لوحة التحكم")');
    await admin.click('#create-booking');
    await admin.click('button[form=booking-form]');
    const n = await admin.locator('.modal .field.err').count();
    assert.ok(n >= 5, `expected >=5 field errors, got ${n}`);
    assert.equal((await api(adminCtx, 'GET', '/api/bookings')).items.length, 0);
    await admin.screenshot({ path: `${SHOTS}/03-booking-form-errors.png` });
  });
  await step('bad phone / reversed dates are rejected client-side', async () => {
    await admin.fill('input[name=guest_name]', 'محمد العتيبي'); await admin.selectOption('select[name=chalet]', '3');
    await admin.fill('input[name=check_in]', '2026-12-10'); await admin.fill('input[name=check_out]', '2026-12-09');
    await admin.fill('input[name=price]', '1500'); await admin.fill('input[name=phone]', '12');
    await admin.click('button[form=booking-form]');
    assert.equal(await admin.locator('.modal .field[data-field=phone].err').count(), 1);
    assert.equal(await admin.locator('.modal .field[data-field=check_out].err').count(), 1);
  });
  await step('valid booking is saved and appears immediately in the list', async () => {
    await admin.fill('input[name=check_out]', '2026-12-12'); await admin.fill('input[name=phone]', '0551234567');
    await admin.selectOption('select[name=source]', 'WHATSAPP'); await admin.fill('textarea[name=notes]', 'وصول متأخر');
    await admin.click('button[form=booking-form]');
    await admin.waitForSelector('.brow[data-id]');
    assert.match(await admin.textContent('.brow .name'), /محمد العتيبي/);
    assert.equal(await admin.locator('.modal').count(), 0);
    await admin.screenshot({ path: `${SHOTS}/04-dashboard-ar.png`, fullPage: true });
  });
  await step('overlapping booking is blocked with a clear message', async () => {
    await admin.click('#create-booking');
    await admin.fill('input[name=guest_name]', 'زائر آخر'); await admin.selectOption('select[name=chalet]', '3');
    await admin.fill('input[name=check_in]', '2026-12-11'); await admin.fill('input[name=check_out]', '2026-12-13');
    await admin.fill('input[name=price]', '900'); await admin.fill('input[name=phone]', '0507654321');
    await admin.click('button[form=booking-form]');
    await admin.waitForSelector('.modal .alert.err:not(.hidden)');
    assert.match(await admin.textContent('.modal .alert.err'), /محمد العتيبي/);
    await admin.screenshot({ path: `${SHOTS}/05-overlap.png` });
    await admin.keyboard.press('Escape');
  });

  // worker on a phone
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 800 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ar-SA' });
  const worker = await phoneCtx.newPage(); watch(worker, 'worker');
  await step('worker logs in, is forced to change the temporary password', async () => {
    await worker.goto(base);
    await worker.fill('input[name=username]', 'ahmad'); await worker.fill('input[name=password]', 'Worker1234'); await worker.click('button[type=submit]');
    await worker.waitForSelector('text=تغيير كلمة المرور مطلوب');
    const inputs = worker.locator('input[type=password]');
    await inputs.nth(0).fill('Worker1234'); await inputs.nth(1).fill('Worker5678'); await worker.click('button[type=submit]');
    await worker.waitForSelector('.wtabs');
  });
  await step('worker app has no admin screens; sees only worker UI', async () => {
    assert.equal(await worker.locator('#create-booking').count(), 0);
    assert.equal(await worker.locator('.stat').count(), 0);
    const r = await worker.evaluate(async () => (await fetch('/api/dashboard', { credentials: 'same-origin' })).status);
    assert.equal(r, 403);
  });
  await step('new booking reaches the worker LIVE (no reload) with a notification toast', async () => {
    await admin.click('#create-booking');
    await admin.fill('input[name=guest_name]', 'سعد القحطاني'); await admin.selectOption('select[name=chalet]', '5');
    const today = app.todayStr();
    await admin.fill('input[name=check_in]', today); await admin.fill('input[name=check_out]', new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10));
    await admin.fill('input[name=price]', '2000'); await admin.fill('input[name=phone]', '0561112222'); await admin.fill('textarea[name=notes]', 'يحتاج سرير إضافي');
    await admin.click('button[form=booking-form]');
    await worker.waitForSelector('.toast >> text=حجز جديد', { timeout: 5000 });
    await worker.waitForSelector('.wcard:has-text("سعد القحطاني")');
    await worker.screenshot({ path: `${SHOTS}/06-worker-ar.png` });
  });
  await step('worker card shows required details, no price; big green/red buttons', async () => {
    const card = worker.locator('.wcard:has-text("سعد القحطاني")');
    const txt = await card.textContent();
    assert.match(txt, /5/); assert.match(txt, /يحتاج سرير إضافي/); assert.ok(!/2,?000/.test(txt), 'price must not be visible to workers');
    assert.equal(await card.locator('a[href^="tel:"]').count(), 0, 'phone hidden until HOST allows it');
    const yes = await card.locator('.wbtn.yes').evaluate((e) => getComputedStyle(e).backgroundColor);
    const no = await card.locator('.wbtn.no').evaluate((e) => getComputedStyle(e).backgroundColor);
    assert.equal(yes, 'rgb(22, 163, 74)'); assert.equal(no, 'rgb(220, 38, 38)');
    const box = await card.locator('.wbtn.yes').boundingBox(); assert.ok(box.height >= 56, 'touch target >= 56px');
  });
  await step('HOST grants phone visibility → worker sees a tap-to-call link', async () => {
    const users = (await api(adminCtx, 'GET', '/api/users')).items; const a = users.find((u) => u.username === 'ahmad');
    await api(adminCtx, 'PUT', `/api/users/${a.id}`, { permissions: ['attendance.update', 'phone.view'] });
    await worker.reload(); await worker.waitForSelector('.wcard');
    assert.match(await worker.getAttribute('.wcard:has-text("سعد") a[href^="tel:"]', 'href'), /tel:0561112222/);
  });
  await step('worker taps "حضر" → admin dashboard updates live with worker name', async () => {
    await worker.click('.wcard:has-text("سعد القحطاني") .wbtn.yes');
    await worker.waitForSelector('.wcard:has-text("سعد القحطاني") .wbtn.yes.on');
    await admin.waitForSelector('.brow:has-text("سعد القحطاني") .badge.green', { timeout: 5000 });
    assert.match(await admin.textContent('.brow:has-text("سعد القحطاني") .c-status'), /أحمد العامل/);
    assert.equal(await admin.textContent('[data-stat=stat_arrived] .n'), '1');
    await admin.screenshot({ path: `${SHOTS}/07-admin-after-attendance.png`, fullPage: true });
  });
  await step('worker taps "لم يحضر" → status flips to red everywhere', async () => {
    await worker.click('.wcard:has-text("سعد القحطاني") .wbtn.no');
    await admin.waitForSelector('.brow:has-text("سعد القحطاني") .badge.red', { timeout: 5000 });
    assert.equal(await admin.textContent('[data-stat=stat_no_show] .n'), '1');
  });

  await step('language switch: English + LTR everywhere, persisted after reload', async () => {
    await admin.click('.topbar .btn.sm:has-text("English")');
    assert.equal(await admin.getAttribute('html', 'dir'), 'ltr'); assert.equal(await admin.getAttribute('html', 'lang'), 'en');
    assert.match(await admin.textContent('#create-booking'), /Create booking \+/);
    assert.match(await admin.textContent('.nav'), /Dashboard/); assert.match(await admin.textContent('.stats'), /Total bookings/);
    await admin.screenshot({ path: `${SHOTS}/08-dashboard-en.png`, fullPage: true });
    await admin.reload(); await admin.waitForSelector('#create-booking');
    assert.equal(await admin.getAttribute('html', 'dir'), 'ltr');
    await admin.click('#create-booking'); await admin.click('button[form=booking-form]');
    assert.match(await admin.textContent('.modal .field.err .msg'), /required/i);
    await admin.keyboard.press('Escape');
  });
  await step('worker UI in English too', async () => {
    await worker.click('.topbar .btn.sm:has-text("English")');
    assert.match(await worker.textContent('.wbtns'), /Arrived/); assert.match(await worker.textContent('.wbtns'), /No-show/);
    await worker.screenshot({ path: `${SHOTS}/09-worker-en.png` });
    await worker.click('.topbar .btn.sm:has-text("العربية")');
  });

  await step('filters: by chalet, status, search', async () => {
    await admin.selectOption('.filters select >> nth=0', '5');
    await admin.waitForFunction(() => document.querySelectorAll('.brow').length === 1);
    await admin.selectOption('.filters select >> nth=0', '');
    await admin.selectOption('.filters select >> nth=1', 'NO_SHOW');
    await admin.waitForFunction(() => document.querySelectorAll('.brow').length === 1);
    await admin.selectOption('.filters select >> nth=1', '');
    await admin.fill('input[type=search]', 'العتيبي');
    await admin.waitForFunction(() => document.querySelectorAll('.brow').length === 1 && document.querySelector('.brow .name').textContent.includes('العتيبي'));
  });
  await step('edit booking from UI + history shows the change', async () => {
    await admin.click('.brow:has-text("العتيبي") [data-act=edit]');
    await admin.fill('input[name=price]', '1750'); await admin.click('button[form=booking-form]');
    await admin.waitForFunction(() => document.querySelector('.brow .c-price')?.textContent.includes('1,750'));
    await admin.click('.brow:has-text("العتيبي") [data-act=edit]');
    await admin.waitForSelector('.timeline li');
    assert.ok((await admin.locator('.timeline li').count()) >= 2);
    await admin.keyboard.press('Escape');
  });
  await step('cancel booking from UI (with confirmation) → marked cancelled, chalet freed', async () => {
    await admin.click('.brow:has-text("العتيبي") [data-act=cancel]');
    await admin.click('[data-confirm=yes]');
    await admin.waitForSelector('.brow.cancelled');
    assert.equal(await admin.locator('.brow:has-text("العتيبي") [data-act=edit]').count(), 0);
  });
  await step('activity log screen lists operations incl. attendance by worker', async () => {
    await admin.click('.nav button:has-text("Activity")');
    await admin.waitForSelector('table.log tbody tr');
    const txt = await admin.textContent('table.log');
    assert.match(txt, /Updated attendance/); assert.match(txt, /أحمد العامل/); assert.match(txt, /Cancelled booking/);
    await admin.screenshot({ path: `${SHOTS}/10-activity.png`, fullPage: true });
  });
  await step('disabling the worker logs them out of the phone immediately', async () => {
    await admin.click('.nav button:has-text("Staff")');
    await admin.click('.ucard[data-user=ahmad] [data-act=edit]');
    await admin.locator('.modal label.check:has-text("Account enabled") input').uncheck();
    await admin.click('button[form=user-form]');
    await worker.waitForSelector('input[name=username]', { timeout: 5000 });
  });
  await step('mobile admin layout has no horizontal overflow', async () => {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 800 }, isMobile: true, locale: 'ar-SA' });
    const p = await ctx.newPage(); watch(p, 'mobile-admin');
    await p.goto(base); await p.fill('input[name=username]', 'host'); await p.fill('input[name=password]', 'HostPass123'); await p.click('button[type=submit]');
    await p.waitForSelector('.brow');
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `horizontal overflow ${overflow}px`);
    await p.screenshot({ path: `${SHOTS}/11-admin-mobile.png`, fullPage: true });
    await ctx.close();
  });
  await step('service worker registers and manifest is valid', async () => {
    const m = await (await fetch(base + '/manifest.webmanifest')).json();
    assert.equal(m.display, 'standalone'); assert.ok(m.icons.some((i) => i.sizes === '512x512'));
    const sw = await fetch(base + '/sw.js'); assert.equal(sw.status, 200);
    for (const i of m.icons) assert.equal((await fetch(base + i.src)).status, 200, i.src);
  });
  await step('no console errors / CSP violations in any page', async () => { assert.deepEqual(errors, []); });

  await browser.close(); await app.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
