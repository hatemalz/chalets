'use strict';

const SOURCES = ['CALL', 'WHATSAPP', 'BOOKING', 'OTHER_APP', 'DIRECT'];

function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function nightsBetween(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

function normalizePhone(raw) {
  let s = String(raw ?? '').trim();
  s = s.replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x660));
  s = s.replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x6f0));
  s = s.replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  return /^\+?\d{8,15}$/.test(s) ? s : null;
}

// Returns { errors: {field: code}, value }
function validateBooking(input) {
  const errors = {};
  const v = {};
  const name = String(input.guest_name ?? '').trim();
  if (!name) errors.guest_name = 'required';
  else if (name.length < 2 || name.length > 100) errors.guest_name = 'invalid';
  v.guest_name = name;

  const chalet = Number(input.chalet);
  if (input.chalet === '' || input.chalet == null) errors.chalet = 'required';
  else if (!Number.isInteger(chalet) || chalet < 1 || chalet > 8) errors.chalet = 'invalid';
  v.chalet = chalet;

  const ci = input.check_in, co = input.check_out;
  if (!ci) errors.check_in = 'required'; else if (!validDate(ci)) errors.check_in = 'invalid';
  if (!co) errors.check_out = 'required'; else if (!validDate(co)) errors.check_out = 'invalid';
  if (!errors.check_in && !errors.check_out) {
    const n = nightsBetween(ci, co);
    if (n < 1) errors.check_out = 'before_checkin';
    else if (n > 365) errors.check_out = 'too_long';
  }
  v.check_in = ci; v.check_out = co;

  if (input.price === '' || input.price == null) errors.price = 'required';
  else {
    const p = Number(input.price);
    if (!Number.isFinite(p) || p <= 0 || p > 10_000_000) errors.price = 'invalid';
    v.price = Math.round(p * 100) / 100;
  }

  if (!String(input.phone ?? '').trim()) errors.phone = 'required';
  else {
    const ph = normalizePhone(input.phone);
    if (!ph) errors.phone = 'invalid'; else v.phone = ph;
  }

  const src = input.source ? String(input.source) : null;
  if (src && !SOURCES.includes(src)) errors.source = 'invalid';
  v.source = src;

  const notes = String(input.notes ?? '').trim();
  if (notes.length > 1000) errors.notes = 'invalid';
  v.notes = notes;

  return { errors, value: v };
}

module.exports = { SOURCES, validDate, nightsBetween, normalizePhone, validateBooking };
