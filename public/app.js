'use strict';
(() => {
  // ============================================================ state & helpers
  const S = {
    me: null, lang: 'ar', vapidKey: '', permCatalog: [], unread: 0, view: 'dashboard', es: null, offline: false,
    f: { q: '', from: '', to: '', chalet: '', status: '' }, list: { items: [], total: 0 }, today: '',
    wtab: 'today', wlist: [], workers: [], users: [], logs: { items: [], total: 0 }, logf: { user_id: '', entity: '' },
  };
  const $app = document.getElementById('app');
  const LANGS = window.I18N;

  function t(key, vars) {
    let s = (LANGS[S.lang] && LANGS[S.lang][key]) ?? LANGS.ar[key] ?? key;
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(v);
    return s;
  }

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (['checked', 'disabled', 'selected', 'required'].includes(k)) el[k] = !!v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const ltr = (txt) => h('span', { class: 'ltr' }, txt);
  const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
  const has = (perm) => !!S.me && S.me.permissions.includes(perm);
  const isAdmin = () => S.me && (S.me.role === 'HOST' || S.me.role === 'MANAGER');

  function fmtDate(s) {
    if (!s) return '';
    const loc = S.lang === 'ar' ? 'ar-SA-u-nu-latn-ca-gregory' : 'en-GB';
    return new Intl.DateTimeFormat(loc, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(s + 'T00:00:00Z'));
  }
  function fmtTime(iso) {
    if (!iso) return '';
    const loc = S.lang === 'ar' ? 'ar-SA-u-nu-latn-ca-gregory' : 'en-GB';
    return new Intl.DateTimeFormat(loc, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
  }
  const fmtMoney = (n) => `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(n)} ${t('price_unit')}`;

  function toast(msg, kind, title) {
    const box = document.getElementById('toasts');
    const el = h('div', { class: `toast ${kind || ''}`, role: 'status' }, title ? h('b', {}, title) : null, msg);
    box.append(el);
    setTimeout(() => el.remove(), kind === 'err' ? 6000 : 4500);
  }

  class ApiError extends Error {
    constructor(status, data) { super(data?.error || 'error'); this.status = status; this.code = data?.error || 'server_error'; this.data = data || {}; }
  }
  async function api(method, path, body) {
    let res;
    try {
      res = await fetch(path, {
        method, credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'chalets' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch { throw new ApiError(0, { error: 'network' }); }
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) {
      if (res.status === 401 && S.me && path !== '/api/login') { sessionEnded(); }
      throw new ApiError(res.status, data);
    }
    return data;
  }
  function errText(e) {
    if (!(e instanceof ApiError)) return t('err_generic');
    if (e.code === 'overlap' && e.data.conflict) {
      const c = e.data.conflict;
      return t('conflict_msg', { name: c.guest_name, a: c.check_in, b: c.check_out });
    }
    return LANGS[S.lang]['err_' + e.code] ? t('err_' + e.code) : t('err_generic');
  }
  const fieldMsg = (code) => t('v_' + code);

  // ============================================================ i18n / language
  function applyLang() {
    document.documentElement.lang = S.lang;
    document.documentElement.dir = S.lang === 'ar' ? 'rtl' : 'ltr';
    document.title = t('app_name');
  }
  async function setLang(lang) {
    S.lang = lang;
    try { localStorage.setItem('lang', lang); } catch { /* private mode */ }
    applyLang();
    if (S.me) { api('PUT', '/api/me/lang', { lang }).catch(() => {}); }
    render();
  }
  const langBtn = () => h('button', { class: 'btn sm', type: 'button', onclick: () => setLang(S.lang === 'ar' ? 'en' : 'ar'), 'aria-label': t('language') }, t('lang_toggle'));

  // ============================================================ modal
  function openModal({ title, body, footer, wide, onClose }) {
    const prev = document.activeElement;
    const close = () => { if (!overlay.isConnected) return; overlay.remove(); if (onClose) onClose(); document.removeEventListener('keydown', onKey); if (prev && prev.focus) prev.focus(); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    const overlay = h('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', onmousedown: (e) => { if (e.target === overlay) close(); } },
      h('div', { class: 'modal', style: wide ? 'max-width:760px' : null },
        h('header', {}, h('h2', { style: 'font-size:1.15rem' }, title), h('button', { class: 'btn ghost sm', type: 'button', onclick: close, 'aria-label': t('close') }, '✕')),
        h('div', { class: 'body' }, body),
        footer ? h('footer', {}, footer) : null));
    document.body.append(overlay);
    document.addEventListener('keydown', onKey);
    // Focus the first field immediately (not on a timer): a delayed focus would steal keystrokes
    // from a field the user already started typing in.
    if (!overlay.contains(document.activeElement)) overlay.querySelector('input:not([type=checkbox]),select,textarea')?.focus();
    return { close, el: overlay };
  }
  function confirmDialog(message, okLabel, danger) {
    return new Promise((resolve) => {
      let answer = false;
      const m = openModal({
        title: t('confirm'), body: h('p', { style: 'margin:0' }, message), onClose: () => resolve(answer),
        footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, t('keep')),
          h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'button', 'data-confirm': 'yes', onclick: () => { answer = true; m.close(); } }, okLabel)],
      });
    });
  }

  // ============================================================ form helpers
  function field(label, input, { hint, optional, name } = {}) {
    const wrap = h('label', { class: 'field', 'data-field': name || '' }, h('span', {}, label, optional ? h('span', { class: 'muted', style: 'font-weight:400' }, ` (${t('optional')})`) : null), input,
      hint ? h('span', { class: 'hint' }, hint) : null);
    return wrap;
  }
  function showFieldErrors(root, errors) {
    root.querySelectorAll('.field').forEach((f) => { f.classList.remove('err'); f.querySelector('.msg')?.remove(); });
    let first = null;
    for (const [name, code] of Object.entries(errors || {})) {
      const f = root.querySelector(`.field[data-field="${name}"]`);
      if (!f) continue;
      f.classList.add('err'); f.append(h('span', { class: 'msg' }, fieldMsg(code)));
      first = first || f;
    }
    first?.querySelector('input,select,textarea')?.focus();
  }
  const normDigits = (s) => String(s).replace(/[٠-٩]/g, (c) => c.charCodeAt(0) - 0x660).replace(/[۰-۹]/g, (c) => c.charCodeAt(0) - 0x6f0);
  function clientValidateBooking(v) {
    const e = {};
    if (!v.guest_name.trim()) e.guest_name = 'required';
    if (!v.chalet) e.chalet = 'required';
    if (!v.check_in) e.check_in = 'required';
    if (!v.check_out) e.check_out = 'required';
    if (v.check_in && v.check_out && v.check_out <= v.check_in) e.check_out = 'before_checkin';
    if (v.price === '' || v.price == null) e.price = 'required'; else if (!(Number(v.price) > 0)) e.price = 'invalid';
    const ph = normDigits(v.phone).replace(/[\s\-().]/g, '');
    if (!ph) e.phone = 'required'; else if (!/^(\+|00)?\d{8,15}$/.test(ph)) e.phone = 'invalid';
    return e;
  }

  // ============================================================ boot & session
  async function boot() {
    try { S.lang = localStorage.getItem('lang') || 'ar'; } catch { S.lang = 'ar'; }
    if (!LANGS[S.lang]) S.lang = 'ar';
    applyLang();
    registerSW();
    api('GET', '/api/version').then((v) => { document.body.append(h('div', { class: 'ver', dir: 'ltr' }, 'v' + v.version)); }).catch(() => {});
    try {
      const r = await api('GET', '/api/me');
      setSession(r);
    } catch { S.me = null; }
    render();
  }
  function setSession(r) {
    S.me = r.user; S.vapidKey = r.vapidPublicKey; S.permCatalog = r.permissionsCatalog || S.permCatalog; S.unread = r.unread ?? S.unread;
    S.devices = r.pushDevices ?? S.devices;
    if (S.me.lang !== S.lang) api('PUT', '/api/me/lang', { lang: S.lang }).catch(() => {});
    connectEvents();
  }
  function sessionEnded() {
    if (!S.me) return;
    S.me = null; closeEvents();
    toast(t('err_unauthorized'), 'err');
    render();
  }
  async function logout() {
    try { await api('POST', '/api/logout', {}); } catch { /* */ }
    S.me = null; closeEvents(); S.view = 'dashboard'; render();
  }

  // ============================================================ realtime
  function connectEvents() {
    closeEvents();
    const es = new EventSource('/api/events');
    S.es = es;
    es.onopen = () => { if (S.offline) { S.offline = false; document.getElementById('conn')?.remove(); toast(t('reconnected'), 'ok'); refreshCurrent(); } };
    es.onerror = () => {
      if (!S.me || S.offline) return;
      S.offline = true;
      if (!document.getElementById('conn')) document.body.append(h('div', { id: 'conn', class: 'conn' }, t('offline')));
    };
    es.onmessage = (m) => {
      let ev; try { ev = JSON.parse(m.data); } catch { return; }
      if (ev.type === 'bookings') refreshCurrent();
      else if (ev.type === 'notify') { S.unread++; updateBell(); toast(ev.body, '', ev.title); refreshCurrent(); }
      else if (ev.type === 'users') { if (S.view === 'staff') loadStaff(); }
      else if (ev.type === 'me') { api('GET', '/api/me').then((r) => { setSession(r); render(); }).catch(() => {}); }
      else if (ev.type === 'logout') { sessionEnded(); }
    };
  }
  function closeEvents() { if (S.es) { S.es.close(); S.es = null; } S.offline = false; document.getElementById('conn')?.remove(); }
  function refreshCurrent() {
    if (!S.me) return;
    if (S.me.role === 'WORKER') return loadWorker();
    if (S.view === 'dashboard') { loadStats(); loadList(true); }
  }
  function updateBell() {
    const b = document.getElementById('bell-count');
    if (!b) return;
    b.textContent = S.unread > 99 ? '99+' : String(S.unread);
    b.classList.toggle('hidden', !S.unread);
  }

  // ============================================================ render root
  function render() {
    clear($app);
    document.body.classList.remove('has-nav');
    applyLang();
    if (!S.me) return renderLogin();
    if (S.me.must_change_password) return renderMustChange();
    if (S.me.role === 'WORKER') return renderWorker();
    renderAdmin();
  }

  // ---------------------------------------------------------------- login
  function renderLogin() {
    const err = h('div', { class: 'alert err hidden', role: 'alert' });
    const u = h('input', { type: 'text', name: 'username', autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', required: true, dir: 'ltr' });
    const p = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true, dir: 'ltr' });
    const btn = h('button', { class: 'btn primary', type: 'submit', style: 'width:100%' }, t('login'));
    const form = h('form', { class: 'stack', onsubmit: async (e) => {
      e.preventDefault(); err.classList.add('hidden'); btn.disabled = true;
      try {
        const r = await api('POST', '/api/login', { username: u.value.trim(), password: p.value });
        S.view = 'dashboard'; setSession(r); render();
      } catch (ex) { err.textContent = errText(ex); err.classList.remove('hidden'); btn.disabled = false; p.select(); }
    } }, field(t('username'), u), field(t('password'), p), err, btn);
    $app.append(h('div', { class: 'login-wrap' }, h('div', { class: 'login stack' },
      h('div', { style: 'text-align:center' }, h('div', { class: 'logo' }, h('img', { src: '/icons/icon-192.png', alt: '', width: 64, height: 64, style: 'border-radius:18px' })),
        h('h1', { style: 'font-size:1.4rem' }, t('app_name')), h('div', { class: 'muted small' }, t('app_sub'))),
      h('div', { class: 'card' }, form),
      h('div', { class: 'muted small', style: 'text-align:center' }, t('login_hint')),
      h('div', { style: 'text-align:center' }, langBtn()))));
    u.focus();
  }

  function renderMustChange() {
    const err = h('div', { class: 'alert err hidden', role: 'alert' });
    const cur = h('input', { type: 'password', autocomplete: 'current-password', required: true, dir: 'ltr' });
    const nw = h('input', { type: 'password', autocomplete: 'new-password', required: true, minlength: 8, dir: 'ltr' });
    const form = h('form', { class: 'stack', onsubmit: async (e) => {
      e.preventDefault(); err.classList.add('hidden');
      try {
        await api('POST', '/api/me/password', { current: cur.value, password: nw.value });
        const r = await api('GET', '/api/me'); setSession(r); toast(t('password_changed'), 'ok'); render();
      } catch (ex) {
        if (ex.code === 'validation') showFieldErrors(form, { current: ex.data.errors.current, password: ex.data.errors.password });
        else { err.textContent = errText(ex); err.classList.remove('hidden'); }
      }
    } }, h('div', { class: 'alert info' }, t('must_change_hint')),
    field(t('current_password'), cur, { name: 'current' }), field(t('new_password'), nw, { name: 'password' }), err,
    h('button', { class: 'btn primary', type: 'submit' }, t('change_password')));
    $app.append(h('div', { class: 'login-wrap' }, h('div', { class: 'login stack' }, h('h1', { style: 'font-size:1.3rem;text-align:center' }, t('must_change_title')),
      h('div', { class: 'card' }, form), h('div', { class: 'row', style: 'justify-content:center' }, langBtn(), h('button', { class: 'btn sm', type: 'button', onclick: logout }, t('logout'))))));
  }

  // ---------------------------------------------------------------- shared header
  function topbar(titleText) {
    return h('div', { class: 'topbar' },
      h('div', { class: 'title' }, titleText),
      h('button', { class: 'btn icon-btn', type: 'button', onclick: openNotifications, 'aria-label': t('notifications') }, '🔔',
        h('span', { id: 'bell-count', class: `badge-dot ${S.unread ? '' : 'hidden'}` }, S.unread > 99 ? '99+' : String(S.unread))),
      langBtn(),
      h('button', { class: 'btn sm', type: 'button', onclick: logout }, t('logout')));
  }

  // ============================================================ ADMIN
  function renderAdmin() {
    document.body.classList.add('has-nav');
    const tabs = [['dashboard', 'nav_dashboard']];
    if (S.me.role === 'HOST') tabs.push(['staff', 'nav_staff']);
    if (has('logs.view')) tabs.push(['activity', 'nav_activity']);
    tabs.push(['account', 'nav_account']);
    if (!tabs.some(([k]) => k === S.view)) S.view = 'dashboard';
    const main = h('main', { class: 'container', id: 'main' });
    $app.append(topbar(t('app_name')),
      h('nav', { class: 'nav' }, tabs.map(([k, label]) => h('button', { type: 'button', class: S.view === k ? 'active' : '', onclick: () => { S.view = k; render(); } }, t(label)))),
      main);
    if (S.view === 'dashboard') buildDashboard(main);
    else if (S.view === 'staff') buildStaff(main);
    else if (S.view === 'activity') buildActivity(main);
    else buildAccount(main);
  }

  // ---------------------------------------------------------------- dashboard
  function buildDashboard(main) {
    const stats = h('div', { class: 'stats', id: 'stats' });
    const chalets = h('div', { class: 'chalets', id: 'chalets' });
    const searchIn = h('input', { type: 'search', placeholder: t('search_ph'), value: S.f.q, 'aria-label': t('search_ph'), oninput: debounce((e) => { S.f.q = e.target.value; loadList(true); }, 300) });
    const from = h('input', { type: 'date', value: S.f.from, onchange: (e) => { S.f.from = e.target.value; loadList(true); } });
    const to = h('input', { type: 'date', value: S.f.to, onchange: (e) => { S.f.to = e.target.value; loadList(true); } });
    const chaletSel = h('select', { onchange: (e) => { S.f.chalet = e.target.value; loadList(true); } },
      h('option', { value: '' }, t('all')), [1, 2, 3, 4, 5, 6, 7, 8].map((n) => h('option', { value: n, selected: String(S.f.chalet) === String(n) }, t('chalet_n', { n }))));
    const statusSel = h('select', { onchange: (e) => { S.f.status = e.target.value; loadList(true); } },
      h('option', { value: '' }, t('all')),
      ['CONFIRMED', 'PENDING', 'ARRIVED', 'NO_SHOW', 'CANCELLED'].map((k) => h('option', { value: k, selected: S.f.status === k }, k === 'CONFIRMED' ? t('status_CONFIRMED') : k === 'CANCELLED' ? t('status_CANCELLED') : t('att_' + k))));
    const clearBtn = h('button', { class: 'btn sm', type: 'button', onclick: () => { S.f = { q: '', from: '', to: '', chalet: '', status: '' }; render(); } }, t('clear_filters'));
    main.append(
      h('div', { class: 'row between wrap', style: 'margin-bottom:.8rem' }, h('h2', {}, t('nav_dashboard')),
        has('bookings.create') ? h('button', { class: 'btn primary', type: 'button', id: 'create-booking', onclick: () => openBookingModal() }, t('create_booking')) : null),
      stats,
      h('div', { class: 'section-title' }, t('chalets_today')), chalets,
      h('div', { class: 'section-title' }, t('bookings')),
      h('div', { class: 'filters' }, field(t('search_ph'), searchIn), field(t('filter_from'), from), field(t('filter_to'), to), field(t('filter_chalet'), chaletSel), field(t('filter_status'), statusSel),
        h('div', { style: 'align-self:end' }, clearBtn)),
      h('div', { id: 'blist', class: 'blist' }), h('div', { id: 'bmore', style: 'text-align:center;margin-top:.8rem' }));
    loadStats(); loadList(true);
  }
  function debounce(fn, ms) { let tm; return (...a) => { clearTimeout(tm); tm = setTimeout(() => fn(...a), ms); }; }

  async function loadStats() {
    const box = document.getElementById('stats'); if (!box) return;
    try {
      const d = await api('GET', '/api/dashboard');
      S.today = d.today;
      const tile = (cls, n, key) => h('div', { class: `stat ${cls}`, 'data-stat': key }, h('div', { class: 'n' }, String(n)), h('div', { class: 'l' }, t(key)));
      clear(box).append(tile('', d.total, 'stat_total'), tile('teal', d.today_arrivals, 'stat_today'), tile('', d.upcoming, 'stat_upcoming'),
        tile('green', d.available, 'stat_available'), tile('amber', d.occupied, 'stat_occupied'),
        tile('green', d.arrived, 'stat_arrived'), tile('red', d.no_show, 'stat_no_show'), tile('amber', d.pending, 'stat_pending'));
      const cb = document.getElementById('chalets');
      if (cb) clear(cb).append(...d.chalets.map((c) => h('div', { class: `chalet ${c.occupied ? 'occ' : ''}` },
        h('div', { class: 'n' }, t('chalet_n', { n: c.chalet })),
        h('div', { class: 's' }, c.occupied ? `${c.guest_name} · ${t('until', { d: fmtDate(c.check_out) })}` : t('available')))));
    } catch (e) { box.textContent = errText(e); }
  }

  let listSeq = 0;
  async function loadList(reset) {
    const box = document.getElementById('blist'); if (!box) return;
    const seq = ++listSeq;
    const offset = reset ? 0 : S.list.items.length;
    const qs = new URLSearchParams({ limit: '50', offset: String(offset) });
    for (const [k, v] of Object.entries(S.f)) if (v) qs.set(k, v);
    try {
      const r = await api('GET', '/api/bookings?' + qs);
      if (seq !== listSeq) return; // a newer request superseded this one
      S.today = r.today;
      S.list = reset ? r : { ...r, items: S.list.items.concat(r.items) };
      renderList();
    } catch (e) { clear(box).append(h('div', { class: 'alert err' }, errText(e))); }
  }

  function bookingStatusBadges(b) {
    if (b.status === 'CANCELLED') return h('span', { class: 'badge red' }, t('status_CANCELLED'));
    const cls = { PENDING: 'gray', ARRIVED: 'green', NO_SHOW: 'red' }[b.attendance];
    return h('div', {}, h('span', { class: `badge ${cls}` }, t('att_' + b.attendance)),
      b.attendance_by_name ? h('div', { class: 'sub muted small' }, `${t('marked_by', { name: b.attendance_by_name })} · ${fmtTime(b.attendance_at)}`) : null);
  }

  function renderList() {
    const box = document.getElementById('blist'), more = document.getElementById('bmore'); if (!box) return;
    clear(box); clear(more);
    if (!S.list.items.length) { box.append(h('div', { class: 'empty card' }, t('no_results'))); return; }
    for (const b of S.list.items) {
      const cancelled = b.status === 'CANCELLED';
      const actions = h('div', { class: 'actions' });
      if (!cancelled && has('attendance.update')) {
        actions.append(
          h('button', { class: `btn sm ${b.attendance === 'ARRIVED' ? 'primary' : ''}`, type: 'button', 'data-act': 'arrived', title: t('btn_arrived'), 'aria-label': t('btn_arrived'), onclick: () => quickAttendance(b, 'ARRIVED') }, '✓'),
          h('button', { class: `btn sm ${b.attendance === 'NO_SHOW' ? 'danger' : ''}`, type: 'button', 'data-act': 'no_show', title: t('btn_no_show'), 'aria-label': t('btn_no_show'), onclick: () => quickAttendance(b, 'NO_SHOW') }, '✗'));
      }
      if (!cancelled && has('bookings.edit')) actions.append(h('button', { class: 'btn sm', type: 'button', 'data-act': 'edit', onclick: () => openBookingModal(b) }, t('edit')));
      else actions.append(h('button', { class: 'btn sm', type: 'button', 'data-act': 'details', onclick: () => openDetails(b) }, t('history')));
      if (!cancelled && has('bookings.cancel')) actions.append(h('button', { class: 'btn sm danger', type: 'button', 'data-act': 'cancel', onclick: () => cancelBooking(b) }, t('cancel_booking')));
      box.append(h('div', { class: `brow ${cancelled ? 'cancelled' : ''}`, 'data-id': b.id },
        h('div', { class: 'c-name' }, h('div', { class: 'name' }, b.guest_name), b.phone ? h('div', { class: 'sub' }, ltr(b.phone)) : null),
        h('div', { class: 'c-chalet' }, h('span', { class: 'chalet-pill', title: t('chalet_n', { n: b.chalet }) }, String(b.chalet))),
        h('div', { class: 'c-dates' }, h('div', {}, `${fmtDate(b.check_in)} → ${fmtDate(b.check_out)}`), h('div', { class: 'sub' }, b.nights === 1 ? t('nights_1') : t('nights', { n: b.nights }))),
        h('div', { class: 'c-price bold' }, fmtMoney(b.price)),
        h('div', { class: 'c-status' }, bookingStatusBadges(b), b.source ? h('div', { class: 'sub muted small' }, t('src_' + b.source)) : null),
        actions));
    }
    more.append(h('div', { class: 'muted small' }, t('showing', { a: S.list.items.length, b: S.list.total })));
    if (S.list.items.length < S.list.total) more.append(h('button', { class: 'btn', type: 'button', style: 'margin-top:.5rem', onclick: () => loadList(false) }, t('load_more')));
  }

  async function quickAttendance(b, status) {
    try { await api('POST', `/api/bookings/${b.id}/attendance`, { status }); toast(t('att_' + status) + ' — ' + b.guest_name, 'ok'); loadStats(); loadList(true); }
    catch (e) { toast(errText(e), 'err'); }
  }
  async function cancelBooking(b) {
    if (!(await confirmDialog(t('confirm_cancel_booking', { name: b.guest_name, n: b.chalet }), t('cancel_booking'), true))) return;
    try { await api('POST', `/api/bookings/${b.id}/cancel`, {}); toast(t('booking_cancelled_ok'), 'ok'); loadStats(); loadList(true); }
    catch (e) { toast(errText(e), 'err'); }
  }

  // ---------------------------------------------------------------- booking form
  async function openBookingModal(b) {
    const editing = !!b;
    let workers = [];
    try { workers = (await api('GET', '/api/workers')).items; } catch { /* optional */ }
    const err = h('div', { class: 'alert err hidden', role: 'alert' });
    const i = {
      guest_name: h('input', { type: 'text', name: 'guest_name', maxlength: 100, value: b?.guest_name || '', autocomplete: 'off' }),
      chalet: h('select', { name: 'chalet' }, h('option', { value: '' }, t('choose')), [1, 2, 3, 4, 5, 6, 7, 8].map((n) => h('option', { value: n, selected: b?.chalet === n }, t('chalet_n', { n })))),
      check_in: h('input', { type: 'date', name: 'check_in', value: b?.check_in || '' }),
      check_out: h('input', { type: 'date', name: 'check_out', value: b?.check_out || '' }),
      price: h('input', { type: 'number', name: 'price', min: '0', step: '0.01', inputmode: 'decimal', value: b?.price ?? '' }),
      phone: h('input', { type: 'tel', name: 'phone', inputmode: 'tel', dir: 'ltr', value: b?.phone || '', autocomplete: 'off', style: 'text-align:start' }),
      source: h('select', { name: 'source' }, h('option', { value: '' }, t('choose')), ['CALL', 'WHATSAPP', 'BOOKING', 'OTHER_APP', 'DIRECT'].map((k) => h('option', { value: k, selected: b?.source === k }, t('src_' + k)))),
      notes: h('textarea', { name: 'notes', maxlength: 1000 }, b?.notes || ''),
    };
    const selected = new Set(b?.workers || []);
    const workerChecks = workers.length ? h('div', { class: 'checks' }, workers.map((w) => h('label', { class: 'check' },
      h('input', { type: 'checkbox', value: w.id, checked: selected.has(w.id), onchange: (e) => { e.target.checked ? selected.add(w.id) : selected.delete(w.id); } }),
      h('span', {}, w.full_name)))) : null;
    const form = h('form', { novalidate: true, class: 'stack' }, err,
      h('div', { class: 'form-grid' },
        h('div', { class: 'full' }, field(t('f_guest'), i.guest_name, { name: 'guest_name' })),
        field(t('f_chalet'), i.chalet, { name: 'chalet' }), field(t('f_price'), i.price, { name: 'price' }),
        field(t('f_check_in'), i.check_in, { name: 'check_in' }), field(t('f_check_out'), i.check_out, { name: 'check_out' }),
        h('div', { class: 'full' }, field(t('f_phone'), i.phone, { name: 'phone', hint: t('v_phone_hint') })),
        h('div', { class: 'full' }, field(t('f_source'), i.source, { name: 'source', optional: true })),
        h('div', { class: 'full' }, field(t('f_notes'), i.notes, { name: 'notes', optional: true })),
        workerChecks ? h('div', { class: 'full field', 'data-field': 'workers' }, h('span', { style: 'font-weight:600;font-size:.92rem' }, t('f_workers'), h('span', { class: 'muted', style: 'font-weight:400' }, ` (${t('optional')})`)), workerChecks, h('span', { class: 'hint' }, t('f_workers_hint'))) : null));
    const saveBtn = h('button', { class: 'btn primary', type: 'submit', form: 'booking-form' }, t('save'));
    form.id = 'booking-form';
    const histBox = h('div', { class: 'hidden' });
    const m = openModal({ title: editing ? t('edit_booking') : t('new_booking'), body: [form, histBox], footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, t('cancel')), saveBtn], wide: editing });
    form.addEventListener('submit', async (e) => {
      e.preventDefault(); err.classList.add('hidden');
      const v = { guest_name: i.guest_name.value, chalet: i.chalet.value, check_in: i.check_in.value, check_out: i.check_out.value, price: i.price.value, phone: i.phone.value, source: i.source.value || null, notes: i.notes.value };
      const ce = clientValidateBooking(v);
      showFieldErrors(form, ce);
      if (Object.keys(ce).length) return;
      saveBtn.disabled = true; saveBtn.textContent = t('saving');
      try {
        await api(editing ? 'PUT' : 'POST', editing ? `/api/bookings/${b.id}` : '/api/bookings', { ...v, workers: [...selected] });
        m.close(); toast(t('booking_saved'), 'ok'); loadStats(); loadList(true);
      } catch (ex) {
        saveBtn.disabled = false; saveBtn.textContent = t('save');
        if (ex.code === 'validation') { showFieldErrors(form, ex.data.errors); err.textContent = t('err_validation'); }
        else if (ex.code === 'overlap') { err.textContent = errText(ex); showFieldErrors(form, { check_in: 'invalid', chalet: 'invalid' }); form.querySelectorAll('.field .msg').forEach((x) => x.remove()); }
        else err.textContent = errText(ex);
        err.classList.remove('hidden');
        err.scrollIntoView({ block: 'nearest' });
      }
    });
    if (editing) loadHistory(b.id, histBox);
  }

  async function loadHistory(id, box) {
    try {
      const r = await api('GET', `/api/bookings/${id}/history`);
      clear(box).classList.remove('hidden');
      box.append(h('div', { class: 'section-title' }, t('history')));
      if (!r.items.length) { box.append(h('div', { class: 'muted' }, t('no_history'))); return; }
      box.append(h('ul', { class: 'timeline' }, r.items.map((x) => h('li', {}, h('b', {}, t('act_' + x.action.replace('.', '_'))), ` — ${x.user_name || ''} · `, h('span', { class: 'muted' }, fmtTime(x.at)),
        logDetail(x)))));
    } catch { /* hidden */ }
  }
  const FIELD_LABEL = { guest_name: 'f_guest', chalet: 'f_chalet', check_in: 'f_check_in', check_out: 'f_check_out', price: 'f_price', phone: 'f_phone', source: 'f_source', notes: 'f_notes', workers: 'f_workers' };
  function logDetail(x) {
    const d = x.details || {};
    if (x.action === 'booking.update' && d.changes) {
      return h('div', { class: 'small muted' }, Object.entries(d.changes).map(([k, [a, b]]) => {
        const show = (v) => (Array.isArray(v) ? v.length : v === null || v === '' ? '—' : String(v));
        return h('div', {}, `${t(FIELD_LABEL[k] || k)}: `, ltr(show(a)), ' → ', ltr(show(b)));
      }));
    }
    if (x.action === 'booking.attendance') return h('div', { class: 'small muted' }, t('attendance_change', { to: t('att_' + d.to) }));
    return null;
  }

  function openDetails(b) {
    const histBox = h('div', {});
    const row = (k, v) => h('div', { class: 'row between', style: 'padding:.3rem 0;border-bottom:1px solid var(--line)' }, h('span', { class: 'muted' }, k), h('b', {}, v));
    openModal({
      title: b.guest_name, wide: true,
      body: [row(t('f_chalet'), t('chalet_n', { n: b.chalet })), row(t('f_check_in'), fmtDate(b.check_in)), row(t('f_check_out'), fmtDate(b.check_out)),
        row(t('f_price'), fmtMoney(b.price)), b.phone ? row(t('f_phone'), ltr(b.phone)) : null, row(t('filter_status'), b.status === 'CANCELLED' ? t('status_CANCELLED') : t('att_' + b.attendance)),
        b.notes ? row(t('f_notes'), b.notes) : null, histBox],
      footer: null,
    });
    if (isAdmin()) loadHistory(b.id, histBox);
  }

  // ---------------------------------------------------------------- staff (HOST)
  function buildStaff(main) {
    main.append(h('div', { class: 'row between wrap', style: 'margin-bottom:.8rem' }, h('h2', {}, t('staff')),
      h('button', { class: 'btn primary', type: 'button', id: 'add-staff', onclick: () => openUserModal() }, t('add_staff'))), h('div', { id: 'ulist', class: 'ulist' }));
    loadStaff();
  }
  async function loadStaff() {
    const box = document.getElementById('ulist'); if (!box) return;
    try {
      S.users = (await api('GET', '/api/users')).items;
      clear(box).append(...S.users.map((u) => h('div', { class: `card ucard ${u.active ? '' : 'off'}`, 'data-user': u.username },
        h('div', { class: 'row between' }, h('div', {}, h('div', { class: 'bold' }, u.full_name), h('div', { class: 'muted small' }, ltr('@' + u.username))),
          h('span', { class: `badge ${u.role === 'HOST' ? 'teal' : u.role === 'MANAGER' ? 'amber' : 'gray'}` }, t('role_' + u.role))),
        u.job_title ? h('div', { class: 'small' }, u.job_title) : null,
        h('div', { class: 'row wrap small' }, h('span', { class: `badge ${u.active ? 'green' : 'red'}` }, u.active ? t('active') : t('disabled')),
          h('span', { class: `badge ${u.notify ? 'teal' : 'gray'}` }, `🔔 ${u.notify ? '✓' : '✗'}`),
          h('span', { class: 'muted' }, `${t('last_login')}: ${u.last_login ? fmtTime(u.last_login) : t('never')}`)),
        u.role === 'HOST' ? h('div', { class: 'muted small' }, t('host_locked')) : null,
        h('div', { class: 'row wrap' }, h('button', { class: 'btn sm', type: 'button', 'data-act': 'edit', onclick: () => openUserModal(u) }, t('edit')),
          u.role !== 'HOST' ? h('button', { class: 'btn sm', type: 'button', 'data-act': 'reset', onclick: () => openResetModal(u) }, t('reset_password')) : null,
          u.role !== 'HOST' ? h('button', { class: 'btn sm danger', type: 'button', 'data-act': 'delete', onclick: () => deleteUser(u) }, t('delete')) : null))));
    } catch (e) { box.textContent = errText(e); }
  }
  function genPassword() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'; const a = new Uint32Array(10); crypto.getRandomValues(a);
    return Array.from(a, (x) => chars[x % chars.length]).join('');
  }
  function openUserModal(u) {
    const editing = !!u, isHost = u?.role === 'HOST';
    const err = h('div', { class: 'alert err hidden', role: 'alert' });
    const roleSel = h('select', { name: 'role', disabled: isHost }, ['MANAGER', 'WORKER'].map((r) => h('option', { value: r, selected: (u?.role || 'WORKER') === r }, t('role_' + r))));
    const allowed = (role) => (role === 'WORKER' ? ['attendance.update', 'phone.view'] : S.permCatalog);
    const defaults = { MANAGER: ['bookings.create', 'bookings.edit', 'bookings.cancel', 'attendance.update', 'phone.view'], WORKER: ['attendance.update'] };
    let perms = new Set(editing ? u.permissions : defaults.WORKER);
    const permBox = h('div', { class: 'checks' });
    const paintPerms = () => {
      clear(permBox);
      for (const p of allowed(roleSel.value)) permBox.append(h('label', { class: 'check' }, h('input', { type: 'checkbox', value: p, checked: perms.has(p), onchange: (e) => { e.target.checked ? perms.add(p) : perms.delete(p); } }), h('span', {}, t('perm_' + p.replace('.', '_')))));
    };
    roleSel.addEventListener('change', () => { perms = new Set(defaults[roleSel.value]); paintPerms(); });
    const i = {
      full_name: h('input', { type: 'text', name: 'full_name', value: u?.full_name || '', maxlength: 80 }),
      job_title: h('input', { type: 'text', name: 'job_title', value: u?.job_title || '', maxlength: 80 }),
      username: h('input', { type: 'text', name: 'username', dir: 'ltr', autocapitalize: 'none', value: u?.username || '', disabled: editing, autocomplete: 'off' }),
      password: h('input', { type: 'text', name: 'password', dir: 'ltr', value: editing ? '' : genPassword(), autocomplete: 'off' }),
      notify: h('input', { type: 'checkbox', checked: u ? u.notify : true }),
      active: h('input', { type: 'checkbox', checked: u ? u.active : true, disabled: isHost }),
    };
    paintPerms();
    const form = h('form', { id: 'user-form', novalidate: true, class: 'stack' }, err,
      h('div', { class: 'form-grid' },
        field(t('f_full_name'), i.full_name, { name: 'full_name' }), field(t('f_job'), i.job_title, { name: 'job_title', optional: true }),
        field(t('username'), i.username, { name: 'username', hint: t('v_username_hint') }),
        editing ? null : field(t('new_temp_password'), i.password, { name: 'password', hint: t('temp_password_hint') }),
        isHost ? null : field(t('f_role'), roleSel, { name: 'role' })),
      isHost ? null : h('div', { class: 'field' }, h('span', { style: 'font-weight:600;font-size:.92rem' }, t('f_permissions')), permBox),
      h('div', { class: 'checks' }, h('label', { class: 'check' }, i.notify, h('span', {}, t('f_notify'))),
        isHost ? null : h('label', { class: 'check' }, i.active, h('span', {}, t('f_active')))));
    const saveBtn = h('button', { class: 'btn primary', type: 'submit', form: 'user-form' }, t('save'));
    const m = openModal({ title: editing ? t('edit_staff') : t('new_staff'), body: form, footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, t('cancel')), saveBtn] });
    form.addEventListener('submit', async (e) => {
      e.preventDefault(); err.classList.add('hidden');
      const body = { full_name: i.full_name.value, job_title: i.job_title.value, notify: i.notify.checked };
      if (!isHost) { body.role = roleSel.value; body.permissions = [...perms]; body.active = i.active.checked; }
      const ce = {};
      if (i.full_name.value.trim().length < 2) ce.full_name = 'invalid';
      if (!editing) { body.username = i.username.value.trim(); body.password = i.password.value; if (!/^[A-Za-z0-9._-]{3,32}$/.test(body.username)) ce.username = 'invalid'; if (body.password.length < 8) ce.password = 'weak'; }
      showFieldErrors(form, ce); if (Object.keys(ce).length) return;
      saveBtn.disabled = true;
      try {
        await api(editing ? 'PUT' : 'POST', editing ? `/api/users/${u.id}` : '/api/users', body);
        m.close(); toast(t('user_saved'), 'ok');
        if (!editing) toast(`${body.username} / ${body.password}`, '', t('new_temp_password'));
        loadStaff();
      } catch (ex) {
        saveBtn.disabled = false;
        if (ex.code === 'validation') showFieldErrors(form, ex.data.errors);
        else if (ex.code === 'username_taken') showFieldErrors(form, { username: 'invalid' });
        err.textContent = errText(ex); err.classList.remove('hidden');
      }
    });
  }
  function openResetModal(u) {
    const pw = h('input', { type: 'text', dir: 'ltr', value: genPassword(), autocomplete: 'off' });
    const err = h('div', { class: 'alert err hidden' });
    const form = h('form', { id: 'reset-form', class: 'stack', novalidate: true }, err, field(t('new_temp_password'), pw, { name: 'password', hint: t('temp_password_hint') }),
      h('button', { class: 'btn sm', type: 'button', onclick: () => { pw.value = genPassword(); } }, t('generate')));
    const m = openModal({ title: `${t('reset_password')} — ${u.full_name}`, body: form, footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, t('cancel')), h('button', { class: 'btn primary', type: 'submit', form: 'reset-form' }, t('save'))] });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await api('POST', `/api/users/${u.id}/reset-password`, { password: pw.value }); m.close(); toast(t('password_reset_ok', { pw: pw.value }), 'ok'); loadStaff(); }
      catch (ex) { if (ex.code === 'validation') showFieldErrors(form, ex.data.errors); else { err.textContent = errText(ex); err.classList.remove('hidden'); } }
    });
  }
  async function deleteUser(u) {
    if (!(await confirmDialog(t('confirm_delete_user', { name: u.full_name }), t('delete'), true))) return;
    try { await api('DELETE', `/api/users/${u.id}`); toast(t('user_deleted'), 'ok'); loadStaff(); } catch (e) { toast(errText(e), 'err'); }
  }

  // ---------------------------------------------------------------- activity
  async function buildActivity(main) {
    let users = [];
    if (S.me.role === 'HOST') { try { users = (await api('GET', '/api/users')).items; } catch { /* */ } }
    const userSel = h('select', { onchange: (e) => { S.logf.user_id = e.target.value; loadLogs(true); } }, h('option', { value: '' }, t('all_users')),
      users.map((u) => h('option', { value: u.id, selected: String(S.logf.user_id) === String(u.id) }, u.full_name)));
    const entSel = h('select', { onchange: (e) => { S.logf.entity = e.target.value; loadLogs(true); } }, h('option', { value: '' }, t('all_entities')),
      ['booking', 'user'].map((k) => h('option', { value: k, selected: S.logf.entity === k }, t('entity_' + k))));
    main.append(h('h2', { style: 'margin-bottom:.8rem' }, t('activity')),
      h('div', { class: 'filters' }, users.length ? field(t('by'), userSel) : null, field(t('all_entities'), entSel)),
      h('div', { class: 'table-wrap' }, h('table', { class: 'log' }, h('thead', {}, h('tr', {}, h('th', {}, t('at')), h('th', {}, t('by')), h('th', {}, t('activity')))), h('tbody', { id: 'logbody' }))),
      h('div', { id: 'logmore', style: 'text-align:center;margin-top:.8rem' }));
    loadLogs(true);
  }
  async function loadLogs(reset) {
    const body = document.getElementById('logbody'); if (!body) return;
    const offset = reset ? 0 : S.logs.items.length;
    const qs = new URLSearchParams({ limit: '50', offset: String(offset) });
    if (S.logf.user_id) qs.set('user_id', S.logf.user_id); if (S.logf.entity) qs.set('entity', S.logf.entity);
    try {
      const r = await api('GET', '/api/logs?' + qs);
      S.logs = reset ? r : { total: r.total, items: S.logs.items.concat(r.items) };
      clear(body).append(...S.logs.items.map((x) => {
        const d = x.details || {};
        const what = d.guest_name ? `${d.guest_name}${d.chalet ? ` · ${t('chalet_n', { n: d.chalet })}` : ''}` : d.username || d.full_name || '';
        return h('tr', {}, h('td', {}, fmtTime(x.at)), h('td', {}, x.user_name || '—'),
          h('td', {}, h('b', {}, t('act_' + x.action.replace('.', '_'))), what ? ` — ${what}` : '', logDetail(x)));
      }));
      const more = clear(document.getElementById('logmore'));
      more.append(h('div', { class: 'muted small' }, t('showing', { a: S.logs.items.length, b: S.logs.total })));
      if (S.logs.items.length < S.logs.total) more.append(h('button', { class: 'btn', type: 'button', onclick: () => loadLogs(false) }, t('load_more')));
    } catch (e) { clear(body).append(h('tr', {}, h('td', { colspan: 3 }, errText(e)))); }
  }

  // ---------------------------------------------------------------- account (admin + worker)
  function buildAccount(main) {
    const err = h('div', { class: 'alert err hidden', role: 'alert' });
    const cur = h('input', { type: 'password', autocomplete: 'current-password', dir: 'ltr' });
    const nw = h('input', { type: 'password', autocomplete: 'new-password', dir: 'ltr' });
    const pwForm = h('form', { class: 'stack', novalidate: true, onsubmit: async (e) => {
      e.preventDefault(); err.classList.add('hidden');
      try { await api('POST', '/api/me/password', { current: cur.value, password: nw.value }); cur.value = nw.value = ''; showFieldErrors(pwForm, {}); toast(t('password_changed'), 'ok'); }
      catch (ex) { if (ex.code === 'validation') showFieldErrors(pwForm, { current: ex.data.errors.current, password: ex.data.errors.password }); else { err.textContent = errText(ex); err.classList.remove('hidden'); } }
    } }, field(t('current_password'), cur, { name: 'current' }), field(t('new_password'), nw, { name: 'password' }), err, h('button', { class: 'btn primary', type: 'submit' }, t('change_password')));
    const pushBox = h('div', { class: 'stack', id: 'pushbox' });
    main.append(h('div', { class: 'stack', style: 'max-width:560px' },
      h('div', { class: 'card' }, h('div', { class: 'bold' }, S.me.full_name), h('div', { class: 'muted small' }, ltr('@' + S.me.username)), h('div', { style: 'margin-top:.4rem' }, h('span', { class: 'badge teal' }, t('role_' + S.me.role)))),
      h('div', { class: 'card stack' }, h('h3', {}, t('push_title')), pushBox),
      h('div', { class: 'card stack' }, h('h3', {}, t('change_password')), pwForm),
      h('div', { class: 'card row between' }, h('span', {}, t('language')), langBtn()),
      h('div', { class: 'muted small' }, t('install_hint'))));
    paintPush(pushBox);
  }

  // ---------------------------------------------------------------- notifications modal
  async function openNotifications() {
    const body = h('div', { class: 'stack' }, h('div', { class: 'muted' }, t('loading')));
    const m = openModal({ title: t('notifications'), body, footer: null });
    try {
      const r = await api('GET', '/api/notifications');
      clear(body);
      if (!r.items.length) body.append(h('div', { class: 'empty' }, t('no_notifications')));
      for (const n of r.items) body.append(h('div', { class: 'card', style: n.is_read ? 'opacity:.7' : 'border-color:var(--primary)' }, h('div', { class: 'bold' }, n.title), h('div', { class: 'small' }, n.body), h('div', { class: 'muted small' }, fmtTime(n.created_at))));
      if (r.unread) { await api('POST', '/api/notifications/read', {}); S.unread = 0; updateBell(); }
    } catch (e) { clear(body).append(h('div', { class: 'alert err' }, errText(e))); }
    return m;
  }

  // ============================================================ WORKER
  function renderWorker() {
    document.body.classList.add('has-nav');
    const main = h('main', { class: 'container', id: 'main', style: 'max-width:640px' });
    if (S.view !== 'account') S.view = 'work';
    $app.append(topbar(S.me.full_name),
      h('nav', { class: 'nav' }, h('button', { type: 'button', class: S.view === 'work' ? 'active' : '', onclick: () => { S.view = 'work'; render(); } }, t('bookings')),
        h('button', { type: 'button', class: S.view === 'account' ? 'active' : '', onclick: () => { S.view = 'account'; render(); } }, t('nav_account'))), main);
    if (S.view === 'account') return buildAccount(main);
    main.append(h('div', { class: 'wtabs', id: 'wtabs' }), h('div', { id: 'wlist', class: 'stack' }));
    loadWorker();
  }
  let workerSeq = 0;
  async function loadWorker() {
    const box = document.getElementById('wlist'); if (!box) return;
    const seq = ++workerSeq;
    try {
      const r = await api('GET', '/api/bookings?limit=200');
      if (seq !== workerSeq) return;
      S.wlist = r.items; S.today = r.today; paintWorker();
    } catch (e) { clear(box).append(h('div', { class: 'alert err' }, errText(e))); }
  }
  function paintWorker() {
    const box = document.getElementById('wlist'), tabs = document.getElementById('wtabs'); if (!box) return;
    const groups = {
      today: S.wlist.filter((b) => b.check_in === S.today), ongoing: S.wlist.filter((b) => b.check_in < S.today), upcoming: S.wlist.filter((b) => b.check_in > S.today),
    };
    clear(tabs).append(...[['today', 'nav_today'], ['ongoing', 'nav_ongoing'], ['upcoming', 'nav_upcoming']].map(([k, label]) =>
      h('button', { type: 'button', 'data-tab': k, class: S.wtab === k ? 'active' : '', onclick: () => { S.wtab = k; paintWorker(); } }, `${t(label)} (${groups[k].length})`)));
    clear(box);
    const items = groups[S.wtab];
    if (!items.length) { box.append(h('div', { class: 'empty card' }, t('no_bookings_worker'))); return; }
    for (const b of items) {
      const canMark = has('attendance.update');
      const st = b.attendance === 'ARRIVED' ? 'arrived' : b.attendance === 'NO_SHOW' ? 'noshow' : 'pending';
      const badgeCls = { arrived: 'green', noshow: 'red', pending: 'gray' }[st];
      box.append(h('article', { class: `wcard st-${st}`, 'data-id': b.id },
        h('div', { class: 'top' }, h('div', { class: 'big-chalet', title: t('chalet_n', { n: b.chalet }) }, String(b.chalet)),
          h('div', { class: 'grow' }, h('div', { class: 'guest' }, b.guest_name), h('div', { class: 'muted small' }, t('chalet_n', { n: b.chalet }))),
          h('span', { class: `badge ${badgeCls} wbadge` }, t('att_' + b.attendance))),
        h('div', { class: 'wdates' },
          h('div', { class: 'wd' }, h('span', { class: 'lbl' }, t('f_check_in')), h('span', { class: 'val' }, fmtDate(b.check_in))),
          h('div', { class: 'mid' }, h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'), h('span', { class: 'nights' }, b.nights === 1 ? t('nights_1') : t('nights', { n: b.nights }))),
          h('div', { class: 'wd' }, h('span', { class: 'lbl' }, t('f_check_out')), h('span', { class: 'val' }, fmtDate(b.check_out)))),
        h('div', { class: 'wprice' }, h('span', { class: 'lbl' }, t('f_price')), h('span', { class: 'val' }, fmtMoney(b.price))),
        b.phone ? h('a', { class: 'wcall', href: `tel:${b.phone}`, 'aria-label': t('call') }, h('span', { class: 'ico', 'aria-hidden': 'true' }, '📞'), h('span', { class: 'num' }, ltr(b.phone))) : null,
        b.notes ? h('div', { class: 'note' }, h('b', {}, t('notes') + ': '), b.notes) : null,
        canMark ? h('div', { class: 'wbtns' },
          h('button', { class: `wbtn yes ${b.attendance === 'ARRIVED' ? 'on' : ''}`, type: 'button', 'data-act': 'arrived', onclick: (e) => workerMark(b, 'ARRIVED', e.currentTarget) }, h('span', { class: 'ic', 'aria-hidden': 'true' }, '✓'), h('span', { class: 'tx' }, t('btn_arrived'))),
          h('button', { class: `wbtn no ${b.attendance === 'NO_SHOW' ? 'on' : ''}`, type: 'button', 'data-act': 'no_show', onclick: (e) => workerMark(b, 'NO_SHOW', e.currentTarget) }, h('span', { class: 'ic', 'aria-hidden': 'true' }, '✕'), h('span', { class: 'tx' }, t('btn_no_show')))) : null,
        b.attendance_by_name ? h('div', { class: 'wby' }, t('updated_by', { name: b.attendance_by_name, time: fmtTime(b.attendance_at) })) : null));
    }
  }
  async function workerMark(b, status, btn) {
    btn.disabled = true;
    try { await api('POST', `/api/bookings/${b.id}/attendance`, { status }); toast(`${t('att_' + status)} — ${b.guest_name}`, 'ok'); await loadWorker(); }
    catch (e) { toast(errText(e), 'err'); btn.disabled = false; }
  }

  // ============================================================ PWA / push
  let swReg = null;
  function registerSW() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
    navigator.serviceWorker.register('/sw.js').then((r) => { swReg = r; }).catch(() => {});
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'refresh') refreshCurrent(); });
  }
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const urlB64ToU8 = (s) => { const p = '='.repeat((4 - (s.length % 4)) % 4); const b = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };

  async function paintPush(box) {
    clear(box);
    if (!window.isSecureContext) { box.append(h('div', { class: 'alert info' }, t('push_https'))); return; }
    if (!pushSupported()) { box.append(h('div', { class: 'alert info' }, t('push_unsupported'))); return; }
    let sub = null;
    try { const reg = await navigator.serviceWorker.ready; sub = await reg.pushManager.getSubscription(); } catch { /* */ }
    const on = !!sub && Notification.permission === 'granted';
    box.append(h('div', { class: `alert ${on ? 'ok' : 'info'}` }, Notification.permission === 'denied' ? t('push_denied') : on ? t('push_on') : t('push_off')));
    if (Notification.permission !== 'denied') {
      box.append(h('button', { class: `btn ${on ? '' : 'primary'}`, type: 'button', id: 'push-toggle', onclick: async (e) => {
        e.currentTarget.disabled = true;
        try { on ? await disablePush(sub) : await enablePush(); } catch (ex) { toast(ex instanceof ApiError ? errText(ex) : t('err_generic'), 'err'); }
        paintPush(box);
      } }, on ? t('push_disable') : t('push_enable')));
    }
    if (on) box.append(h('button', { class: 'btn', type: 'button', id: 'push-test', onclick: async () => { try { await api('POST', '/api/push/test', {}); toast(t('push_test_sent'), 'ok'); } catch (ex) { toast(errText(ex), 'err'); } } }, t('push_test')));
  }
  async function enablePush() {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return;
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToU8(S.vapidKey) });
    await api('POST', '/api/push/subscribe', sub.toJSON());
    toast(t('push_ok'), 'ok');
  }
  async function disablePush(sub) {
    if (sub) { await api('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
    toast(t('push_off_ok'), 'ok');
  }

  boot();
})();
