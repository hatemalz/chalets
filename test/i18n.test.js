'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const I18N = require('../public/i18n.js');
const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');

const ar = Object.keys(I18N.ar), en = Object.keys(I18N.en);
assert.deepEqual(ar.filter((k) => !en.includes(k)), [], 'keys missing in English');
assert.deepEqual(en.filter((k) => !ar.includes(k)), [], 'keys missing in Arabic');
for (const k of ar) { assert.ok(I18N.ar[k].trim(), `empty ar ${k}`); assert.ok(I18N.en[k].trim(), `empty en ${k}`);
  const va = (I18N.ar[k].match(/\{\w+\}/g) || []).sort().join(), ve = (I18N.en[k].match(/\{\w+\}/g) || []).sort().join();
  assert.equal(va, ve, `placeholder mismatch in ${k}`); }

// static keys used via t('key')
const used = new Set([...app.matchAll(/\bt\('([a-z0-9_]+)'[,)]/gi)].map((m) => m[1]));
// dynamic prefixes: t('src_' + x), t('att_' + x), t('act_' + ...), t('role_'+..), t('perm_'+..), t('entity_'+..), t('v_'..) t('err_'..) t('status_'..)
const dyn = { src_: ['CALL', 'WHATSAPP', 'BOOKING', 'OTHER_APP', 'DIRECT'], att_: ['PENDING', 'ARRIVED', 'NO_SHOW'], role_: ['HOST', 'MANAGER', 'WORKER'],
  status_: ['CONFIRMED', 'CANCELLED'], entity_: ['booking', 'user'],
  act_: ['auth_login', 'user_create', 'user_update', 'user_delete', 'user_reset_password', 'user_change_password', 'booking_create', 'booking_update', 'booking_cancel', 'booking_attendance'],
  perm_: ['bookings_create', 'bookings_edit', 'bookings_cancel', 'attendance_update', 'phone_view', 'logs_view'],
  v_: ['required', 'invalid', 'before_checkin', 'too_long', 'weak', 'wrong', 'same', 'invalid_endpoint'],
  err_: ['invalid_credentials', 'too_many_attempts', 'forbidden', 'unauthorized', 'not_found', 'booking_cancelled', 'username_taken', 'validation', 'overlap', 'network', 'generic'] };
for (const [p, ks] of Object.entries(dyn)) for (const k of ks) used.add(p + k);
for (const k of ['f_guest', 'f_chalet', 'f_check_in', 'f_check_out', 'f_price', 'f_phone', 'f_source', 'f_notes', 'f_workers']) used.add(k);
const missing = [...used].filter((k) => !(k in I18N.ar));
assert.deepEqual(missing, [], 'keys used in app.js but not defined: ' + missing.join(', '));

// every error code the server can return is covered by err_*
const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const codes = new Set([...server.matchAll(/\bE\(\d+, '([a-z_]+)'/g)].map((m) => m[1]));
for (const c of codes) if (!['bad_json', 'too_large', 'must_change_password'].includes(c)) assert.ok('err_' + c in I18N.ar, 'server error code without translation: ' + c);
console.log(`i18n OK: ${ar.length} keys in both languages, ${used.size} used keys verified, ${codes.size} server error codes checked`);
