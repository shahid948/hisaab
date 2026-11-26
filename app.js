'use strict';
/* =========================================================
   Hisaab: bill splitter
   - All money is stored as integer paise/cents to avoid
     floating-point errors (₹10.10 => 1010).
   - Data lives in localStorage, so no server is needed.
   ========================================================= */

const STORE_KEY = 'hisaab.v1';
const CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD', 'AUD', 'CAD', 'JPY', 'NPR', 'LKR', 'BDT', 'THB', 'MYR'];
const CATS = [
  ['food', 'Food & drinks', '🍽️'], ['groceries', 'Groceries', '🛒'], ['transport', 'Transport', '🚕'],
  ['travel', 'Flights & trains', '✈️'], ['stay', 'Stay & hotel', '🏨'], ['rent', 'Rent', '🏠'],
  ['utilities', 'Bills & utilities', '💡'], ['shopping', 'Shopping', '🛍️'], ['fun', 'Entertainment', '🎬'],
  ['health', 'Health', '💊'], ['gifts', 'Gifts', '🎁'], ['other', 'Other', '📦'],
];
const CAT = Object.fromEntries(CATS.map(([id, label, icon]) => [id, { id, label, icon }]));
const SPLIT_MODES = [
  ['equal', 'Equally'], ['exact', 'Exact amounts'], ['percent', 'Percentages'],
  ['shares', 'Shares'], ['adjust', 'Adjustment'], ['itemized', 'Itemized bill'],
];
const TABS = [
  ['expenses', 'Expenses'], ['balances', 'Balances'], ['settle', 'Settle up'],
  ['insights', 'Insights'], ['members', 'People'], ['settings', 'Settings'],
];

/* ---------------- State ---------------- */
let state = load();
const ui = { tab: 'expenses', search: '', cat: '', member: '', simplify: true };
let form = null; // the expense/payment currently being edited in the modal

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s && Array.isArray(s.groups)) return s;
  } catch (e) { /* storage blocked or corrupt: start fresh */ }
  return { groups: [], active: null, theme: 'auto' };
}
function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
  catch (e) { toast('Could not save. Browser storage is full or blocked.'); }
}
const G = () => state.groups.find(g => g.id === state.active) || null;

/* ---------------- Helpers ---------------- */
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
const num = v => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return isFinite(n) ? n : 0; };
const toC = v => Math.round(num(v) * 100);
const sum = arr => arr.reduce((a, b) => a + b, 0);
function localDate(offsetDays = 0) {
  const d = new Date(); d.setDate(d.getDate() + offsetDays);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
}

const fmtCache = {};
function fmt(c, cur) {
  cur = cur || G()?.currency || 'INR';
  const f = fmtCache[cur] || (fmtCache[cur] = new Intl.NumberFormat(cur === 'INR' ? 'en-IN' : undefined, { style: 'currency', currency: cur, maximumFractionDigits: 2 }));
  return f.format((c || 0) / 100);
}
function sym(cur) {
  cur = cur || G()?.currency || 'INR';
  try { return new Intl.NumberFormat('en', { style: 'currency', currency: cur }).formatToParts(0).find(p => p.type === 'currency').value; }
  catch { return cur; }
}
function member(g, id) { return g.members.find(m => m.id === id) || { id, name: 'Removed', upi: '' }; }
const mName = (g, id) => member(g, id).name;
function hue(s) { let h = 7; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return Math.round((h % 1000) * 137.508) % 360; }
function avatar(m, size = '') {
  const ini = m.name.trim().split(/\s+/).map(w => [...w][0] || '').slice(0, 2).join('').toUpperCase() || '?';
  return `<span class="avatar ${size}" style="--h:${hue(m.name)}" aria-hidden="true">${esc(ini)}</span>`;
}
function involves(e, id) {
  if (e.type === 'payment') return e.from === id || e.to === id;
  return e.payers.some(p => p[0] === id) || e.shares.some(s => s[0] === id);
}

/* Split `total` (integer) in proportion to `weights`, so the parts
   always add up exactly to total. Leftover paise go to the largest remainders. */
function allocate(total, weights) {
  const w = weights.map(x => Math.max(0, x));
  const s = sum(w);
  if (s <= 0) return w.map(() => 0);
  const raw = w.map(x => total * x / s);
  const base = raw.map(Math.floor);
  let rem = total - sum(base);
  const order = raw.map((r, i) => [r - base[i], i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; k < rem; k++) base[order[k % order.length][1]]++;
  return base;
}

/* ---------------- Core maths ---------------- */
function balances(g) {
  const b = {};
  const get = id => b[id] || (b[id] = { paid: 0, share: 0, sent: 0, recv: 0, net: 0 });
  g.members.forEach(m => get(m.id));
  for (const e of g.expenses) {
    if (e.type === 'payment') { get(e.from).sent += e.amount; get(e.to).recv += e.amount; }
    else { e.payers.forEach(([id, c]) => get(id).paid += c); e.shares.forEach(([id, c]) => get(id).share += c); }
  }
  // net > 0  => the group owes this person; net < 0 => this person owes the group
  for (const id in b) { const x = b[id]; x.net = x.paid - x.share + x.sent - x.recv; }
  return b;
}

/* Fewest-payments settlement: repeatedly match biggest debtor with biggest creditor. */
function simplify(net) {
  const cred = [], debt = [];
  for (const [id, v] of Object.entries(net)) { if (v > 0) cred.push({ id, v }); else if (v < 0) debt.push({ id, v: -v }); }
  const out = [];
  while (cred.length && debt.length) {
    cred.sort((a, b) => b.v - a.v); debt.sort((a, b) => b.v - a.v);
    const c = cred[0], d = debt[0], amt = Math.min(c.v, d.v);
    out.push({ from: d.id, to: c.id, amount: amt });
    c.v -= amt; d.v -= amt;
    if (!c.v) cred.shift();
    if (!d.v) debt.shift();
  }
  return out;
}

/* Who owes whom directly, without simplification (A pays only people A actually owes). */
function pairwise(g) {
  const pw = {};
  const add = (a, b, v) => { if (a !== b) pw[a + '|' + b] = (pw[a + '|' + b] || 0) + v; };
  for (const e of g.expenses) {
    if (e.type === 'payment') { add(e.to, e.from, e.amount); continue; }
    if (!e.amount) continue;
    for (const [i, s] of e.shares) for (const [j, p] of e.payers) add(i, j, s * p / e.amount);
  }
  const out = [], seen = new Set();
  for (const k in pw) {
    const [a, b] = k.split('|'), key = [a, b].sort().join('|');
    if (seen.has(key)) continue; seen.add(key);
    const d = Math.round((pw[a + '|' + b] || 0) - (pw[b + '|' + a] || 0));
    if (d > 0) out.push({ from: a, to: b, amount: d });
    else if (d < 0) out.push({ from: b, to: a, amount: -d });
  }
  return out.sort((x, y) => y.amount - x.amount);
}

/* Works out each person's share for the expense form. Returns {ok, shares, total, msg}. */
function computeSplit(f, g) {
  const ids = g.members.map(m => m.id);
  const r = { ok: false, shares: {}, total: 0, msg: '', breakdown: null };
  const fail = msg => ({ ...r, shares: {}, msg });

  if (f.splitMode === 'itemized') {
    const sub = {}; let subtotal = 0;
    for (const [k, it] of f.items.entries()) {
      const p = toC(it.price);
      if (!p) continue;
      if (p < 0) return fail('Item prices must be positive');
      const who = it.who.filter(id => ids.includes(id));
      if (!who.length) return fail(`Tick who had "${it.name || 'item ' + (k + 1)}"`);
      allocate(p, who.map(() => 1)).forEach((v, i) => sub[who[i]] = (sub[who[i]] || 0) + v);
      subtotal += p;
    }
    if (!subtotal) return fail('Add at least one item with a price');
    const tax = Math.round(subtotal * num(f.tax) / 100);
    const svc = Math.round(subtotal * num(f.service) / 100);
    const disc = toC(f.discount), tip = toC(f.tip);
    const total = subtotal + tax + svc - disc + tip;
    if (total <= 0) return fail('The discount is larger than the bill');
    const sids = Object.keys(sub);
    allocate(total, sids.map(id => sub[id])).forEach((v, i) => r.shares[sids[i]] = v);
    return { ...r, ok: true, total, breakdown: { subtotal, tax, svc, disc, tip } };
  }

  const total = toC(f.amount);
  r.total = total;
  if (total <= 0) return fail('Enter the total amount');

  if (f.splitMode === 'equal') {
    const who = f.equal.filter(id => ids.includes(id));
    if (!who.length) return fail('Tick at least one person');
    allocate(total, who.map(() => 1)).forEach((v, i) => r.shares[who[i]] = v);
  } else if (f.splitMode === 'exact') {
    let s = 0;
    for (const id of ids) { const v = toC(f.exact[id]); if (v < 0) return fail('Amounts cannot be negative'); if (v) { r.shares[id] = v; s += v; } }
    const left = total - s;
    if (left > 0) return fail(`${fmt(left)} left to assign`);
    if (left < 0) return fail(`${fmt(-left)} more than the total`);
  } else if (f.splitMode === 'percent') {
    const w = ids.map(id => num(f.percent[id]));
    if (w.some(x => x < 0)) return fail('Percentages cannot be negative');
    const s = sum(w);
    if (Math.abs(s - 100) > 0.001) return fail(`Percentages add up to ${+s.toFixed(2)}%. They need to make 100%.`);
    allocate(total, w).forEach((v, i) => { if (v) r.shares[ids[i]] = v; });
  } else if (f.splitMode === 'shares') {
    const w = ids.map(id => num(f.shares[id]));
    if (w.some(x => x < 0)) return fail('Shares cannot be negative');
    if (!w.some(x => x > 0)) return fail('Give at least one person a share');
    allocate(total, w).forEach((v, i) => { if (v) r.shares[ids[i]] = v; });
  } else if (f.splitMode === 'adjust') {
    const who = f.equal.filter(id => ids.includes(id));
    if (!who.length) return fail('Tick at least one person');
    const adj = who.map(id => toC(f.adjust[id]));
    const pool = total - sum(adj);
    if (pool < 0) return fail('Adjustments add up to more than the total');
    allocate(pool, who.map(() => 1)).forEach((v, i) => r.shares[who[i]] = v + adj[i]);
    if (Object.values(r.shares).some(v => v < 0)) return fail('Someone\'s share went below zero. Check the adjustments.');
  }
  return { ...r, ok: true };
}

function computePayers(f, g, total) {
  const ids = g.members.map(m => m.id);
  if (f.payMode === 'single') {
    if (!ids.includes(f.payer)) return { ok: false, msg: 'Choose who paid' };
    return { ok: true, payers: { [f.payer]: total } };
  }
  const p = {}; let s = 0;
  for (const id of ids) { const v = toC(f.payers[id]); if (v < 0) return { ok: false, msg: 'Paid amounts cannot be negative' }; if (v) { p[id] = v; s += v; } }
  if (s < total) return { ok: false, msg: `Paid by: ${fmt(total - s)} still not covered` };
  if (s > total) return { ok: false, msg: `Paid by: ${fmt(s - total)} more than the total` };
  return { ok: true, payers: p };
}

function buildExpense(f, sp, pp, prev) {
  return {
    id: f.id || uid(), type: 'expense',
    desc: f.desc.trim() || CAT[f.category].label,
    amount: sp.total, date: f.date || localDate(), category: f.category, notes: (f.notes || '').trim(),
    payers: Object.entries(pp.payers),
    shares: Object.entries(sp.shares).filter(([, v]) => v),
    config: {
      payMode: f.payMode, payers: f.payers, splitMode: f.splitMode, equal: f.equal, exact: f.exact,
      percent: f.percent, shares: f.shares, adjust: f.adjust, items: f.items,
      tax: f.tax, service: f.service, discount: f.discount, tip: f.tip,
    },
    created: prev?.created || Date.now(),
  };
}

/* ---------------- Rendering ---------------- */
function render() {
  applyTheme();
  renderGroupSelect();
  const g = G();
  $('#fab').hidden = !g || g.members.length < 2 || ['members', 'settings'].includes(ui.tab);
  if (!g) { $('#app').innerHTML = welcomeHTML(); return; }

  const b = balances(g);
  const spend = sum(g.expenses.filter(e => e.type !== 'payment').map(e => e.amount));
  const open = simplify(Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.net]))).length;

  let panel = '';
  switch (ui.tab) {
    case 'balances': panel = balancesPanel(g, b); break;
    case 'settle': panel = settlePanel(g, b); break;
    case 'insights': panel = insightsPanel(g); break;
    case 'members': panel = membersPanel(g); break;
    case 'settings': panel = settingsPanel(g); break;
    default: panel = expensesPanel(g);
  }
  $('#app').innerHTML = heroHTML(g, b, spend, open) +
    `<nav class="tabs" role="tablist">${TABS.map(([id, l]) => `<button class="tab ${ui.tab === id ? 'on' : ''}" role="tab" aria-selected="${ui.tab === id}" data-act="tab" data-v="${id}">${l}</button>`).join('')}</nav>` +
    `<section id="panel">${panel}</section>`;
}

