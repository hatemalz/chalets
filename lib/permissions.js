'use strict';

const ALL_PERMS = ['bookings.create', 'bookings.edit', 'bookings.cancel', 'attendance.update', 'phone.view', 'logs.view'];
const ALLOWED = {
  HOST: ALL_PERMS,
  MANAGER: ALL_PERMS,
  WORKER: ['attendance.update', 'phone.view'], // a worker can never edit bookings or see the admin dashboard
};
const DEFAULTS = {
  MANAGER: ['bookings.create', 'bookings.edit', 'bookings.cancel', 'attendance.update', 'phone.view'],
  WORKER: ['attendance.update'],
};

function effectivePerms(user) {
  if (user.role === 'HOST') return ALL_PERMS.slice();
  let list = [];
  try { list = JSON.parse(user.permissions || '[]'); } catch { /* ignore */ }
  return list.filter((p) => (ALLOWED[user.role] || []).includes(p));
}
const can = (user, perm) => effectivePerms(user).includes(perm);
const isAdminRole = (user) => user.role === 'HOST' || user.role === 'MANAGER';

function sanitizePerms(role, perms) {
  if (!Array.isArray(perms)) return DEFAULTS[role] || [];
  return [...new Set(perms.filter((p) => (ALLOWED[role] || []).includes(p)))];
}

module.exports = { ALL_PERMS, ALLOWED, DEFAULTS, effectivePerms, can, isAdminRole, sanitizePerms };