function renderGroupSelect() {
  const sel = $('#groupSelect');
  sel.hidden = !state.groups.length;
  sel.innerHTML = state.groups.map(g => `<option value="${g.id}" ${g.id === state.active ? 'selected' : ''}>${esc(g.name)}</option>`).join('');
}

function applyTheme() {
  const t = state.theme || 'auto';
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  const btn = $('#themeBtn');
  btn.textContent = { auto: '🌓', light: '☀️', dark: '🌙' }[t];
  btn.title = `Theme: ${t} (click to change)`;
}

function welcomeHTML() {
  const feats = [
    ['⚖️', 'Six ways to split', 'Equal, exact, percentage, shares, adjustments or item by item'],
    ['🧾', 'Itemized receipts', 'Tax, GST, service charge, tip and discounts shared fairly'],
    ['👥', 'Multiple payers', 'Two friends paid one bill? Record both amounts'],
    ['🔁', 'Fewest payments', 'Simplifies a web of debts into the minimum transfers'],
    ['📲', 'UPI and WhatsApp', 'Pay with one tap and share the summary with the group'],
    ['💱', 'Any currency', 'Pick the group currency and convert foreign bills'],
    ['📊', 'Insights', 'Spending by category, person and month'],
    ['💾', 'Backup and export', 'JSON backup, import and CSV for Excel'],
  ];
  return `<section class="welcome">
    <h1>Split any bill.<br><em>Keep every friend.</em></h1>
    <p class="lead">Trips, flatmates, dinners, office lunches, weddings. Hisaab keeps the account so nobody has to remember who paid for the cab.</p>
    <div class="row-btns">
      <button class="btn primary lg" data-act="new-group">Create a group</button>
      <button class="btn ghost lg" data-act="demo">Try a demo trip</button>
    </div>
    <ul class="feature-grid">${feats.map(([i, t, d]) => `<li><span class="fi">${i}</span><b>${t}</b><span>${d}</span></li>`).join('')}</ul>
    <p class="fine">Everything is saved in this browser only. No sign-up, no ads, no server.</p>
  </section>`;
}

function heroHTML(g, b, spend, open) {
  let mine = '';
  if (g.me && b[g.me]) {
    const n = b[g.me].net;
    mine = n === 0 ? `<span class="pill">✓ You're settled</span>`
      : n > 0 ? `<span class="pill pos">You get back <b class="mono">${fmt(n)}</b></span>`
        : `<span class="pill neg">You owe <b class="mono">${fmt(-n)}</b></span>`;
  }
  const n = g.members.length;
  return `<section class="hero">
    <div class="hero-top">
      <div><p class="eyebrow">${n} ${n === 1 ? 'person' : 'people'} · ${g.expenses.length} entries · ${esc(g.currency)}</p><h1>${esc(g.name)}</h1></div>
      ${mine}
    </div>
    <div class="hero-stats">
      <div><span>Total group spend</span><b class="mono">${fmt(spend)}</b></div>
      <div><span>Average per person</span><b class="mono">${fmt(n ? Math.round(spend / n) : 0)}</b></div>
      <div><span>Payments to settle</span><b class="mono">${open}</b></div>
    </div>
  </section>`;
}

function emptyHTML(icon, title, text, action = '') {
  return `<div class="card empty"><div class="big">${icon}</div><h3>${title}</h3><p>${text}</p>${action}</div>`;
}

/* ----- Expenses tab ----- */
function expensesPanel(g) {
  if (g.members.length < 2) return emptyHTML('👥', 'Add people first', 'A group needs at least two people before you can split anything.', '<button class="btn primary" data-act="tab" data-v="members">Add people</button>');
  return `<div class="toolbar">
      <input class="input search" type="search" placeholder="Search expenses, people, notes…" data-ui="search" value="${esc(ui.search)}" aria-label="Search">
      <select class="input" data-ui="cat" aria-label="Filter by category"><option value="">All categories</option>${CATS.map(([id, l, i]) => `<option value="${id}" ${ui.cat === id ? 'selected' : ''}>${i} ${l}</option>`).join('')}</select>
      <select class="input" data-ui="member" aria-label="Filter by person"><option value="">Everyone</option>${g.members.map(m => `<option value="${m.id}" ${ui.member === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
      <button class="btn ghost" data-act="add-payment">💸 Record payment</button>
    </div>
    <div id="expList">${expenseListHTML(g)}</div>`;
}

function expenseListHTML(g) {
  if (!g.expenses.length) return emptyHTML('🧾', 'No expenses yet', 'Add the first bill: dinner, cab, rent, anything.', '<button class="btn primary" data-act="add-expense">+ Add expense</button>');
  const q = ui.search.trim().toLowerCase();
  const list = [...g.expenses]
    .sort((a, b) => b.date.localeCompare(a.date) || (b.created || 0) - (a.created || 0))
    .filter(e => {
      if (ui.cat && (e.type === 'payment' || e.category !== ui.cat)) return false;
      if (ui.member && !involves(e, ui.member)) return false;
      if (q) {
        const hay = (e.type === 'payment'
          ? `payment settle ${mName(g, e.from)} ${mName(g, e.to)}`
          : `${e.desc} ${CAT[e.category]?.label} ${e.payers.map(p => mName(g, p[0])).join(' ')} ${e.shares.map(s => mName(g, s[0])).join(' ')}`) + ' ' + (e.notes || '');
        if (!hay.toLowerCase().includes(q)) return false;
      }
      return true;
    });
  if (!list.length) return emptyHTML('🔍', 'Nothing matches', 'Try a different search or filter.');

  const months = new Map();
  for (const e of list) { const k = e.date.slice(0, 7); if (!months.has(k)) months.set(k, []); months.get(k).push(e); }
  let html = '';
  for (const [k, items] of months) {
    const [y, m] = k.split('-').map(Number);
    const label = new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    const total = sum(items.filter(e => e.type !== 'payment').map(e => e.amount));
    html += `<div class="month-head"><span>${label}</span><small>Spent <span class="mono">${fmt(total)}</span></small></div>
      <div class="card">${items.map(e => rowHTML(g, e)).join('')}</div>`;
  }
  return html;
}

function rowHTML(g, e) {
  const d = new Date(e.date + 'T00:00');
  const date = `<span class="row-date"><b>${d.getDate()}</b>${d.toLocaleDateString('en-IN', { month: 'short' })}</span>`;
  if (e.type === 'payment') {
    let me = '';
    if (g.me === e.from) me = '<small class="pos">you paid</small>';
    else if (g.me === e.to) me = '<small class="neg">you received</small>';
    return `<button class="row is-pay" data-act="edit" data-id="${e.id}">${date}<span class="row-ico">💸</span>
      <span class="row-main"><span class="row-title">${esc(mName(g, e.from))} paid ${esc(mName(g, e.to))}</span><span class="row-sub">Settlement${e.notes ? ' · ' + esc(e.notes) : ''}</span></span>
      <span class="row-amt"><b class="mono">${fmt(e.amount)}</b>${me}</span></button>`;
  }
  const cat = CAT[e.category] || CAT.other;
  const payer = e.payers.length > 1 ? `${e.payers.length} people paid` : `${esc(mName(g, e.payers[0]?.[0]))} paid`;
  const mode = (SPLIT_MODES.find(m => m[0] === e.config?.splitMode) || [0, 'custom'])[1].toLowerCase();
  let me = '';
  if (g.me) {
    const paid = sum(e.payers.filter(p => p[0] === g.me).map(p => p[1]));
    const share = sum(e.shares.filter(s => s[0] === g.me).map(s => s[1]));
    const diff = paid - share;
    me = !paid && !share ? '<small>not involved</small>'
      : diff > 0 ? `<small class="pos">you lent ${fmt(diff)}</small>`
        : diff < 0 ? `<small class="neg">you owe ${fmt(-diff)}</small>` : '<small>you\'re even</small>';
  }
  return `<button class="row" data-act="edit" data-id="${e.id}">${date}<span class="row-ico">${cat.icon}</span>
    <span class="row-main"><span class="row-title">${esc(e.desc)}</span><span class="row-sub">${payer} · split ${mode} · ${e.shares.length} ${e.shares.length === 1 ? 'person' : 'people'}</span></span>
    <span class="row-amt"><b class="mono">${fmt(e.amount)}</b>${me}</span></button>`;
}

/* ----- Balances tab ----- */
function balancesPanel(g, b) {
  if (!g.expenses.length) return emptyHTML('⚖️', 'No balances yet', 'Add an expense and everyone\'s balance shows up here.');
  const max = Math.max(1, ...g.members.map(m => Math.abs(b[m.id].net)));
  const rows = [...g.members].sort((x, y) => b[y.id].net - b[x.id].net).map(m => {
    const x = b[m.id], n = x.net, w = Math.abs(n) / max * 50;
    const amt = n === 0 ? '<span class="bal-amt">Settled<small>✓</small></span>'
      : n > 0 ? `<span class="bal-amt pos">+${fmt(n)}<small>gets back</small></span>`
        : `<span class="bal-amt neg">−${fmt(-n)}<small>owes</small></span>`;
    const settled = [x.sent && ` · Sent ${fmt(x.sent)}`, x.recv && ` · Received ${fmt(x.recv)}`].filter(Boolean).join('');
    return `<div class="bal"><div class="bal-head">${avatar(m)}<div><b>${esc(m.name)}${g.me === m.id ? ' <small>(you)</small>' : ''}</b>
      <small>Paid ${fmt(x.paid)} · Share ${fmt(x.share)}${settled}</small></div>${amt}</div>
      <div class="bar">${n ? `<span class="${n > 0 ? 'pos' : 'neg'}" style="width:${w}%;${n > 0 ? 'left:50%' : 'right:50%'}"></span>` : ''}</div></div>`;
  }).join('');
  return `<p class="hint">Green means the group owes them money. Red means they owe the group. Balance = what they paid − their share ± settlements.</p><div class="card">${rows}</div>`;
}

/* ----- Settle-up tab ----- */
function settleList(g, b) {
  const net = Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.net]));
  return ui.simplify ? simplify(net) : pairwise(g);
}
function settlePanel(g, b) {
  const list = settleList(g, b);
  const toggle = `<label class="switch"><input type="checkbox" data-ui="simplify" ${ui.simplify ? 'checked' : ''}><span class="track"></span>Simplify debts (fewest payments)</label>`;
  if (!list.length) {
    return `<div class="settle-head">${toggle}</div>` + (g.expenses.length
      ? `<div class="card celebrate"><div class="big">🎉</div><h3>Everyone is settled up</h3><p class="hint">Nobody owes anybody anything.</p></div>`
      : emptyHTML('🤝', 'Nothing to settle', 'Once you add expenses, the payments needed to square up appear here.'));
  }
  const rows = list.map(t => {
    const from = member(g, t.from), to = member(g, t.to);
    const upi = g.currency === 'INR' && to.upi
      ? `<a class="btn sm ghost" href="${upiLink(g, to, t.amount)}">📲 Pay via UPI</a>` : '';
    return `<div class="transfer">
      <span class="t-people">${avatar(from)}${avatar(to)}</span>
      <div class="t-main"><b>${esc(from.name)}</b><span class="arrow">pays</span><b>${esc(to.name)}</b></div>
      <b class="mono t-amt">${fmt(t.amount)}</b>
      <div class="t-actions">${upi}<button class="btn sm" data-act="record" data-from="${t.from}" data-to="${t.to}" data-amt="${t.amount}">✓ Mark as paid</button></div>
    </div>`;
  }).join('');
  return `<div class="settle-head">${toggle}<span class="hint" style="margin:0">${list.length} payment${list.length > 1 ? 's' : ''} to square up</span></div>
    <div class="card">${rows}</div>
    <p class="hint" style="margin-top:12px">${ui.simplify
      ? 'Simplified: money can flow between people who never shared a bill, but there are as few transfers as possible.'
      : 'Direct: everyone pays back only the people they actually owe. This can mean more transfers.'}
      ${g.currency === 'INR' ? 'Add UPI IDs under People to get one-tap UPI buttons (they open on phones with a UPI app).' : ''}</p>
    <div class="share-row">
      <button class="btn primary" data-act="share-wa">Share on WhatsApp</button>
      <button class="btn ghost" data-act="copy-summary">📋 Copy summary</button>
      <button class="btn ghost" data-act="add-payment">💸 Record other payment</button>
    </div>`;
}
function upiLink(g, to, amt) {
  const p = new URLSearchParams({ pa: to.upi, pn: to.name, am: (amt / 100).toFixed(2), cu: 'INR', tn: `Hisaab: ${g.name}`.slice(0, 50) });
  return 'upi://pay?' + p.toString();
}
function summaryText(g) {
  const b = balances(g);
  const spend = sum(g.expenses.filter(e => e.type !== 'payment').map(e => e.amount));
  const list = settleList(g, b);
  const lines = [`🧾 *${g.name}*`, `Total spent: ${fmt(spend)}`, ''];
  lines.push('*Balances*');
  g.members.forEach(m => { const n = b[m.id].net; lines.push(`${m.name}: ${n === 0 ? 'settled' : n > 0 ? 'gets back ' + fmt(n) : 'owes ' + fmt(-n)}`); });
  lines.push('', list.length ? '*To settle up*' : '✅ Everyone is settled up!');
  list.forEach(t => { const to = member(g, t.to); lines.push(`• ${mName(g, t.from)} → ${to.name}: ${fmt(t.amount)}${to.upi && g.currency === 'INR' ? ` (UPI: ${to.upi})` : ''}`); });
  lines.push('', '_Made with Hisaab_');
  return lines.join('\n');
}

/* ----- Insights tab ----- */
function hbars(items, total, alt = false) {
  const max = Math.max(1, ...items.map(i => i.value));
  return items.map(i => `<div class="hbar"><span class="lbl">${i.label}</span><span class="track"><span class="fill ${alt ? 'alt' : ''}" style="width:${i.value / max * 100}%"></span></span>
    <span class="val">${fmt(i.value)}<small>${total ? Math.round(i.value / total * 100) + '%' : ''}</small></span></div>`).join('');
}
function insightsPanel(g) {
  const exps = g.expenses.filter(e => e.type !== 'payment');
  if (!exps.length) return emptyHTML('📊', 'No data yet', 'Insights appear once you add some expenses.');
  const total = sum(exps.map(e => e.amount));
  const biggest = exps.reduce((a, e) => e.amount > a.amount ? e : a, exps[0]);
  const days = new Set(exps.map(e => e.date)).size;

  const byCat = {}; exps.forEach(e => byCat[e.category] = (byCat[e.category] || 0) + e.amount);
  const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]).map(([id, v]) => ({ label: `${CAT[id]?.icon || ''} ${CAT[id]?.label || id}`, value: v }));

  const b = balances(g);
  const people = [...g.members].sort((x, y) => b[y.id].share - b[x.id].share);
  const maxP = Math.max(1, ...people.map(m => Math.max(b[m.id].share, b[m.id].paid)));
  const personRows = people.map(m => `<div class="hbar"><span class="lbl">${esc(m.name)}</span>
    <span class="dual"><span class="track"><span class="fill" style="width:${b[m.id].share / maxP * 100}%"></span></span><span class="track"><span class="fill alt" style="width:${b[m.id].paid / maxP * 100}%"></span></span></span>
    <span class="val">${fmt(b[m.id].share)}<small>paid ${fmt(b[m.id].paid)}</small></span></div>`).join('');

  const byMonth = {}; exps.forEach(e => { const k = e.date.slice(0, 7); byMonth[k] = (byMonth[k] || 0) + e.amount; });
  const months = Object.entries(byMonth).sort().map(([k, v]) => { const [y, m] = k.split('-').map(Number); return { label: new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }), value: v }; });

  const top = [...exps].sort((a, b) => b.amount - a.amount).slice(0, 5).map(e => ({ label: `${CAT[e.category]?.icon || ''} ${esc(e.desc)}`, value: e.amount }));

  return `<div class="stats">
      <div class="stat"><span>Total spent</span><b class="mono">${fmt(total)}</b><small>${exps.length} expenses</small></div>
      <div class="stat"><span>Average expense</span><b class="mono">${fmt(Math.round(total / exps.length))}</b><small>per bill</small></div>
      <div class="stat"><span>Per day</span><b class="mono">${fmt(Math.round(total / days))}</b><small>over ${days} day${days > 1 ? 's' : ''}</small></div>
      <div class="stat"><span>Biggest bill</span><b class="mono">${fmt(biggest.amount)}</b><small>${esc(biggest.desc)}</small></div>
    </div>
    <h3 class="section-title">By category</h3><div class="card">${hbars(cats, total)}</div>
    <h3 class="section-title">By person</h3><div class="card"><div class="legend"><span><i style="background:var(--accent)"></i>Their share (what they consumed)</span><span><i style="background:var(--pos)"></i>What they paid</span></div>${personRows}</div>
    <h3 class="section-title">Top expenses</h3><div class="card">${hbars(top, total)}</div>
    ${months.length > 1 ? `<h3 class="section-title">By month</h3><div class="card">${hbars(months, total, true)}</div>` : ''}`;
}

/* ----- People tab ----- */
function membersPanel(g) {
  const rows = g.members.map(m => `<div class="member">${avatar(m)}
      <input class="input bare" data-mname="${m.id}" value="${esc(m.name)}" maxlength="30" aria-label="Name">
      <input class="input bare upi" data-mupi="${m.id}" value="${esc(m.upi || '')}" placeholder="UPI ID (optional)" aria-label="UPI ID for ${esc(m.name)}">
      <button class="chip ${g.me === m.id ? 'on' : ''}" data-act="set-me" data-id="${m.id}" title="Mark this person as you">${g.me === m.id ? '★ Me' : '☆ Me'}</button>
      <button class="icon-btn" data-act="del-member" data-id="${m.id}" title="Remove ${esc(m.name)}" aria-label="Remove ${esc(m.name)}">✕</button>
    </div>`).join('');
  return `<form class="card add-member" data-form="add-member">
      <input class="input" name="name" placeholder="Add a person, e.g. Riya" maxlength="30" required aria-label="Name">
      <input class="input" name="upi" placeholder="UPI ID (optional), e.g. riya@okicici" aria-label="UPI ID">
      <button class="btn primary">Add person</button>
    </form>
    <p class="hint" style="margin-top:12px">Tap a name to rename it. Mark yourself with ★ Me to see "you owe / you lent" on every bill. Someone who joined later can simply be left out of earlier bills.</p>
    ${g.members.length ? `<div class="card">${rows}</div>` : ''}`;
}

/* ----- Settings tab ----- */
function settingsPanel(g) {
  return `<div class="settings-grid">
    <div class="card pad">
      <h3 class="section-title" style="margin-top:0">Group</h3>
      <label class="field"><span>Group name</span><input data-gs="name" value="${esc(g.name)}" maxlength="40"></label>
      <label class="field"><span>Currency</span><select data-gs="currency">${CURRENCIES.map(c => `<option ${c === g.currency ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
      <p class="hint" style="margin:0">Changing currency only changes the symbol. Amounts are not converted. For a bill in another currency, use "Paid in another currency?" when adding it.</p>
    </div>
    <div class="card pad">
      <h3 class="section-title" style="margin-top:0">Backup and export</h3>
      <div class="btn-stack">
        <button class="btn ghost sm" data-act="export-json">⬇ Backup this group (JSON)</button>
        <button class="btn ghost sm" data-act="export-all">⬇ Backup all groups</button>
        <button class="btn ghost sm" data-act="export-csv">⬇ Export CSV (Excel)</button>
        <button class="btn ghost sm" data-act="import">⬆ Import backup</button>
      </div>
      <p class="hint" style="margin:12px 0 0">Data lives only in this browser. Send a backup file to a friend so they can import it on their phone.</p>
    </div>
    <div class="card pad">
      <h3 class="section-title" style="margin-top:0">How the split modes work</h3>
      <ul class="how">
        <li><b>Equally</b>: tick who shares the bill.</li>
        <li><b>Exact amounts</b>: type each person's amount.</li>
        <li><b>Percentages</b>: must add up to 100%.</li>
        <li><b>Shares</b>: ratios, e.g. couple = 2, kid = 0.5.</li>
        <li><b>Adjustment</b>: equal split plus or minus extra for someone.</li>
        <li><b>Itemized</b>: per-item with tax, service charge, tip and discount.</li>
      </ul>
    </div>
    <div class="card pad">
      <h3 class="section-title" style="margin-top:0">Danger zone</h3>
      <div class="btn-stack">
        <button class="btn ghost sm danger" data-act="clear-expenses">Clear all expenses</button>
        <button class="btn ghost sm danger" data-act="delete-group">Delete this group</button>
        <button class="btn ghost sm danger" data-act="reset-all">Erase everything</button>
      </div>
    </div>
  </div>`;
}

/* ---------------- Modals ---------------- */
function openModal(html) {
  $('#modalRoot').innerHTML = `<div class="overlay" data-overlay><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
  document.body.classList.add('noscroll');
  $('#toast').classList.remove('show'); // don't let an old notification cover the pop-up
  // Focus the first field right away on desktop (on phones it would pop the keyboard over the form)
  if (matchMedia('(pointer: fine)').matches) $('#modalRoot [autofocus]')?.focus();
}
function closeModal() {
  $('#modalRoot').innerHTML = '';
  document.body.classList.remove('noscroll');
  form = null;
}
function confirmModal(title, text, okLabel, onOk) {
  openModal(`<div class="modal-head"><h2>${title}</h2><button class="icon-btn" data-act="close" aria-label="Close">✕</button></div>
    <div class="modal-body"><p>${text}</p></div>
    <div class="modal-foot"><span class="status"></span><button class="btn ghost" data-act="close">Cancel</button><button class="btn danger solid" data-act="confirm-ok">${okLabel}</button></div>`);
  confirmModal.cb = onOk;
}

function groupModal() {
  openModal(`<form data-form="group">
    <div class="modal-head"><h2>New group</h2><button type="button" class="icon-btn" data-act="close" aria-label="Close">✕</button></div>
    <div class="modal-body">
      <label class="field"><span>Group name</span><input name="name" required maxlength="40" placeholder="Goa trip, Flat 302, Office lunch…" autofocus></label>
      <label class="field"><span>Currency</span><select name="currency">${CURRENCIES.map(c => `<option>${c}</option>`).join('')}</select></label>
      <label class="field"><span>People (one per line, or separated by commas)</span><textarea name="members" rows="4" placeholder="Me&#10;Riya&#10;Kabir"></textarea></label>
      <label class="check"><input type="checkbox" name="meFirst" checked> The first name is me</label>
    </div>
    <div class="modal-foot"><span class="status"></span><button type="button" class="btn ghost" data-act="close">Cancel</button><button class="btn primary">Create group</button></div>
  </form>`);
}

function newForm(g, e) {
  const ids = g.members.map(m => m.id);
  const evenPct = evenPercents(ids);
  const blank = {
    kind: 'expense', id: null, desc: '', amount: '', date: localDate(), category: 'food', notes: '',
    payMode: 'single', payer: g.me && ids.includes(g.me) ? g.me : ids[0], payers: {},
    splitMode: 'equal', equal: [...ids], exact: {}, percent: evenPct,
    shares: Object.fromEntries(ids.map(id => [id, '1'])), adjust: {},
    items: [{ name: '', price: '', who: [...ids] }], tax: '', service: '', discount: '', tip: '',
    fx: false, fxAmount: '', fxRate: '',
  };
  if (!e) return blank;
  if (e.type === 'payment') return { kind: 'payment', id: e.id, from: e.from, to: e.to, amount: (e.amount / 100).toString(), date: e.date, notes: e.notes || '' };
  const c = e.config || {};
  return {
    ...blank, ...c, id: e.id, desc: e.desc, amount: (e.amount / 100).toString(), date: e.date, category: e.category, notes: e.notes || '',
    payMode: c.payMode || (e.payers.length > 1 ? 'multi' : 'single'),
    payer: e.payers[0]?.[0] || blank.payer,
    payers: c.payers || Object.fromEntries(e.payers.map(([i, v]) => [i, (v / 100).toString()])),
    splitMode: c.splitMode || 'exact',
    exact: c.exact || Object.fromEntries(e.shares.map(([i, v]) => [i, (v / 100).toString()])),
    equal: c.equal || e.shares.map(s => s[0]),
    shares: { ...blank.shares, ...(c.shares || {}) },
    items: c.items?.length ? c.items : blank.items,
  };
}
function evenPercents(ids) {
  if (!ids.length) return {};
  const parts = allocate(10000, ids.map(() => 1)); // hundredths of a percent
  return Object.fromEntries(ids.map((id, i) => [id, (parts[i] / 100).toString()]));
}

function openExpense(e, preset) {
  const g = G();
  if (g.members.length < 2) { toast('Add at least two people first'); ui.tab = 'members'; render(); return; }
  form = newForm(g, e);
  if (preset) Object.assign(form, preset);
  renderFormModal();
}

function renderFormModal() {
  const g = G(), f = form;
  const isPay = f.kind === 'payment';
  const title = f.id ? (isPay ? 'Edit payment' : 'Edit expense') : (isPay ? 'Record a payment' : 'Add expense');
  const kindSeg = f.id ? '' : `<div class="seg kind">
      <button type="button" class="${!isPay ? 'on' : ''}" data-act="kind" data-v="expense">🧾 Expense</button>
      <button type="button" class="${isPay ? 'on' : ''}" data-act="kind" data-v="payment">💸 Payment / loan</button></div>`;
  openModal(`<div class="modal-head"><h2>${title}</h2><button class="icon-btn" data-act="close" aria-label="Close">✕</button></div>
    <div class="modal-body">${kindSeg}${isPay ? paymentFormHTML(g) : expenseFormHTML(g)}</div>
    <div class="modal-foot"><div id="formStatus" class="status"></div>
      ${f.id ? '<button class="btn ghost danger" data-act="delete-entry">Delete</button>' : ''}
      <button class="btn primary" data-act="save-entry">Save</button></div>`);
  updateStatus();
}

function paymentFormHTML(g) {
  const f = form;
  const opts = sel => g.members.map(m => `<option value="${m.id}" ${sel === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
  if (!f.from) f.from = g.members[0].id;
  if (!f.to) f.to = g.members.find(m => m.id !== f.from)?.id;
  return `<p class="help">Use this when someone pays back money they owe, or lends cash to someone. It changes balances without counting as group spending.</p>
    <div class="grid2">
      <label class="field"><span>Who paid</span><select data-f="from">${opts(f.from)}</select></label>
      <label class="field"><span>Paid to</span><select data-f="to">${opts(f.to)}</select></label>
    </div>
    <button type="button" class="link" data-act="swap" style="margin:-6px 0 12px">⇅ Swap</button>
    <div class="grid2">
      <label class="field"><span>Amount (${esc(g.currency)})</span><input data-f="amount" inputmode="decimal" placeholder="0.00" value="${esc(f.amount)}" autofocus></label>
      <label class="field"><span>Date</span><input type="date" data-f="date" value="${esc(f.date)}"></label>
    </div>
    <label class="field"><span>Note (optional)</span><input data-f="notes" value="${esc(f.notes)}" placeholder="Cash, UPI, bank transfer…" maxlength="60"></label>`;
}

function expenseFormHTML(g) {
  const f = form;
  return `<label class="field"><span>What was it for?</span><input data-f="desc" value="${esc(f.desc)}" placeholder="Dinner, cab to airport, electricity bill…" maxlength="80" autofocus></label>
    <div class="grid2">
      <label class="field"><span>Total amount (${esc(g.currency)})</span><input data-f="amount" inputmode="decimal" placeholder="0.00" value="${esc(f.amount)}" ${f.splitMode === 'itemized' ? 'disabled title="Calculated from the items below"' : ''}></label>
      <label class="field"><span>Date</span><input type="date" data-f="date" value="${esc(f.date)}"></label>
    </div>
    ${f.splitMode === 'itemized' ? '' : `<button type="button" class="link" data-act="toggle-fx" style="margin:-6px 0 12px">${f.fx ? '− Hide currency converter' : '💱 Paid in another currency?'}</button>`}
    <div id="fxBox">${f.fx && f.splitMode !== 'itemized' ? fxHTML(g) : ''}</div>
    <div class="field"><span>Category</span><div class="chips" id="catChips">${CATS.map(([id, l, i]) => `<button type="button" class="chip ${f.category === id ? 'on' : ''}" data-act="cat" data-v="${id}">${i} ${l}</button>`).join('')}</div></div>
    <section class="block"><h3>Paid by</h3><div id="payBox">${payHTML(g)}</div></section>
    <section class="block"><h3>Split</h3><div id="splitBox">${splitHTML(g)}</div></section>
    <label class="field"><span>Notes (optional)</span><textarea data-f="notes" rows="2" maxlength="300" placeholder="Anything to remember…">${esc(f.notes)}</textarea></label>`;
}

function fxHTML(g) {
  return `<div class="fx">
    <label class="field sm"><span>Amount in foreign currency</span><input data-f="fxAmount" inputmode="decimal" placeholder="e.g. 50" value="${esc(form.fxAmount)}"></label>
    <label class="field sm"><span>1 unit = how many ${esc(g.currency)}?</span><input data-f="fxRate" inputmode="decimal" placeholder="e.g. 83.2" value="${esc(form.fxRate)}"></label>
    <p>The total above fills in automatically: amount × rate.</p></div>`;
}

function payHTML(g) {
  const f = form;
  const seg = `<div class="seg">${[['single', 'One person'], ['multi', 'Multiple people']].map(([v, l]) => `<button type="button" class="${f.payMode === v ? 'on' : ''}" data-act="paymode" data-v="${v}">${l}</button>`).join('')}</div>`;
  if (f.payMode === 'single') {
    return seg + `<div class="chips">${g.members.map(m => `<button type="button" class="chip person ${f.payer === m.id ? 'on' : ''}" data-act="payer" data-v="${m.id}">${avatar(m, 'xs')}${esc(m.name)}</button>`).join('')}</div>`;
  }
  return seg + `<p class="help">Enter how much each person put in. It must add up to the total.</p><div class="split-list">${g.members.map(m => `<div class="split-row">${avatar(m, 'xs')}<span class="nm">${esc(m.name)}</span>
    <span class="money-input"><i>${esc(sym())}</i><input data-map="payers" data-m="${m.id}" inputmode="decimal" placeholder="0" value="${esc(f.payers[m.id] || '')}" aria-label="${esc(m.name)} paid"></span></div>`).join('')}</div>`;
}

function splitHTML(g) {
  const f = form, ms = g.members, s = esc(sym());
  const help = {
    equal: 'Everyone ticked pays the same. Untick anyone who wasn\'t there.',
    exact: 'Type exactly what each person owes. It must add up to the total.',
    percent: 'Give each person a percentage. It must add up to 100%.',
    shares: 'Split by ratio: 2 for a couple, 1 for one person, 0.5 for a kid, 0 for someone who skipped.',
    adjust: 'Split equally, then add an extra amount for someone (e.g. +300 for drinks) or a minus for someone who had less.',
    itemized: 'Add each item from the receipt and tick who had it. Shared items are split between the people ticked. Tax, service charge, tip and discount are shared in proportion to what each person ordered.',
  }[f.splitMode];
  const prev = id => `<span class="prev mono" data-prev="${id}">—</span>`;
  let body = '';
  switch (f.splitMode) {
    case 'equal':
      body = `<div class="mini-actions"><button type="button" class="link" data-act="eq-all">Select all</button><button type="button" class="link" data-act="eq-none">Clear</button></div>
        <div class="split-list">${ms.map(m => `<label class="split-row check-row"><input type="checkbox" data-eq="${m.id}" ${f.equal.includes(m.id) ? 'checked' : ''}>${avatar(m, 'xs')}<span class="nm">${esc(m.name)}</span>${prev(m.id)}</label>`).join('')}</div>`;
      break;
    case 'exact':
      body = `<div class="split-list">${ms.map(m => `<div class="split-row">${avatar(m, 'xs')}<span class="nm">${esc(m.name)}</span>
        <span class="money-input"><i>${s}</i><input data-map="exact" data-m="${m.id}" inputmode="decimal" placeholder="0" value="${esc(f.exact[m.id] || '')}" aria-label="${esc(m.name)} owes"></span></div>`).join('')}</div>`;
      break;
    case 'percent':
      body = `<div class="mini-actions"><button type="button" class="link" data-act="pct-even">Split evenly</button></div>
        <div class="split-list">${ms.map(m => `<div class="split-row">${avatar(m, 'xs')}<span class="nm">${esc(m.name)}</span>${prev(m.id)}
        <span class="money-input narrow"><input data-map="percent" data-m="${m.id}" inputmode="decimal" placeholder="0" value="${esc(f.percent[m.id] ?? '')}" aria-label="${esc(m.name)} percent"><i>%</i></span></div>`).join('')}</div>`;
      break;
    case 'shares':
      body = `<div class="split-list">${ms.map(m => `<div class="split-row">${avatar(m, 'xs')}<span class="nm">${esc(m.name)}</span>${prev(m.id)}
        <span class="money-input narrow"><input data-map="shares" data-m="${m.id}" type="number" min="0" step="0.5" placeholder="0" value="${esc(f.shares[m.id] ?? '')}" aria-label="${esc(m.name)} shares"><i>×</i></span></div>`).join('')}</div>`;
      break;
    case 'adjust':
      body = `<div class="split-list">${ms.map(m => `<div class="split-row"><input type="checkbox" data-eq="${m.id}" ${f.equal.includes(m.id) ? 'checked' : ''} aria-label="Include ${esc(m.name)}" style="width:20px;height:20px;accent-color:var(--accent)">${avatar(m, 'xs')}<span class="nm">${esc(m.name)}</span>${prev(m.id)}
        <span class="money-input narrow"><i>±</i><input data-map="adjust" data-m="${m.id}" inputmode="decimal" placeholder="0" value="${esc(f.adjust[m.id] || '')}" aria-label="${esc(m.name)} adjustment"></span></div>`).join('')}</div>`;
      break;
    case 'itemized':
      body = `<div class="items">${f.items.map((it, i) => `<div class="item">
          <div class="item-top"><input class="input" data-item="${i}" data-k="name" placeholder="Item ${i + 1}, e.g. Paneer tikka" value="${esc(it.name)}" maxlength="50">
            <span class="money-input"><i>${s}</i><input data-item="${i}" data-k="price" inputmode="decimal" placeholder="0" value="${esc(it.price)}" aria-label="Price"></span>
            <button type="button" class="icon-btn" data-act="item-del" data-i="${i}" aria-label="Remove item" ${f.items.length < 2 ? 'disabled' : ''}>✕</button></div>
          <div class="chips tight">${ms.map(m => `<button type="button" class="chip xs ${it.who.includes(m.id) ? 'on' : ''}" data-act="item-who" data-i="${i}" data-m="${m.id}">${esc(m.name)}</button>`).join('')}</div>
        </div>`).join('')}</div>
        <button type="button" class="btn ghost sm" data-act="item-add">+ Add item</button>
        <div class="grid4 extras">
          <label class="field sm"><span>Tax / GST %</span><input data-f="tax" inputmode="decimal" placeholder="0" value="${esc(f.tax)}"></label>
          <label class="field sm"><span>Service charge %</span><input data-f="service" inputmode="decimal" placeholder="0" value="${esc(f.service)}"></label>
          <label class="field sm"><span>Discount (${s})</span><input data-f="discount" inputmode="decimal" placeholder="0" value="${esc(f.discount)}"></label>
          <label class="field sm"><span>Tip (${s})</span><input data-f="tip" inputmode="decimal" placeholder="0" value="${esc(f.tip)}"></label>
        </div>
        <div id="itemBreakdown" class="breakdown"></div>
        <div class="split-list">${ms.map(m => `<div class="split-row">${avatar(m, 'xs')}<span class="nm">${esc(m.name)}</span>${prev(m.id)}</div>`).join('')}</div>`;
      break;
  }
  const seg = `<div class="seg wrap">${SPLIT_MODES.map(([v, l]) => `<button type="button" class="${f.splitMode === v ? 'on' : ''}" data-act="splitmode" data-v="${v}">${l}</button>`).join('')}</div>`;
  return `${seg}<p class="help">${help}</p>${body}`;
}

/* Live validation + per-person preview, without re-rendering inputs (keeps focus). */
function updateStatus() {
  const g = G(), f = form, st = $('#formStatus');
  if (!st || !f) return;
  if (f.kind === 'payment') {
    const amt = toC(f.amount);
    let msg = '', ok = false;
    if (f.from === f.to) msg = 'Pick two different people';
    else if (amt <= 0) msg = 'Enter an amount';
    else { ok = true; msg = `✓ ${mName(g, f.from)} pays ${mName(g, f.to)} ${fmt(amt)}`; }
    st.className = 'status ' + (ok ? 'ok' : 'warn'); st.textContent = msg;
    return;
  }
  const sp = computeSplit(f, g);
  if (f.splitMode === 'itemized') {
    f.amount = sp.total > 0 ? (sp.total / 100).toFixed(2) : '';
    const a = $('[data-f="amount"]'); if (a) a.value = f.amount;
  }
  $$('[data-prev]').forEach(el => { el.textContent = sp.ok ? fmt(sp.shares[el.dataset.prev] || 0) : '—'; });
  const bd = $('#itemBreakdown');
  if (bd) {
    const x = sp.breakdown;
    bd.innerHTML = x ? [`Subtotal <b>${fmt(x.subtotal)}</b>`, x.tax && `Tax <b>${fmt(x.tax)}</b>`, x.svc && `Service <b>${fmt(x.svc)}</b>`,
      x.disc && `Discount <b>−${fmt(x.disc)}</b>`, x.tip && `Tip <b>${fmt(x.tip)}</b>`, `Total <b>${fmt(sp.total)}</b>`].filter(Boolean).join('<span>·</span>') : '';
  }
  let msg, ok = false;
  if (!sp.ok) msg = sp.msg;
  else {
    const pp = computePayers(f, g, sp.total);
    if (!pp.ok) msg = pp.msg;
    else { ok = true; const n = Object.keys(sp.shares).length; msg = `✓ ${fmt(sp.total)} split between ${n} ${n === 1 ? 'person' : 'people'}`; }
  }
  st.className = 'status ' + (ok ? 'ok' : 'warn'); st.textContent = msg;
}

function saveEntry() {
  const g = G(), f = form;
  const prev = f.id && g.expenses.find(e => e.id === f.id);
  let entry;
  if (f.kind === 'payment') {
    const amt = toC(f.amount);
    if (f.from === f.to || amt <= 0) { updateStatus(); shake(); return; }
    entry = { id: f.id || uid(), type: 'payment', from: f.from, to: f.to, amount: amt, date: f.date || localDate(), notes: (f.notes || '').trim(), created: prev?.created || Date.now() };
  } else {
    const sp = computeSplit(f, g);
    const pp = sp.ok ? computePayers(f, g, sp.total) : { ok: false };
    if (!sp.ok || !pp.ok) { updateStatus(); shake(); return; }
    entry = buildExpense(f, sp, pp, prev);
  }
  if (prev) g.expenses[g.expenses.indexOf(prev)] = entry; else g.expenses.push(entry);
  save(); closeModal();
  if (ui.tab !== 'settle') ui.tab = 'expenses';
  render();
  toast(prev ? 'Changes saved' : entry.type === 'payment' ? 'Payment recorded' : 'Expense added');
}
function shake() {
  const m = $('.modal'); if (!m) return;
  m.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-8px)' }, { transform: 'translateX(8px)' }, { transform: 'translateX(0)' }], { duration: 250 });
}

function deleteEntry(id) {
  const g = G(), i = g.expenses.findIndex(e => e.id === id);
  if (i < 0) return;
  const [e] = g.expenses.splice(i, 1);
  save(); closeModal(); render();
  toast('Entry deleted', () => { g.expenses.splice(i, 0, e); save(); render(); });
}

/* ---------------- Toast ---------------- */
let toastTimer, toastUndo = null;
function toast(msg, undo) {
  const t = $('#toast');
  toastUndo = undo || null;
  t.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button data-act="undo">Undo</button>' : ''}`;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.classList.remove('show'); toastUndo = null; }, undo ? 6000 : 2600);
}

/* ---------------- Import / export ---------------- */
function download(name, text, type = 'application/json') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'group';

function exportCSV(g) {
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['Date', 'Type', 'Description', 'Category', `Amount (${g.currency})`, 'Paid by', 'Split mode', ...g.members.map(m => `${m.name} share`), 'Notes'];
  const rows = [...g.expenses].sort((a, b) => a.date.localeCompare(b.date)).map(e => {
    if (e.type === 'payment') return [e.date, 'Payment', `${mName(g, e.from)} paid ${mName(g, e.to)}`, '', e.amount / 100, mName(g, e.from), '', ...g.members.map(() => ''), e.notes];
    const sh = Object.fromEntries(e.shares);
    return [e.date, 'Expense', e.desc, CAT[e.category]?.label, e.amount / 100,
      e.payers.map(([id, c]) => `${mName(g, id)} ${(c / 100).toFixed(2)}`).join('; '),
      e.config?.splitMode || '', ...g.members.map(m => sh[m.id] ? (sh[m.id] / 100).toFixed(2) : ''), e.notes];
  });
  download(`${slug(g.name)}.csv`, '﻿' + [head, ...rows].map(r => r.map(q).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
}

function validGroup(x) {
  return x && typeof x.name === 'string' && Array.isArray(x.members) && Array.isArray(x.expenses) &&
    x.members.every(m => m && m.id && typeof m.name === 'string');
}
function importFile(file) {
  const r = new FileReader();
  r.onload = () => {
    try {
      const data = JSON.parse(r.result);
      const groups = Array.isArray(data.groups) ? data.groups : [data];
      const ok = groups.filter(validGroup);
      if (!ok.length) throw new Error('bad');
      ok.forEach(gr => {
        if (state.groups.some(x => x.id === gr.id)) { gr.id = uid(); gr.name += ' (imported)'; }
        gr.currency = CURRENCIES.includes(gr.currency) ? gr.currency : 'INR';
        state.groups.push(gr);
      });
      state.active = ok[ok.length - 1].id; ui.tab = 'expenses';
      save(); render(); toast(`Imported ${ok.length} group${ok.length > 1 ? 's' : ''}`);
    } catch { toast('That file is not a Hisaab backup'); }
  };
  r.readAsText(file);
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Summary copied'); }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('Summary copied'); } catch { toast('Could not copy'); }
    ta.remove();
  }
}

/* ---------------- Demo data ---------------- */
function loadDemo() {
  const people = ['Aman', 'Riya', 'Kabir', 'Sneha'].map(n => ({ id: uid(), name: n, upi: n.toLowerCase() + '@okaxis' }));
  const [A, R, K, S] = people.map(p => p.id);
  const g = { id: uid(), name: 'Goa Trip 🌴', currency: 'INR', members: people, expenses: [], me: A, created: Date.now() };
  let t = Date.now();
  const add = o => {
    const f = Object.assign(newForm(g), o);
    const sp = computeSplit(f, g), pp = sp.ok && computePayers(f, g, sp.total);
    if (sp.ok && pp.ok) { const e = buildExpense(f, sp, pp); e.created = t++; g.expenses.push(e); }
  };
  add({ desc: 'Villa booking (3 nights)', amount: '18000', category: 'stay', payer: A, date: localDate(-6) });
  add({ desc: 'Airport cabs', amount: '2400', category: 'transport', payMode: 'multi', payers: { [R]: '1400', [K]: '1000' }, date: localDate(-6) });
  add({ desc: 'Dinner at the beach shack', category: 'food', payer: K, splitMode: 'itemized', date: localDate(-5), tax: '5', service: '10', tip: '200',
    items: [{ name: 'Fish thali ×2', price: '1300', who: [A, K] }, { name: 'Veg platter', price: '480', who: [R, S] }, { name: 'Mocktails', price: '720', who: [A, R, K, S] }, { name: 'Dessert', price: '350', who: [S] }] });
  add({ desc: 'Scuba diving', amount: '10500', category: 'fun', payer: R, splitMode: 'shares', shares: { [A]: '1', [R]: '1', [K]: '0', [S]: '1' }, date: localDate(-4), notes: 'Kabir skipped, he was seasick' });
  add({ desc: 'Scooter rental', amount: '1800', category: 'transport', payer: S, splitMode: 'adjust', equal: [A, R, K, S], adjust: { [K]: '300' }, date: localDate(-4), notes: 'Kabir took the bigger bike' });
  add({ desc: 'Groceries & snacks', amount: '1350', category: 'groceries', payer: A, splitMode: 'exact', exact: { [A]: '400', [R]: '250', [K]: '450', [S]: '250' }, date: localDate(-3) });
  add({ desc: 'Souvenirs', amount: '2000', category: 'shopping', payer: S, splitMode: 'percent', percent: { [A]: '0', [R]: '50', [K]: '0', [S]: '50' }, date: localDate(-2) });
  g.expenses.push({ id: uid(), type: 'payment', from: K, to: A, amount: 300000, date: localDate(-1), notes: 'UPI', created: t++ });
  state.groups.push(g); state.active = g.id; ui.tab = 'expenses';
  save(); render(); toast('Demo trip loaded. Tap any expense to see how it was split.');
}

/* ---------------- Events ---------------- */
document.addEventListener('click', ev => {
  if (ev.target.matches('[data-overlay]')) { closeModal(); return; }
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act, g = G(), v = el.dataset.v;
  switch (act) {
    case 'home': ev.preventDefault(); ui.tab = 'expenses'; render(); window.scrollTo({ top: 0, behavior: 'smooth' }); break;
    case 'theme': state.theme = { auto: 'light', light: 'dark', dark: 'auto' }[state.theme || 'auto']; save(); applyTheme(); break;
    case 'new-group': groupModal(); break;
    case 'demo': loadDemo(); break;
    case 'tab': ui.tab = v; render(); break;
    case 'close': closeModal(); break;
    case 'undo': if (toastUndo) { toastUndo(); toastUndo = null; $('#toast').classList.remove('show'); } break;
    case 'confirm-ok': { const cb = confirmModal.cb; closeModal(); cb && cb(); break; }

    case 'add-expense': openExpense(); break;
    case 'add-payment': openExpense(null, { kind: 'payment', from: null, to: null, amount: '', date: localDate(), notes: '' }); break;
    case 'edit': openExpense(g.expenses.find(e => e.id === el.dataset.id)); break;
    case 'record': openExpense(null, { kind: 'payment', from: el.dataset.from, to: el.dataset.to, amount: (el.dataset.amt / 100).toFixed(2), date: localDate(), notes: '' }); break;

    /* --- inside the expense form --- */
    case 'kind':
      if (form.kind !== v) {
        form = v === 'payment' ? { kind: 'payment', id: null, from: null, to: null, amount: form.amount, date: form.date, notes: '' } : { ...newForm(g), amount: form.amount, date: form.date };
        renderFormModal();
      }
      break;
    case 'cat': form.category = v; $$('#catChips .chip').forEach(c => c.classList.toggle('on', c.dataset.v === v)); break;
    case 'paymode':
      form.payMode = v;
      if (v === 'multi' && !Object.values(form.payers).some(Boolean) && form.amount) form.payers = { [form.payer]: form.amount };
      $('#payBox').innerHTML = payHTML(g); updateStatus(); break;
    case 'payer': form.payer = v; $$('#payBox .chip').forEach(c => c.classList.toggle('on', c.dataset.v === v)); updateStatus(); break;
    case 'splitmode': {
      const wasItem = form.splitMode === 'itemized';
      form.splitMode = v;
      if (v === 'itemized' || wasItem) renderFormModal(); // amount field changes between editable and calculated
      else { $('#splitBox').innerHTML = splitHTML(g); updateStatus(); }
      break;
    }
    case 'eq-all': form.equal = g.members.map(m => m.id); $('#splitBox').innerHTML = splitHTML(g); updateStatus(); break;
    case 'eq-none': form.equal = []; $('#splitBox').innerHTML = splitHTML(g); updateStatus(); break;
    case 'pct-even': form.percent = evenPercents(g.members.map(m => m.id)); $('#splitBox').innerHTML = splitHTML(g); updateStatus(); break;
    case 'item-add': form.items.push({ name: '', price: '', who: g.members.map(m => m.id) }); $('#splitBox').innerHTML = splitHTML(g); updateStatus(); $$('[data-k="name"]').pop()?.focus(); break;
    case 'item-del': form.items.splice(+el.dataset.i, 1); $('#splitBox').innerHTML = splitHTML(g); updateStatus(); break;
    case 'item-who': {
      const it = form.items[+el.dataset.i], id = el.dataset.m;
      it.who = it.who.includes(id) ? it.who.filter(x => x !== id) : [...it.who, id];
      el.classList.toggle('on'); updateStatus(); break;
    }
    case 'toggle-fx': form.fx = !form.fx; el.textContent = form.fx ? '− Hide currency converter' : '💱 Paid in another currency?'; $('#fxBox').innerHTML = form.fx ? fxHTML(g) : ''; break;
    case 'swap': [form.from, form.to] = [form.to, form.from]; renderFormModal(); break;
    case 'save-entry': saveEntry(); break;
    case 'delete-entry': deleteEntry(form.id); break;

    /* --- settle --- */
    case 'share-wa': window.open('https://wa.me/?text=' + encodeURIComponent(summaryText(g)), '_blank', 'noopener'); break;
    case 'copy-summary': copyText(summaryText(g)); break;

    /* --- people --- */
    case 'set-me': g.me = g.me === el.dataset.id ? null : el.dataset.id; save(); render(); break;
    case 'del-member': {
      const id = el.dataset.id, n = g.expenses.filter(e => involves(e, id)).length;
      if (n) { toast(`${mName(g, id)} is part of ${n} entr${n > 1 ? 'ies' : 'y'}. Delete or edit those first.`); break; }
      g.members = g.members.filter(m => m.id !== id); if (g.me === id) g.me = null;
      save(); render(); break;
    }

    /* --- settings --- */
    case 'export-json': download(`hisaab-${slug(g.name)}.json`, JSON.stringify(g, null, 2)); break;
    case 'export-all': download(`hisaab-backup-${localDate()}.json`, JSON.stringify({ groups: state.groups }, null, 2)); break;
    case 'export-csv': exportCSV(g); break;
    case 'import': $('#importFile').click(); break;
    case 'clear-expenses':
      confirmModal('Clear all expenses?', `This removes every expense and payment in <b>${esc(g.name)}</b>. People stay.`, 'Clear expenses', () => {
        const old = g.expenses; g.expenses = []; save(); render(); toast('Expenses cleared', () => { g.expenses = old; save(); render(); });
      });
      break;
    case 'delete-group':
      confirmModal('Delete this group?', `<b>${esc(g.name)}</b> and all its expenses will be deleted.`, 'Delete group', () => {
        const i = state.groups.indexOf(g); state.groups.splice(i, 1);
        state.active = state.groups[0]?.id || null; ui.tab = 'expenses'; save(); render();
        toast('Group deleted', () => { state.groups.splice(i, 0, g); state.active = g.id; save(); render(); });
      });
      break;
    case 'reset-all':
      confirmModal('Erase everything?', 'All groups and expenses in this browser will be permanently deleted. Download a backup first if you might need it.', 'Erase everything', () => {
        state = { groups: [], active: null, theme: state.theme }; save(); render();
      });
      break;
  }
});

document.addEventListener('input', ev => {
  const t = ev.target;
  // Expenses tab filters
  if (t.dataset.ui && t.dataset.ui !== 'simplify') {
    ui[t.dataset.ui] = t.value;
    const list = $('#expList'); if (list) list.innerHTML = expenseListHTML(G());
    return;
  }
  if (!form || !t.closest('.modal')) return;
  const f = form;
  if (t.dataset.f) {
    f[t.dataset.f] = t.value;
    if (t.dataset.f === 'fxAmount' || t.dataset.f === 'fxRate') {
      const val = num(f.fxAmount) * num(f.fxRate);
      f.amount = val > 0 ? (Math.round(val * 100) / 100).toString() : '';
      const a = $('[data-f="amount"]'); if (a) a.value = f.amount;
    }
  } else if (t.dataset.map) f[t.dataset.map][t.dataset.m] = t.value;
  else if (t.dataset.eq) f.equal = t.checked ? [...new Set([...f.equal, t.dataset.eq])] : f.equal.filter(x => x !== t.dataset.eq);
  else if (t.dataset.item !== undefined && t.dataset.k) f.items[+t.dataset.item][t.dataset.k] = t.value;
  else return;
  updateStatus();
});

document.addEventListener('change', ev => {
  const t = ev.target, g = G();
  if (t.id === 'groupSelect') { state.active = t.value; ui.tab = 'expenses'; ui.search = ui.cat = ui.member = ''; save(); render(); return; }
  if (t.id === 'importFile') { if (t.files[0]) importFile(t.files[0]); t.value = ''; return; }
  if (t.dataset.ui === 'simplify') { ui.simplify = t.checked; render(); return; }
  if (t.dataset.mname) {
    const name = t.value.trim(), m = g.members.find(x => x.id === t.dataset.mname);
    if (!name) { t.value = m.name; return; }
    m.name = name; save(); render(); return;
  }
  if (t.dataset.mupi) { g.members.find(x => x.id === t.dataset.mupi).upi = t.value.trim(); save(); toast('UPI ID saved'); return; }
  if (t.dataset.gs) {
    const val = t.value.trim();
    if (t.dataset.gs === 'name' && !val) { t.value = g.name; return; }
    g[t.dataset.gs] = val; save(); render(); toast('Saved');
  }
});

document.addEventListener('submit', ev => {
  const fm = ev.target, type = fm.dataset.form;
  if (!type) return;
  ev.preventDefault();
  const d = new FormData(fm);
  if (type === 'group') {
    const names = [...new Set(String(d.get('members') || '').split(/[\n,]/).map(s => s.trim()).filter(Boolean))];
    const members = names.map(n => ({ id: uid(), name: n.slice(0, 30), upi: '' }));
    const g = { id: uid(), name: String(d.get('name')).trim() || 'My group', currency: d.get('currency'), members, expenses: [], me: d.get('meFirst') && members[0] ? members[0].id : null, created: Date.now() };
    state.groups.push(g); state.active = g.id;
    ui.tab = members.length < 2 ? 'members' : 'expenses';
    save(); closeModal(); render();
    toast(members.length < 2 ? 'Group created. Now add the people.' : 'Group created');
  }
  if (type === 'add-member') {
    const g = G(), name = String(d.get('name')).trim();
    if (!name) return;
    if (g.members.some(m => m.name.toLowerCase() === name.toLowerCase())) { toast(`${name} is already in the group`); return; }
    g.members.push({ id: uid(), name, upi: String(d.get('upi') || '').trim() });
    save(); render(); $('[data-form="add-member"] [name="name"]')?.focus();
  }
});

document.addEventListener('keydown', ev => {
  if (!$('#modalRoot').innerHTML) return;
  if (ev.key === 'Escape') closeModal();
  if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && form) saveEntry();
});

// Keep tabs in sync if the app is open in two browser tabs
window.addEventListener('storage', e => { if (e.key === STORE_KEY) { state = load(); render(); } });

if (!state.active && state.groups.length) state.active = state.groups[0].id;
render();

// Offline support + "Install app" (works only when served over http(s), not file://)
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
