// マネーダイアリー 画面 (ビルド時に束ねる / フレームワークなし)
// Firebase を含む data.js は初回描画のあとで読み込む。前回のデータを localStorage から先に描画する。
import { searchTx } from './lib/search.js';
import { icon, CATEGORY_ICONS } from './lib/icons.js';
import { monthGrid, compactYen, amountSize, dayTotals } from './lib/calendar.js';
import { dueOccurrences, upcomingInMonth, today as jstToday } from './lib/recurring.js';
import { cleanExpr, evalExpr, hasOperator } from './lib/calc.js';
import { CURRENCIES, currencyOf, toYen, roundRate, fxText, fetchRate } from './lib/fx.js';
import { categoryBreakdown, monthlyTrend, memberTotals, budgetStatus } from './lib/charts.js';

/* global __BUILD__ */
const $app = document.getElementById('app');
const BUILD = typeof __BUILD__ === 'string' ? __BUILD__ : 'dev';
const LS = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

// ---------- utils ----------
const yen = (n) => '¥' + Number(n).toLocaleString('ja-JP');
const todayStr = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const shiftMonth = (m, d) => {
  const [y, mo] = m.split('-').map(Number);
  const t = y * 12 + (mo - 1) + d;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
};
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const dayLabel = (d) => `${+d.slice(5, 7)}月${+d.slice(8)}日 (${WD[new Date(d + 'T00:00:00Z').getUTCDay()]})`;
const FREQ = { daily: '日', weekly: '週', monthly: 'ヶ月', yearly: '年' };
const freqLabel = (r) => (r.every === 1 ? { daily: '毎日', weekly: '毎週', monthly: '毎月', yearly: '毎年' }[r.freq] : `${r.every}${FREQ[r.freq]}ごと`);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  const add = (c) => {
    if (c == null || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else el.append(c instanceof Node ? c : document.createTextNode(c));
  };
  kids.forEach(add);
  return el;
}
/** アプリのロゴ (¥ を線で描いたマーク) */
function mark() {
  const t = document.createElement('template');
  t.innerHTML = '<div class="mark"><svg viewBox="0 0 24 24"><path d="M6.5 4l5.5 8 5.5-8M12 12v8M8 14.5h8M8 17.5h8"/></svg></div>';
  return t.content.firstChild;
}
const catChip = (c, size = 20) => h('div', { class: 'ic', style: `--c:${c?.color || '#8a8b91'}` }, icon(c?.icon || 'tag', size));
const chev = () => h('span', { class: 'chev', style: 'display:flex;color:var(--sub)' }, icon('chevron-right', 18));
const viewMode = () => (LS.get('md:view') === 'list' ? 'list' : 'cal'); // 既定はカレンダー

function toast(msg) {
  const t = h('div', { class: 'toast' }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 2600);
}

// ---------- state ----------
const S = {
  me: null, books: [], bookId: null, month: todayStr().slice(0, 7),
  cats: new Map(), kids: new Map(), members: new Map(), recs: [],
  txs: null, all: null, hl: null, ready: false, selDay: null, budget: 0,
};
let D = null; // data.js (動的 import)
let unsubBook = null, unsubMonth = null, unsubAll = null, materializing = false, materializeAgain = false, lastRoute = '';
const loadData = () => (D ? Promise.resolve(D) : import('./data.js').then((m) => (D = m)));

function setCats(list) {
  S.cats = new Map(list.map((c) => [c.id, c]));
  S.kids = new Map();
  for (const c of list) {
    const k = c.parentId ?? 0;
    if (!S.kids.has(k)) S.kids.set(k, []);
    S.kids.get(k).push(c);
  }
}
const rootOf = (id) => { let c = S.cats.get(id); while (c && c.parentId != null && S.cats.has(c.parentId)) c = S.cats.get(c.parentId); return c; };
const catName = (id) => {
  const c = S.cats.get(id);
  if (!c) return '未分類';
  const p = c.parentId != null ? S.cats.get(c.parentId) : null;
  return p ? `${p.name} › ${c.name}` : c.name;
};
/** 階層順に平坦化したカテゴリ一覧 */
function flatCats(type, keepId = null) {
  const out = [];
  const walk = (pid, depth) => {
    for (const c of S.kids.get(pid) || []) {
      if (c.type !== type) continue;
      if (!c.archived || c.id === keepId) out.push({ c, depth });
      walk(c.id, depth + 1);
    }
  };
  walk(0, 0);
  return out;
}
const myRole = () => S.members.get(S.me?.id)?.role || S.books.find((b) => b.id === S.bookId)?.role;

// 前回の画面を即描画するためのスナップショット (他人のデータは残さないよう、ログアウト時に消す)
let snapTimer;
function saveSnap() {
  clearTimeout(snapTimer);
  snapTimer = setTimeout(() => {
    if (!S.me || !S.bookId) return;
    LS.set('md:snap', {
      me: S.me, books: S.books, bookId: S.bookId, month: S.month,
      cats: [...S.cats.values()], members: [...S.members.values()], recs: S.recs, txs: S.txs, budget: S.budget,
    });
  }, 300);
}
function hydrate(s) {
  // 開いたときは、前回見ていた月ではなく今月 (今日を選択した状態) から始める
  const thisMonth = todayStr().slice(0, 7);
  S.me = s.me; S.books = s.books; S.bookId = s.bookId; S.month = thisMonth; S.selDay = null;
  setCats(s.cats); S.members = new Map(s.members.map((m) => [m.id, m])); S.recs = s.recs; S.txs = s.month === thisMonth ? s.txs : null; S.budget = s.budget || 0;
}

// ---------- data wiring ----------
let rafPending = false;
function changed() {
  saveSnap();
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    if (route().parts[0] === 'search' && S.searchRefresh) S.searchRefresh();
    else render();
  });
}

/**
 * 今日までに発生している繰り返し分があれば、取引として記録する (二重登録されない)。
 * 繰り返しの一覧が更新されたとき・アプリに戻ってきたとき・ネットに戻ったときに呼ぶ。
 */
function runMaterialize() {
  if (!D || !S.bookId) return;
  if (materializing) { materializeAgain = true; return; } // 処理中に呼ばれたら、終わったあとにもう一度実行する (取りこぼし防止)
  const now = jstToday();
  if (!S.recs.some((r) => r.active && dueOccurrences(r, now, 1).due.length)) return; // 未生成の分がなければ何もしない
  materializing = true;
  D.materialize(S.bookId, S.recs).finally(() => {
    materializing = false;
    if (materializeAgain) { materializeAgain = false; runMaterialize(); }
  });
}

function stopAll() {
  unsubBook?.(); unsubMonth?.(); unsubAll?.();
  unsubBook = unsubMonth = unsubAll = null;
  S.all = null;
}

function openBook(bookId, month = S.month) {
  stopAll();
  S.bookId = bookId;
  if (S.snapBook !== bookId) { S.cats = new Map(); S.kids = new Map(); S.members = new Map(); S.recs = []; S.txs = null; S.budget = 0; }
  S.snapBook = bookId;
  LS.set('md:last', { bookId });
  const onErr = (e) => { if (e.code === 'permission-denied') { toast('この家計簿にアクセスできません'); reloadBooks(true); } };
  unsubBook = D.watchBook(bookId, {
    categories: (l) => { setCats(l); changed(); },
    members: (l) => { S.members = new Map(l.map((m) => [m.id, m])); changed(); },
    recurrings: (l) => { S.recs = l; changed(); runMaterialize(); },
    budget: (v) => { S.budget = v; changed(); },
    error: onErr,
  });
  setMonth(month);
}

function setMonth(month, hl = null) {
  S.month = month;
  S.hl = hl;
  if (S.txsMonth !== month) S.txs = null;
  S.txsMonth = month;
  unsubMonth?.();
  unsubMonth = D.watchMonth(S.bookId, month, (l) => { S.txs = l; changed(); }, () => {});
  changed();
}

function ensureAll() {
  if (unsubAll) return;
  unsubAll = D.watchAll(S.bookId, (l) => { S.all = l; changed(); }, () => {});
}

async function reloadBooks(forceSwitch = false) {
  S.books = await D.listBooks();
  if (!S.books.length) return;
  if (forceSwitch || !S.books.some((b) => b.id === S.bookId)) openBook(S.books[0].id, todayStr().slice(0, 7));
  changed();
}

async function afterLogin(user) {
  S.me = user;
  const pending = sessionStorage.getItem('md:join');
  // 家計簿の一覧取得を待たず、前回の家計簿の購読を先に始める
  if (!S.bookId) S.bookId = LS.get('md:last')?.bookId || null;
  if (S.bookId && !unsubBook) openBook(S.bookId, S.month);
  let books = await D.listBooks();
  if (!books.length && !pending) { // 登録途中で中断された場合の救済
    await D.createBook(`${user.name}の家計簿`);
    books = await D.listBooks();
  }
  S.books = books;
  if (pending) { sessionStorage.removeItem('md:join'); await joinWith(pending); return; }
  if (!books.some((b) => b.id === S.bookId)) openBook(books[0].id, todayStr().slice(0, 7));
  S.ready = true;
  onHash();
  changed();
}

async function joinWith(code) {
  history.replaceState(null, '', '#/month');
  try {
    const id = await D.joinBook(code);
    S.books = await D.listBooks();
    openBook(id, todayStr().slice(0, 7));
    S.ready = true;
    toast('家計簿に参加しました');
    onHash();
  } catch (e) { toast(D.friendly(e)); if (S.bookId) { S.ready = true; render(); } }
}

/** 書き込みは待たずに画面へ即反映 (オフラインでも動く)。失敗したときだけ通知する。 */
const fire = (p, ok) => Promise.resolve(p).then(() => ok && toast(ok)).catch((e) => toast(D.friendly(e)));

// ---------- routing ----------
function route() {
  const [path, qs] = (location.hash.slice(1) || '/month').split('?');
  return { parts: path.split('/').filter(Boolean), q: new URLSearchParams(qs || '') };
}
const go = (hash) => { if (location.hash === hash) render(); else location.hash = hash; };

function onHash() {
  if (!S.me || !D) return;
  const { parts, q } = route();
  if (parts[0] === 'join') { joinWith(parts[1]); return; }
  if (['month', 'graph'].includes(parts[0]) || !parts[0]) {
    const m = /^\d{4}-\d{2}$/.test(parts[1] || '') ? parts[1] : S.month;
    const hl = parts[0] === 'graph' ? null : q.get('hl');
    if (S.bookId && (m !== S.month || hl)) { setMonth(m, hl); return; }
  }
  if (['search', 'graph'].includes(parts[0]) && S.bookId) ensureAll();
  render();
}
window.addEventListener('hashchange', onHash);

// ---------- shell ----------
function shell(title, body, { left, right, fab = true } = {}) {
  const { parts } = route();
  const cur = parts[0] || 'month';
  const active = (cur === 'recurring' && location.hash.includes('from=month')) ? 'month' : ({ recurring: 'settings', categories: 'settings' }[cur] || cur); // 設定の中のページは設定タブを選択状態にする
  const tab = (id, ic, label) => h('a', { href: `#/${id}`, class: active === id ? 'on' : '' }, icon(ic, 22), label);
  const nodes = [
    h('div', { class: 'top' }, left || h('span', { style: 'width:40px' }), h('h1', {}, title), right || h('span', { style: 'width:40px' })),
    body,
    h('nav', { class: 'tabs' }, tab('month', 'wallet', '家計簿'), tab('graph', 'pie', 'グラフ'), tab('search', 'search', '検索'), tab('settings', 'sliders', '設定')),
  ];
  if (fab) {
    nodes.push(h('button', { class: 'fab', 'aria-label': '追加',
      onclick: () => openSheet({ date: cur === 'month' && viewMode() === 'cal' ? S.selDay : null }) }, icon('plus', 26)));
  }
  const y = window.scrollY;
  $app.replaceChildren(...nodes);
  const kept = cur === 'month' ? keptY() : null;
  window.scrollTo(0, kept ?? (cur === lastRoute ? y : 0)); // データ更新での再描画・スワイプでの月替えではスクロール位置を保つ
  lastRoute = cur;
}

function render() {
  if (!S.me) return renderAuth();
  const { parts } = route();
  if (parts[0] !== 'categories') catSort = false;
  if (!S.bookId || !S.ready && !S.cats.size && S.txs == null) return $app.replaceChildren(h('div', { class: 'splash' }, mark()));
  switch (parts[0]) {
    case 'search': return renderSearch();
    case 'graph': return renderGraph();
    case 'recurring': return renderRecurring();
    case 'settings': return renderSettings();
    case 'categories': return renderCategories();
    default: return renderMonth();
  }
}

// ---------- rows ----------
/**
 * 表示する月の記録。実際の記録に、繰り返しの「予定」(まだ記録されていない未来分) を加えたもの。
 * 予定は保存されておらず、日付が来て記録されると自動で本物に置き換わる (nextN で二重計上を防ぐ)。
 */
/** 指定月の「予定」(まだ記録されていない繰り返し分)。記録済みと重なるものは除く */
function scheduledIn(month, have) {
  const sched = [];
  for (const r of S.recs) {
    for (const { date } of upcomingInMonth(r, month)) {
      const id = `r_${r.id}_${date}`;
      if (have.has(id)) continue;
      sched.push({ id: `p_${id}`, userId: r.userId, type: r.type, amount: r.amount, categoryId: r.categoryId ?? null, date, memo: r.memo || '', recurringId: r.id, scheduled: true });
    }
  }
  return sched;
}

function monthItems() {
  if (S.txs == null) return null;
  const sched = scheduledIn(S.month, new Set(S.txs.map((t) => t.id))); // 書き込み直後の一瞬の二重表示を避ける
  if (!sched.length) return S.txs;
  return [...S.txs, ...sched].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (a.scheduled ? 0 : 1) - (b.scheduled ? 0 : 1)));
}

function txRow(t, { onclick, showDate = false } = {}) {
  const c = S.cats.get(t.categoryId);
  const who = S.members.size > 1 ? S.members.get(t.userId)?.name : null;
  const sub = [showDate ? t.date.replaceAll('-', '/') : null, t.memo ? catName(t.categoryId) : null, fxText(t.fx) || null, who].filter(Boolean).join(' · ');
  const open = () => openSheet({ tx: t }); // 予定の行も同じ編集画面 (繰り返しの項目は「この項目のみ / これ以降すべて」を選べる)
  return h('button', { class: 'row' + (t.scheduled ? ' sched' : ''), 'data-id': t.id, onclick: onclick || open },
    catChip(c),
    h('div', { class: 'mid' },
      h('div', { class: 't' }, t.memo || catName(t.categoryId)),
      h('div', { class: 's' }, t.scheduled && h('span', { class: 'tag' }, '予定'), sub, t.recurringId && icon('repeat', 12))),
    h('div', { class: 'amt num ' + (t.type === 'income' ? 'inc' : '') }, (t.type === 'expense' ? '-' : '+') + yen(t.amount)));
}


// ---------- tactile feedback ----------
/** 触覚フィードバック (対応端末のみ。iOS Safari は非対応) */
function buzz(ms = 8) { try { navigator.vibrate && navigator.vibrate(ms); } catch {} }
document.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse') return;
  const el = e.target.closest && e.target.closest('button,.tabs a,input.switch,.row');
  if (el && !el.disabled) buzz(el.matches('.fab,.btn:not(.ghost):not(.danger),.tabs a') ? 14 : 7);
}, { passive: true });

// ---------- gestures ----------
/** シートを下へスワイプして閉じる (上端にいるときだけ。入力欄の操作は邪魔しない) */
function swipeToClose(bg, close) {
  const sheet = bg.querySelector('.sheet');
  if (!sheet) return;
  let y0 = 0, x0 = 0, t0 = 0, dy = 0, drag = false, tracking = false;
  const reset = (animate) => {
    sheet.style.transition = animate ? 'transform .18s ease-out' : '';
    sheet.style.transform = '';
    bg.style.background = '';
  };
  sheet.addEventListener('touchstart', (e) => {
    // 誤って閉じないよう、シート上端のつまみ付近 (上から48px) をつかんだときだけ反応させる
    const top = e.touches[0].clientY - sheet.getBoundingClientRect().top;
    tracking = e.touches.length === 1 && sheet.scrollTop <= 0 && top <= 48 && !e.target.closest('input,select,textarea,button');
    drag = false; dy = 0;
    if (!tracking) return;
    y0 = e.touches[0].clientY; x0 = e.touches[0].clientX; t0 = Date.now();
    sheet.style.transition = '';
  }, { passive: true });
  sheet.addEventListener('touchmove', (e) => {
    if (!tracking) return;
    const t = e.touches[0];
    dy = t.clientY - y0;
    if (!drag) {
      if (dy < 8 || Math.abs(t.clientX - x0) > dy) { if (dy < -8) tracking = false; return; }
      drag = true;
    }
    e.preventDefault();
    const pull = Math.max(dy, 0) * 0.75; // 指より少し重く動かす
    sheet.style.transform = `translateY(${pull}px)`;
    bg.style.background = `rgba(10,10,14,${Math.max(0, 0.42 * (1 - pull / 500)).toFixed(3)})`;
  }, { passive: false });
  const end = () => {
    if (!tracking || !drag) { tracking = false; return; }
    tracking = false; drag = false;
    const fast = dy / Math.max(Date.now() - t0, 1) > 1.0;
    if (dy > 220 || (fast && dy > 120)) {
      buzz(10);
      sheet.style.transition = 'transform .16s ease-in';
      sheet.style.transform = 'translateY(100%)';
      setTimeout(close, 150);
    } else reset(true);
  };
  sheet.addEventListener('touchend', end);
  sheet.addEventListener('touchcancel', () => { tracking = false; drag = false; reset(true); });
}

/** 次に作るカレンダーを、どちらから滑り込ませるか (1: 右から / -1: 左から)。短時間だけ有効 */
let calEnter = null;
/** スワイプで月を替えたとき、スクロール位置を保つ (読み込み中の短い画面でも位置が0に戻らないようにする) */
let keepY = null;
const keptY = () => (keepY && Date.now() - keepY.at < 5000 ? keepY.y : null);
const takeCalEnter = () => { const e = calEnter && Date.now() - calEnter.at < 1500 ? calEnter.dir : 0; calEnter = null; return e; };

/** 指に追従して左右にスワイプ。十分動かせば画面外へ滑らせてから月を切り替える (縦スクロール優先) */
function swipeMonth(el, { next, prev }) {
  let x0 = 0, y0 = 0, t0 = 0, dx = 0, mode = 'idle'; // idle | track | drag | off
  const W = () => el.offsetWidth || 360;
  const apply = (x) => {
    el.style.transform = `translateX(${x}px)`;
    el.style.opacity = String(Math.max(0.35, 1 - Math.abs(x) / (W() * 1.2)));
  };
  el.addEventListener('touchstart', (e) => {
    if (mode === 'off') return;
    mode = e.touches.length === 1 ? 'track' : 'idle';
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = Date.now(); dx = 0;
    el.style.transition = '';
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (mode !== 'track' && mode !== 'drag') return;
    const t = e.touches[0], mx = t.clientX - x0, my = t.clientY - y0;
    if (mode === 'track') {
      if (Math.abs(my) > 10 && Math.abs(my) > Math.abs(mx)) { mode = 'idle'; return; } // 縦スクロールに譲る
      if (Math.abs(mx) < 10 || Math.abs(mx) < Math.abs(my) * 1.2) return;
      mode = 'drag';
    }
    e.preventDefault();
    dx = mx;
    apply(dx * 0.9);
  }, { passive: false });
  const settle = () => {
    el.style.transition = 'transform .2s cubic-bezier(.2,.8,.2,1), opacity .2s';
    el.style.transform = ''; el.style.opacity = '';
  };
  el.addEventListener('touchend', () => {
    if (mode !== 'drag') { mode = 'idle'; return; }
    const fast = Math.abs(dx) / Math.max(Date.now() - t0, 1) > 0.5 && Math.abs(dx) > 30;
    if (Math.abs(dx) < Math.min(90, W() * 0.25) && !fast) { mode = 'idle'; settle(); return; }
    mode = 'off';
    const dir = dx < 0 ? 1 : -1; // 左へ払う → 翌月 (次のカレンダーは右から入る)
    el.style.transition = 'transform .16s ease-in, opacity .16s ease-in';
    el.style.transform = `translateX(${-dir * W()}px)`; el.style.opacity = '0';
    setTimeout(() => { calEnter = { dir, at: Date.now() }; keepY = { y: window.scrollY, at: Date.now() }; (dir > 0 ? next : prev)(); mode = 'idle'; }, 140);
  });
  el.addEventListener('touchcancel', () => { if (mode === 'drag') settle(); mode = 'idle'; });
}

// ---------- month view ----------
function renderMonth() {
  const txs = monthItems();
  const view = viewMode();
  let inc = 0, exp = 0;
  const byCat = new Map();
  let schedInc = 0, schedExp = 0;
  for (const t of txs || []) {
    if (t.type === 'income') { inc += t.amount; if (t.scheduled) schedInc += t.amount; }
    else {
      exp += t.amount;
      if (t.scheduled) schedExp += t.amount;
      const k = rootOf(t.categoryId)?.id ?? 0;
      byCat.set(k, (byCat.get(k) || 0) + t.amount);
    }
  }
  const parts = [...byCat].sort((a, b) => b[1] - a[1]);
  const colorOf = (id) => S.cats.get(id)?.color || '#8a8b91';
  const bal = inc - exp;

  // 検索からのジャンプ時はカレンダーでもその日を選択する
  if (S.hl && txs) { const t = txs.find((x) => x.id === S.hl); if (t) S.selDay = t.date; }
  if (!S.selDay || S.selDay.slice(0, 7) !== S.month) S.selDay = S.month === todayStr().slice(0, 7) ? todayStr() : `${S.month}-01`;

  const summary = h('div', { class: 'card' },
    h('div', { class: 'summary-head' }, h('small', {}, `${+S.month.slice(5)}月の収支`), h('div', { class: 'balance num' }, (bal < 0 ? '-' : '') + yen(Math.abs(bal)))),
    h('div', { class: 'summary' },
      h('div', { class: 's-inc' }, h('small', {}, '収入'), h('b', { class: 'num' }, yen(inc))),
      h('div', { class: 's-exp' }, h('small', {}, '支出'), h('b', { class: 'num' }, yen(exp)))),
    (schedInc || schedExp) > 0 && h('div', { class: 'sched-note num' }, '予定を含む: ' + [schedExp ? `支出 ${yen(schedExp)}` : null, schedInc ? `収入 ${yen(schedInc)}` : null].filter(Boolean).join(' ・ ')),
    exp > 0 && h('div', { class: 'bar' }, parts.map(([id, v]) => h('i', { style: `width:${(v / exp) * 100}%;background:${colorOf(id)}` }))),
    exp > 0 && h('div', { class: 'legend' }, parts.slice(0, 6).map(([id, v]) =>
      h('span', { style: `--c:${colorOf(id)}` }, `${S.cats.get(id)?.name || '未分類'} ${Math.round((v / exp) * 100)}%`))),
    budgetBlock(exp));
  const toggle = h('div', { class: 'seg toggle', role: 'tablist' },
    [['list', 'list', 'リスト'], ['cal', 'calendar', 'カレンダー']].map(([v, ic, l]) =>
      h('button', { class: view === v ? 'on' : '', 'data-view': v, onclick: () => { LS.set('md:view', v); render(); } }, icon(ic, 16), l)));

  let main;
  if (txs == null) main = h('div', { class: 'empty', style: keptY() != null ? `min-height:${keptY() + innerHeight}px` : '' }, '読み込み中…');
  else if (view === 'cal') main = calendarCard(txs);
  else if (!txs.length) main = h('div', { class: 'empty' }, 'この月の記録はありません', h('br'), '右下の ＋ から追加できます');
  else main = dayGroups(txs);

  const hd = monthHeader();
  const recLink = S.recs.length > 0 && h('button', { class: 'row plain card', style: 'width:calc(100% - 24px);margin:10px 12px', onclick: () => go('#/recurring?from=month') },
    h('div', { class: 'ic' }, icon('repeat', 20)), h('div', { class: 'mid' }, '繰り返しの収入・支出'), h('span', { class: 'muted num' }, `${S.recs.length}件`), chev());
  shell(hd.title, h('div', {}, summary, recLink, toggle, main), { left: hd.left, right: hd.right });
  if (txs) keepY = null; // 読み込みが済んだら位置の保持は終わり

  if (S.hl && txs) { // 検索からのジャンプ: 該当行へスクロールして強調
    const row = $app.querySelector(`[data-id="${S.hl}"]`);
    if (row) { row.scrollIntoView({ block: 'center' }); row.classList.add('flash'); }
    S.hl = null;
    history.replaceState(null, '', `#/month/${S.month}`);
  }
}

/** 月の切り替えヘッダ (家計簿・グラフで共通) */
function monthHeader() {
  const tab = route().parts[0] === 'graph' ? 'graph' : 'month';
  const to = (m) => go(`#/${tab}/${m}`);
  const title = h('button', { class: 'month-btn', 'aria-label': '年月を選択', onclick: () => openMonthPicker(S.month, to) },
    `${S.month.slice(0, 4)}年${+S.month.slice(5)}月`, icon('chevron-down', 16));
  return {
    title,
    left: h('button', { class: 'icon-btn', onclick: () => to(shiftMonth(S.month, -1)), 'aria-label': '前の月' }, icon('chevron-left', 22)),
    right: h('button', { class: 'icon-btn', onclick: () => to(shiftMonth(S.month, 1)), 'aria-label': '次の月' }, icon('chevron-right', 22)),
  };
}

/** 年月を選んで移動するシート (年の切り替え + 12か月) */
function openMonthPicker(cur, to) {
  let year = +cur.slice(0, 4);
  const nowM = todayStr().slice(0, 7);
  const bg = h('div', { class: 'sheet-bg', onclick: (e) => e.target === bg && close() });
  const close = () => bg.remove();
  const yearLbl = h('b', { class: 'num mp-year' });
  const grid = h('div', { class: 'mp-grid' });
  const draw = () => {
    yearLbl.textContent = `${year}年`;
    grid.replaceChildren(...Array.from({ length: 12 }, (_, i) => {
      const m = `${year}-${String(i + 1).padStart(2, '0')}`;
      return h('button', { class: 'mp-m' + (m === cur ? ' on' : '') + (m === nowM ? ' now' : ''), onclick: () => { close(); to(m); } }, `${i + 1}月`);
    }));
  };
  draw();
  bg.append(h('div', { class: 'sheet form' },
    h('div', { class: 'mp-head' },
      h('button', { class: 'icon-btn', 'aria-label': '前の年', onclick: () => { year--; draw(); } }, icon('chevron-left', 22)),
      yearLbl,
      h('button', { class: 'icon-btn', 'aria-label': '次の年', onclick: () => { year++; draw(); } }, icon('chevron-right', 22))),
    grid,
    h('button', { class: 'btn ghost', onclick: () => { close(); to(nowM); } }, '今月へ移動')));
  document.body.append(bg);
  swipeToClose(bg, close);
}

function budgetBlock(spent) {
  const bs = budgetStatus(S.budget, spent);
  if (!bs) return h('button', { class: 'budget-set', onclick: openBudget }, icon('target', 16), '月の予算を設定する');
  return h('button', { class: 'budget', onclick: openBudget, 'aria-label': '予算を変更' },
    h('div', { class: 'budget-top' }, h('span', {}, bs.over ? '予算オーバー' : '今月の残り予算'), h('b', { class: 'num' + (bs.over ? ' exp' : '') }, (bs.over ? '-' : '') + yen(Math.abs(bs.remaining)))),
    h('div', { class: 'gauge' + (bs.over ? ' over' : '') }, h('i', { style: `width:${Math.min(bs.ratio, 1) * 100}%` })),
    h('div', { class: 'budget-sub num' }, `予算 ${yen(S.budget)} ・ ${Math.round(bs.ratio * 100)}% 使用`));
}

function openBudget() {
  const input = h('input', { type: 'text', inputmode: 'numeric', class: 'amount-in', placeholder: '0', value: S.budget ? String(S.budget) : '',
    oninput: (e) => { e.target.value = e.target.value.replace(/[^\d]/g, ''); } });
  const err = h('div', { class: 'err' });
  const bg = h('div', { class: 'sheet-bg', onclick: (e) => e.target === bg && close() });
  const close = () => bg.remove();
  const save = (n) => {
    if (!Number.isInteger(n) || n < 0 || n > 999_999_999) return (err.textContent = '予算は0〜999,999,999の整数で入力してください');
    fire(D.setBudget(S.bookId, n), n ? '予算を保存しました' : '予算を解除しました');
    close();
  };
  bg.append(h('div', { class: 'sheet form' },
    h('h2', {}, '月の予算'), h('p', { class: 'muted', style: 'margin:0' }, '毎月の支出の上限です。メンバー全員で共通です。'),
    h('label', {}, '1か月の予算'), h('div', { class: 'amount-wrap' }, input), err,
    h('button', { class: 'btn', onclick: () => save(Number(input.value)) }, '保存'),
    S.budget > 0 && h('button', { class: 'btn danger', onclick: () => save(0) }, '予算を解除'),
    h('button', { class: 'btn ghost', onclick: close }, 'キャンセル')));
  document.body.append(bg);
  swipeToClose(bg, close);
  setTimeout(() => input.focus(), 50);
}

function dayGroups(txs) {
  const card = h('div', { class: 'card' });
  const net = new Map();
  for (const t of txs) net.set(t.date, (net.get(t.date) || 0) + (t.type === 'income' ? t.amount : -t.amount));
  let cur = null;
  for (const t of txs) {
    if (t.date !== cur) {
      cur = t.date;
      const n = net.get(cur);
      card.append(h('div', { class: 'day' }, h('span', {}, dayLabel(cur)), h('span', { class: 'num' }, (n < 0 ? '-' : '+') + yen(Math.abs(n)))));
    }
    card.append(txRow(t));
  }
  return card;
}

/** カレンダー: 日ごとの収支を表示し、日付をタップするとその日の記録を下に出す */
function calendarCard(txs) {
  const totals = dayTotals(txs);
  const today = todayStr();
  const cal = h('div', { class: 'cal' },
    h('div', { class: 'cal-wd' }, WD.map((w) => h('span', {}, w))),
    monthGrid(S.month).map((week) => h('div', { class: 'cal-week' }, week.map((date, i) => {
      if (!date) return h('div', { class: 'cal-cell' });
      const t = totals.get(date);
      return h('button', {
        class: `cal-cell${date === today ? ' today' : ''}${date === S.selDay ? ' sel' : ''}${i === 0 ? ' sun' : ''}${i === 6 ? ' sat' : ''}`,
        'data-date': date, 'aria-label': dayLabel(date), onclick: () => { S.selDay = date; render(); },
      }, h('span', { class: 'd' }, String(+date.slice(8))),
        t?.expense ? h('span', { class: `a e num ${amountSize(t.expense)}` }, compactYen(t.expense)) : null,
        t?.income ? h('span', { class: `a n num ${amountSize(t.income)}` }, compactYen(t.income)) : null);
    }))));
  const day = txs.filter((t) => t.date === S.selDay);
  const net = day.reduce((s, t) => s + (t.type === 'income' ? t.amount : -t.amount), 0);
  const card = h('div', { class: 'card', 'data-cal-card': '' }, cal,
    h('div', { class: 'day-panel-head' },
      h('div', {}, h('b', {}, dayLabel(S.selDay)), day.length ? h('small', { class: 'num' }, (net < 0 ? '-' : '+') + yen(Math.abs(net))) : null),
      h('button', { class: 'btn sm', onclick: () => openSheet({ date: S.selDay }) }, icon('plus', 15), '追加')),
    day.length ? day.map((t) => txRow(t)) : h('div', { class: 'empty', style: 'padding:20px 16px 24px' }, 'この日の記録はありません'));
  swipeMonth(card, { next: () => go(`#/month/${shiftMonth(S.month, 1)}`), prev: () => go(`#/month/${shiftMonth(S.month, -1)}`) }); // 左へスワイプで翌月、右へで前月
  const enter = takeCalEnter();
  if (enter) card.style.animation = `${enter > 0 ? 'calInR' : 'calInL'} .24s cubic-bezier(.2,.8,.2,1)`;
  return card;
}

// ---------- graph ----------
let graphType = 'expense';
let graphScope = LS.get('md:gscope') === 'year' ? 'year' : 'month';
const expanded = new Set();
const safeColor = (c) => (/^#[0-9a-fA-F]{6}$/.test(c) ? c : '#8a8b91');
const svgEl = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; };

function donut(items, total) {
  const R = 70, W = 26, C = 2 * Math.PI * R, gap = items.length > 1 ? 2 : 0;
  let off = 0;
  const arcs = items.map((it) => {
    const len = Math.max(it.share * C - gap, 0.5);
    const c = `<circle cx="100" cy="100" r="${R}" fill="none" stroke="${safeColor(it.color)}" stroke-width="${W}" stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}"/>`;
    off += it.share * C;
    return c;
  }).join('');
  const svg = svgEl(`<svg viewBox="0 0 200 200" class="donut" role="img" aria-label="カテゴリ別の割合"><circle cx="100" cy="100" r="${R}" fill="none" stroke="var(--fill)" stroke-width="${W}"/><g transform="rotate(-90 100 100)">${arcs}</g></svg>`);
  return h('div', { class: 'donut-wrap' }, svg,
    h('div', { class: 'donut-center' }, h('small', {}, graphType === 'expense' ? '支出' : '収入'), h('b', { class: 'num' }, yen(total))));
}

function trendChart(data) {
  const W = 320, base = 118, top = 16, gw = W / data.length, bw = Math.min(13, (gw - 5) / 2);
  const max = Math.max(1, ...data.flatMap((d) => [d.income, d.expense]));
  const hgt = (v) => (v ? Math.max(2, (v / max) * (base - top)) : 0);
  const groups = data.map((d, i) => {
    const x = i * gw + gw / 2, cur = d.month === S.month;
    return `<g data-m="${d.month}" class="tr-g${cur ? ' cur' : ''}"><rect x="${i * gw}" y="0" width="${gw}" height="150" fill="transparent"/>`
      + `<rect class="tr-i" x="${(x - bw - 1).toFixed(1)}" y="${(base - hgt(d.income)).toFixed(1)}" width="${bw}" height="${hgt(d.income).toFixed(1)}" rx="3"/>`
      + `<rect class="tr-e" x="${(x + 1).toFixed(1)}" y="${(base - hgt(d.expense)).toFixed(1)}" width="${bw}" height="${hgt(d.expense).toFixed(1)}" rx="3"/>`
      + `<text x="${x}" y="${base + 18}" text-anchor="middle" class="tr-l">${+d.month.slice(5)}月</text></g>`;
  }).join('');
  const svg = svgEl(`<svg viewBox="0 0 ${W} 144" class="trend" role="img" aria-label="月別の収入と支出の推移"><line x1="0" x2="${W}" y1="${base}" y2="${base}" class="tr-axis"/>${groups}</svg>`);
  svg.querySelectorAll('[data-m]').forEach((g) => g.addEventListener('click', () => { graphScope = 'month'; LS.set('md:gscope', graphScope); go(`#/graph/${g.getAttribute('data-m')}`); }));
  return svg;
}

/** 年の切り替えヘッダ (グラフの「年」表示) */
function yearHeader() {
  const to = (d) => go(`#/graph/${shiftMonth(S.month, d * 12)}`);
  return {
    title: h('span', { class: 'month-btn', style: 'cursor:default' }, `${S.month.slice(0, 4)}年`),
    left: h('button', { class: 'icon-btn', onclick: () => to(-1), 'aria-label': '前の年' }, icon('chevron-left', 22)),
    right: h('button', { class: 'icon-btn', onclick: () => to(1), 'aria-label': '次の年' }, icon('chevron-right', 22)),
  };
}

/** その年の記録 + 予定 (読み込み前は null) */
function yearItems() {
  if (!S.all) return null;
  const y = S.month.slice(0, 4), have = new Set(S.all.map((t) => t.id));
  const sched = monthlyTrend.months(`${y}-12`, 12).flatMap((m) => scheduledIn(m, have));
  return [...S.all.filter((t) => t.date.startsWith(y)), ...sched];
}

/** グラフのカテゴリをタップ: そのカテゴリ (子カテゴリを含む) の記録を、いまの月 / 年の分だけ一覧で見る */
function openCategoryList({ type, rootId, kidId = null, name, color, icon: ic, year }) {
  const all = (year ? yearItems() : monthItems()) || [];
  const list = all.filter((t) => t.type === type
    && (rootOf(t.categoryId)?.id ?? '_none') === rootId
    && (kidId == null || (S.cats.get(t.categoryId)?.id ?? '_none') === kidId))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const total = list.reduce((n, t) => n + t.amount, 0);
  const period = year ? `${S.month.slice(0, 4)}年` : `${S.month.slice(0, 4)}年${+S.month.slice(5)}月`;
  const bg = h('div', { class: 'sheet-bg', onclick: (e) => e.target === bg && close() });
  const close = () => bg.remove();
  bg.append(h('div', { class: 'sheet form cat-list', 'data-cat-list': '' },
    h('div', { class: 'cl-head' },
      h('div', { class: 'ic', style: `--c:${safeColor(color)}` }, icon(ic || 'tag', 20)),
      h('div', { class: 'cl-title' }, h('b', {}, name), h('small', {}, `${period} ・ ${list.length}件`)),
      h('b', { class: 'num cl-total' }, yen(total))),
    list.length ? h('div', { class: 'cl-rows' }, list.map((t) => txRow(t, { showDate: true, onclick: () => { close(); openSheet({ tx: t }); } })))
      : h('div', { class: 'empty', style: 'padding:24px 0' }, '記録はありません'),
    h('button', { class: 'btn ghost', onclick: close }, '閉じる')));
  document.body.append(bg);
  swipeToClose(bg, close);
}

function renderGraph() {
  const type = graphType;
  const year = graphScope === 'year';
  const items = year ? yearItems() : monthItems();
  const scopeSeg = h('div', { class: 'seg', style: 'margin:12px 12px 0' },
    [['month', '月'], ['year', '年']].map(([v, l]) => h('button', { class: graphScope === v ? 'on' : '', 'data-scope': v, onclick: () => { graphScope = v; LS.set('md:gscope', v); render(); } }, l)));
  let yearSummary = null;
  if (year) {
    let inc = 0, exp = 0;
    for (const t of items || []) { if (t.type === 'income') inc += t.amount; else exp += t.amount; }
    const bal = inc - exp;
    yearSummary = h('div', { class: 'card', 'data-year-summary': '' },
      h('div', { class: 'summary-head' }, h('small', {}, `${S.month.slice(0, 4)}年の収支`), h('div', { class: 'balance num' }, items ? (bal < 0 ? '-' : '') + yen(Math.abs(bal)) : '…')),
      h('div', { class: 'summary' },
        h('div', { class: 's-inc' }, h('small', {}, '収入'), h('b', { class: 'num' }, items ? yen(inc) : '…')),
        h('div', { class: 's-exp' }, h('small', {}, '支出'), h('b', { class: 'num' }, items ? yen(exp) : '…'))));
  }
  const bd = categoryBreakdown(items || [], S.cats, type);
  const seg = h('div', { class: 'seg', style: 'margin:12px 12px 0' },
    [['expense', '支出'], ['income', '収入']].map(([v, l]) => h('button', { class: `${type === v ? 'on' : ''} ${v}`, 'data-type': v, onclick: () => { graphType = v; render(); } }, l)));

  const catCard = h('div', { class: 'card' },
    h('div', { class: 'g-title' }, 'カテゴリ別'),
    items == null ? h('div', { class: 'empty' }, '読み込み中…')
      : !bd.items.length ? h('div', { class: 'empty' }, `この${year ? '年' : '月'}の${type === 'expense' ? '支出' : '収入'}はありません`)
        : [donut(bd.items, bd.total), h('div', { class: 'g-list' }, bd.items.map((it) => {
          const open = expanded.has(`${type}:${it.id}`);
          const hasKids = it.children.length > 1 || (it.children[0] && it.children[0].id !== it.id);
          const toggle = (e) => { e.stopPropagation(); const k = `${type}:${it.id}`; expanded.has(k) ? expanded.delete(k) : expanded.add(k); render(); };
          return h('div', { class: 'g-item' },
            h('button', { class: 'row g-row', 'data-cat': it.id, 'aria-label': `${it.name}の記録を見る`, onclick: () => openCategoryList({ type, rootId: it.id, name: it.name, color: it.color, icon: it.icon, year }) },
              h('div', { class: 'ic', style: `--c:${safeColor(it.color)}` }, icon(it.icon, 20)),
              h('div', { class: 'mid' }, h('div', { class: 't' }, it.name),
                h('div', { class: 'pbar' }, h('i', { style: `width:${(it.share * 100).toFixed(1)}%;background:${safeColor(it.color)}` }))),
              h('div', { class: 'g-amt' }, h('b', { class: 'num' }, yen(it.total)), h('small', { class: 'num' }, `${(it.share * 100).toFixed(it.share < 0.1 ? 1 : 0)}%`)),
              hasKids && h('span', { class: 'chev g-chev' + (open ? ' open' : ''), role: 'button', 'aria-expanded': open ? 'true' : 'false', 'aria-label': '内訳を開閉', onclick: toggle }, icon('chevron-down', 18))),
            open && hasKids && h('div', { class: 'g-kids' }, it.children.map((k) =>
              h('button', { class: 'g-kid', 'data-kid': k.id, onclick: () => openCategoryList({ type, rootId: it.id, kidId: k.id, name: k.name, color: it.color, icon: it.icon, year }) },
                h('span', {}, k.name), h('span', { class: 'num' }, `${yen(k.total)}  ${Math.round(k.share * 100)}%`)))));
        }))]);

  // 月の収支と同じく、予定も含めて数える (含めないと今月・先の月の棒が上の合計と食い違う)
  const trendEnd = year ? `${S.month.slice(0, 4)}-12` : S.month, trendN = year ? 12 : 6;
  const trend = S.all ? monthlyTrend([...S.all, ...monthlyTrend.months(trendEnd, trendN).flatMap((m) => scheduledIn(m, new Set(S.all.map((t) => t.id))))], trendEnd, trendN) : null;
  const trendCard = h('div', { class: 'card' },
    h('div', { class: 'g-title' }, year ? '月ごとの収支' : '月別の推移', h('span', { class: 'tr-legend' }, h('i', { class: 'i-inc' }), '収入', h('i', { class: 'i-exp' }), '支出')),
    trend ? trendChart(trend) : h('div', { class: 'empty', style: 'padding:30px' }, '読み込み中…'));

  const mt = memberTotals(items || [], type);
  const memberCard = S.members.size > 1 && mt.total > 0 ? h('div', { class: 'card' },
    h('div', { class: 'g-title' }, 'メンバー別'),
    mt.items.map((m) => h('div', { class: 'row', style: 'cursor:default' },
      h('div', { class: 'ic', style: '--c:var(--ink)' }, h('b', {}, (S.members.get(m.id)?.name || '?').slice(0, 1))),
      h('div', { class: 'mid' }, h('div', { class: 't' }, S.members.get(m.id)?.name || '退出したメンバー'), h('div', { class: 'pbar' }, h('i', { style: `width:${(m.share * 100).toFixed(1)}%;background:var(--ink)` }))),
      h('div', { class: 'g-amt' }, h('b', { class: 'num' }, yen(m.total)), h('small', { class: 'num' }, `${Math.round(m.share * 100)}%`))))) : null;

  const hd = year ? yearHeader() : monthHeader();
  shell(hd.title, h('div', {}, scopeSeg, yearSummary, year ? trendCard : null, seg, catCard, year ? null : trendCard, memberCard), { left: hd.left, right: hd.right, fab: false });
}

// ---------- search (端末内の全件を検索) ----------
let searchState = { q: '', type: '', category: '', min: '', max: '', from: '', to: '' };
function renderSearch() {
  const results = h('div', {});
  const info = h('div', { class: 'muted', style: 'padding:4px 16px' });
  let timer, shown = 50;

  function run(reset = false) {
    if (reset) shown = 50;
    if (!S.all) { info.textContent = '読み込み中…'; return; }
    const list = searchTx(S.all, S.cats, { ...searchState, category: searchState.category || '' });
    let inc = 0, exp = 0;
    for (const t of list) t.type === 'income' ? (inc += t.amount) : (exp += t.amount);
    info.textContent = list.length ? `${list.length}件 ・ 支出 ${yen(exp)} ・ 収入 ${yen(inc)}` : '該当する記録はありません';
    results.replaceChildren(list.length ? h('div', { class: 'card' },
      list.slice(0, shown).map((t) => txRow(t, { showDate: true, onclick: () => go(`#/month/${t.date.slice(0, 7)}?hl=${t.id}`) })), // タップで該当月へジャンプ
      list.length > shown && h('button', { class: 'row', onclick: () => { shown += 50; run(); } }, 'もっと見る')) : null);
  }
  S.searchRefresh = () => run();
  const input = (key, attrs = {}) => h('input', { ...attrs, value: searchState[key], oninput: (e) => { searchState[key] = e.target.value; clearTimeout(timer); timer = setTimeout(() => run(true), 150); } });
  const catSel = h('select', { onchange: (e) => { searchState.category = e.target.value; run(true); } },
    h('option', { value: '' }, 'すべてのカテゴリ'),
    ['expense', 'income'].flatMap((type) => flatCats(type, searchState.category).map(({ c, depth }) =>
      h('option', { value: c.id, selected: c.id === searchState.category }, `${type === 'income' ? '収入 / ' : ''}${'　'.repeat(depth)}${c.name}`))));
  const typeSel = h('select', { onchange: (e) => { searchState.type = e.target.value; run(true); } },
    [['', '収入+支出'], ['expense', '支出のみ'], ['income', '収入のみ']].map(([v, l]) => h('option', { value: v, selected: v === searchState.type }, l)));

  const body = h('div', {},
    h('div', { class: 'search-wrap' }, icon('search', 18), input('q', { class: 'search-in', type: 'search', placeholder: 'メモ・カテゴリ・金額で検索' })),
    h('div', { class: 'filters' }, typeSel, catSel,
      input('min', { type: 'number', inputmode: 'numeric', placeholder: '金額 下限' }), input('max', { type: 'number', inputmode: 'numeric', placeholder: '金額 上限' }),
      input('from', { type: 'date', 'aria-label': '開始日' }), input('to', { type: 'date', 'aria-label': '終了日' })),
    info, results);
  shell('検索', body, { fab: false });
  ensureAll();
  run();
}

// ---------- recurring ----------
/** 1か月あたりの金額に換算 (停止中は除く) */
const monthlyOf = (r) => Math.round(r.amount * { daily: 30.4375, weekly: 52 / 12, monthly: 1, yearly: 1 / 12 }[r.freq] / (r.every || 1));
let recFilter = 'all'; // all | expense | income
function renderRecurring() {
  const act = S.recs.filter((r) => r.active !== false);
  const sum = (type) => act.filter((r) => r.type === type).reduce((a, r) => a + monthlyOf(r), 0);
  const list = S.recs.filter((r) => recFilter === 'all' || r.type === recFilter);
  const seg = h('div', { class: 'seg toggle', style: 'max-width:none;margin:12px 12px 0' },
    [['all', 'すべて'], ['expense', '支出'], ['income', '収入']].map(([v, l]) =>
      h('button', { class: recFilter === v ? 'on' + (v === 'all' ? '' : ' ' + v) : '', onclick: () => { recFilter = v; renderRecurring(); } }, l)));
  const summary = h('div', { class: 'card' },
    h('div', { class: 'summary-head' }, h('small', {}, '毎月の目安 (停止中を除く)')),
    h('div', { class: 'summary' },
      h('div', { class: 's-inc' }, h('small', {}, '収入'), h('b', { class: 'num' }, yen(sum('income')))),
      h('div', { class: 's-exp' }, h('small', {}, '支出'), h('b', { class: 'num' }, yen(sum('expense'))))));
  const body = h('div', {}, summary, seg,
    list.length
      ? h('div', { class: 'card' }, list.map((r) => {
        const c = S.cats.get(r.categoryId);
        return h('button', { class: 'row', onclick: () => openSheet({ rec: r }) },
          catChip(c),
          h('div', { class: 'mid' }, h('div', { class: 't' }, r.memo || catName(r.categoryId)),
            h('div', { class: 's' }, `${freqLabel(r)} ・ ${r.startDate.replaceAll('-', '/')}〜${r.endDate ? r.endDate.replaceAll('-', '/') : ''}${r.active ? '' : ' (停止中)'}`)),
          h('div', { class: 'amt num ' + (r.type === 'income' ? 'inc' : '') }, yen(r.amount)));
      }))
      : h('div', { class: 'empty' }, '繰り返しの収入・支出はまだありません', h('br'), '家賃・給与・サブスクなどを登録すると自動で記録されます'),
    h('div', { class: 'pad' }, h('button', { class: 'btn', onclick: () => openSheet({ rec: {} }) }, '繰り返しを追加')));
  shell('繰り返しの管理', body, { fab: false, left: h('button', { class: 'icon-btn', onclick: () => go(location.hash.includes('from=month') ? '#/month' : '#/settings'), 'aria-label': '戻る' }, icon('chevron-left', 22)) });
}

// ---------- add / edit sheet (取引 / 繰り返し 共用) ----------
function openSheet({ tx = null, rec = null, date: defDate = null, copied = false }) {
  const isRec = !!rec;
  const src = tx || rec || {};
  const isNew = !src.id;
  const fromRec = !isRec && !isNew && src.recurringId ? S.recs.find((r) => r.id === src.recurringId) : null; // 繰り返しから作られた項目 (記録・予定)
  const isSched = !!src.scheduled;
  const st = { type: src.type || 'expense', categoryId: src.categoryId ?? null, freq: isRec ? src.freq || 'monthly' : '', every: src.every || 1, active: src.active !== false, scope: 'one' };
  // 外貨で入力 (通常の記録のみ。繰り返しや、繰り返し由来の項目は円のまま)
  const canFx = !isRec && !fromRec;
  const fx0 = canFx && src.fx && currencyOf(src.fx.cur) ? src.fx : null;
  const fxs = { cur: fx0 ? fx0.cur : 'JPY', rate: fx0 ? fx0.rate : null, manual: !!fx0, token: 0 };
  const amount = h('input', { class: 'amount-in', type: 'text', inputmode: 'decimal', placeholder: '0', value: fx0 ? String(fx0.amt) : src.amount ? String(src.amount) : '',
    oninput: (e) => { e.target.value = cleanExpr(e.target.value); drawFx(); } });
  /** 金額欄の式を計算した値 (円は整数、外貨は小数2桁に丸める)。計算できなければ NaN */
  const calcAmt = () => { const v = evalExpr(amount.value); return v == null ? NaN : fxs.cur === 'JPY' ? Math.round(v) : Math.round(v * 100) / 100; };
  const calcNote = h('div', { class: 'calc-note num' });
  const calcKeys = h('div', { class: 'calc-keys' }, [['+', '+'], ['-', '−'], ['×', '×'], ['÷', '÷']].map(([ch, label]) =>
    h('button', { type: 'button', 'aria-label': ch, 'data-op': ch, onclick: () => {
      const p = amount.selectionStart ?? amount.value.length;
      amount.value = cleanExpr(amount.value.slice(0, p) + ch + amount.value.slice(amount.selectionEnd ?? p));
      amount.focus(); amount.setSelectionRange(p + 1, p + 1); drawFx();
    } }, label)));
  const amountWrap = h('div', { class: 'amount-wrap' }, amount);
  const curSel = canFx && h('select', { 'aria-label': '通貨', 'data-cur': '', onchange: (e) => changeCur(e.target.value) },
    h('option', { value: 'JPY' }, '円 (JPY)'), CURRENCIES.map((c) => h('option', { value: c.code }, `${c.name} (${c.code})`)));
  if (curSel) curSel.value = fxs.cur;
  const rateIn = h('input', { type: 'text', inputmode: 'decimal', class: 'rate-in', 'aria-label': '為替レート (1単位あたりの円)', value: fxs.rate ? String(fxs.rate) : '',
    oninput: (e) => { e.target.value = e.target.value.replace(/[^\d.]/g, ''); fxs.manual = true; fxs.rate = Number(e.target.value) || null; drawFx(); } });
  const fxResult = h('div', { class: 'fx-result num' });
  const fxNote = h('div', { class: 'fx-note' });
  const fxBox = h('div', { class: 'fx-box', hidden: true },
    h('div', { class: 'fx-rate' }, h('span', {}, 'レート 1単位 ='), rateIn, h('span', {}, '円')), fxResult, fxNote);
  /** 入力中の外貨の内容 (円のときや未入力は null) */
  const currentFx = () => {
    const a = calcAmt(), r = Number(rateIn.value);
    return fxs.cur !== 'JPY' && a > 0 && r > 0 ? { cur: fxs.cur, amt: a, rate: roundRate(r) } : null;
  };
  function drawFx() {
    const cv = calcAmt();
    amount.classList.toggle('long', amount.value.length > 9);
    calcNote.textContent = hasOperator(amount.value) ? (Number.isNaN(cv) ? '' : `= ${fxs.cur === 'JPY' ? yen(cv) : cv.toLocaleString('en-US', { maximumFractionDigits: 2 })}`) : '';
    const c = currencyOf(fxs.cur);
    amountWrap.dataset.sym = c ? c.sym : '¥';
    amountWrap.style.setProperty('--sw', `${(c ? c.sym.length : 1) * 14 + 28}px`);
    fxBox.hidden = !c;
    if (!c) return;
    const f = currentFx();
    fxResult.textContent = f ? `= ${yen(toYen(f.amt, f.rate))}` : '= ¥0';
  }
  async function loadRate() {
    const c = currencyOf(fxs.cur);
    if (!c) return;
    const token = ++fxs.token;
    fxNote.textContent = 'レートを取得中…';
    const r = await fetchRate(fxs.cur, date.value, todayStr());
    if (token !== fxs.token || fxs.manual) return; // 通貨・日付が変わった / 手で直された
    if (r) {
      fxs.rate = r.rate; rateIn.value = String(r.rate);
      fxNote.textContent = r.exact ? `${date.value.replaceAll('-', '/')}のレート (欧州中央銀行の参考レート)` : '最新のレート (日付ごとのレートは取れません)。必要なら直してください';
    } else {
      fxNote.textContent = 'レートを取得できませんでした。上の欄に入力してください';
    }
    drawFx();
  }
  function changeCur(code) {
    const wasJpy = fxs.cur === 'JPY';
    fxs.cur = code; fxs.manual = false; fxs.rate = null; rateIn.value = '';
    const cv = calcAmt();
    if (amount.value && !Number.isNaN(cv)) amount.value = String(code === 'JPY' ? Math.round(cv) : cv); // 式は計算結果にして、通貨に合う桁へ
    amount.inputMode = code === 'JPY' ? 'numeric' : 'decimal';
    if (code === 'JPY') { fxs.token++; fxNote.textContent = ''; } else if (wasJpy || true) loadRate();
    drawFx();
  }
  const date = h('input', { type: 'date', value: (isRec ? src.startDate : src.date) || defDate || todayStr() });
  const endDate = h('input', { type: 'date', value: src.endDate || '' });
  date.addEventListener('change', () => { if (fxs.cur !== 'JPY' && isDate(date.value) && !fxs.manual) loadRate(); });
  const memo = h('input', { type: 'text', maxlength: 200, placeholder: '例: ランチ', value: src.memo || '' });
  const err = h('div', { class: 'err' });
  const catBox = h('div', { class: 'cats' });
  const seg = h('div', { class: 'seg' });
  const repeatBox = h('div', {});
  const every = h('input', { type: 'number', min: 1, max: 365, value: st.every });
  const freqSel = h('select', { 'data-freq': '', onchange: (e) => { st.freq = e.target.value; drawRepeat(); } },
    [['', '繰り返さない'], ['daily', '毎日'], ['weekly', '毎週'], ['monthly', '毎月'], ['yearly', '毎年']]
      .filter(([v]) => !isRec || v).map(([v, l]) => h('option', { value: v, selected: v === st.freq }, l)));

  function drawSeg() {
    seg.replaceChildren(...[['expense', '支出'], ['income', '収入']].map(([v, l]) =>
      h('button', { class: `${st.type === v ? 'on' : ''} ${v}`, type: 'button', onclick: () => { if (st.type !== v) { st.type = v; st.categoryId = null; drawSeg(); drawCats(); } } }, l)));
  }
  function drawCats() {
    catBox.replaceChildren(...flatCats(st.type, st.categoryId).map(({ c, depth }) =>
      h('button', { type: 'button', class: st.categoryId === c.id ? 'on' : '', onclick: () => { st.categoryId = c.id; drawCats(); } },
        catChip(c, 18), (depth ? '└ ' : '') + c.name)),
      h('button', { type: 'button', onclick: () => { close(); go('#/categories'); } }, h('div', { class: 'ic' }, icon('pencil', 18)), '編集'));
  }
  /** 繰り返しの項目: 「この項目のみ」か「これ以降すべて」か */
  const scopeBox = h('div', {});
  function drawScope() {
    scopeBox.replaceChildren(
      h('label', {}, '変更の範囲'),
      h('div', { class: 'seg scope' }, [['one', 'この項目のみ'], ['following', 'これ以降すべて']].map(([v, l]) =>
        h('button', { type: 'button', 'data-scope': v, class: st.scope === v ? 'on' : '', onclick: () => {
          st.scope = v;
          date.disabled = v === 'following'; // 「これ以降すべて」では、日付は変えられない (繰り返しの日付は設定で決まる)
          if (v === 'following') date.value = src.date;
          drawScope();
        } }, l))),
      h('p', { class: 'muted hint' }, st.scope === 'following'
        ? '今回の項目と、これ以降の記録・予定 (繰り返し設定を含む) の、金額・カテゴリ・メモを変更します。これより前の記録は変わりません。日付は変更できません。'
        : isSched ? 'この1回分だけを、別の内容で記録します。ほかの予定は変わりません。' : 'この1件だけを変更します。ほかの記録や繰り返し設定は変わりません。'));
  }
  function drawRepeat() {
    repeatBox.replaceChildren(st.freq && h('div', {},
      h('label', {}, '間隔'), h('div', { class: 'every-row' }, every, h('span', {}, FREQ[st.freq] + 'ごと')),
      h('label', {}, '終了日 (任意)'), endDate,
      isRec && !isNew && h('label', { class: 'switch-row' },
        h('span', {}, h('b', {}, '有効にする'), h('small', {}, 'オフにすると一時停止します (記録も予定も作りません)')),
        h('input', { type: 'checkbox', class: 'switch', role: 'switch', checked: st.active, onchange: (e) => { st.active = e.target.checked; } }))));
  }

  const bg = h('div', { class: 'sheet-bg', onclick: (e) => e.target === bg && close() });
  const close = () => bg.remove();
  function save() {
    err.textContent = '';
    let amt = calcAmt(), fx = null;
    if (amount.value && Number.isNaN(amt)) return (err.textContent = '金額の式を確認してください (例: 1200+850)');
    if (fxs.cur !== 'JPY') {
      fx = currentFx();
      if (!fx) return (err.textContent = !(amt > 0) ? '金額を入力してください' : 'レートを入力してください');
      amt = toYen(fx.amt, fx.rate);
      if (amt < 1) return (err.textContent = '円に換算した金額が1円未満です');
      if (amt > 999_999_999) return (err.textContent = '円に換算した金額が大きすぎます');
    } else if (!Number.isInteger(amt) || amt < 1 || amt > 999_999_999) return (err.textContent = '金額は1〜999,999,999の整数で入力してください');
    if (!isDate(date.value)) return (err.textContent = '日付を入力してください');
    const body = { type: st.type, amount: amt, categoryId: st.categoryId, memo: memo.value.trim() };
    if (canFx) body.fx = fx;
    if (fromRec) { // 繰り返しから作られた項目: 「この項目のみ」か「これ以降すべて」で保存
      const f = { ...body, date: st.scope === 'following' ? src.date : date.value };
      fire(D.saveOccurrence(S.bookId, src, f, st.scope, fromRec).then(() => D.materialize(S.bookId, S.recs)),
        st.scope === 'following' ? 'これ以降すべてを変更しました' : '変更しました');
      if (st.scope === 'one') {
        S.selDay = f.date;
        const m = f.date.slice(0, 7);
        if ((route().parts[0] || 'month') !== 'month' || m !== S.month) go(`#/month/${m}`);
      }
      close();
      return;
    }
    if (isRec || st.freq) {
      const ev = Math.floor(Number(every.value)) || 1;
      if (ev < 1 || ev > 365) return (err.textContent = '間隔は1〜365で入力してください');
      if (endDate.value && (!isDate(endDate.value) || endDate.value < date.value)) return (err.textContent = '終了日は開始日以降にしてください');
      Object.assign(body, { freq: st.freq, every: ev, startDate: date.value, endDate: endDate.value || null, active: st.active });
      // 既存の記録に繰り返しを付ける: この記録を1回目にして、次回以降を作る。それ以外は繰り返し設定そのものを保存
      const op = !isRec && !isNew
        ? D.saveTxAsRecurring(S.bookId, src.id, { ...body, date: date.value }, body)
        : D.saveRecurring(S.bookId, isRec && !isNew ? src.id : null, body, isRec && !isNew ? src : null);
      fire(op.then(() => D.materialize(S.bookId, S.recs)), !isRec && !isNew ? '繰り返しを登録しました' : '保存しました');
    } else {
      body.date = date.value;
      S.selDay = date.value;
      fire(D.saveTx(S.bookId, isNew ? null : src.id, body), null);
      const m = date.value.slice(0, 7);
      const onMonth = (route().parts[0] || 'month') === 'month';
      if (!onMonth || m !== S.month) go(`#/month/${m}`); // 追加した月へ移動して確認できるようにする
    }
    close();
  }
  /** いま入力されている内容をベースに、新しい入力画面を開く (日付は今日 / 繰り返しは開始日を今日に) */
  function copyIt() {
    const cf = currentFx();
    const base = { type: st.type, amount: cf ? toYen(cf.amt, cf.rate) : calcAmt() || src.amount, categoryId: st.categoryId, memo: memo.value.trim(), ...(cf ? { fx: cf } : {}) };
    close();
    if (isRec) openSheet({ rec: { ...base, freq: st.freq, every: Number(every.value) || 1, startDate: todayStr(), endDate: null, active: true }, copied: true });
    else openSheet({ tx: { ...base, date: todayStr() }, copied: true });
  }
  function del() {
    if (!confirm('削除しますか？')) return;
    fire(isRec ? D.deleteRecurring(S.bookId, src.id) : D.deleteTx(S.bookId, src.id), '削除しました');
    close();
  }

  drawSeg(); drawCats(); drawRepeat(); drawFx(); if (fromRec) drawScope();
  if (fx0) fxNote.textContent = '記録したときのレートです。変えるときは直してください';
  bg.append(h('div', { class: 'sheet form' },
    h('h2', {}, copied ? (isRec ? '繰り返しをコピーして追加' : '記録をコピーして追加') : isRec ? (isNew ? '繰り返しを追加' : '繰り返しを編集') : isNew ? '記録を追加' : isSched ? '予定を編集' : '記録を編集'),
    h('div', { style: 'margin-top:10px' }, seg),
    h('label', {}, '金額'), curSel, amountWrap, calcKeys, calcNote, fxBox,
    h('label', {}, isRec ? '開始日' : '日付'), date,
    h('label', {}, 'カテゴリ'), catBox,
    h('label', {}, 'メモ'), memo,
    fromRec
      ? [scopeBox, h('div', { class: 'from-rec' }, icon('repeat', 14), h('span', {}, isSched ? 'これは、繰り返しの予定です。' : 'この記録は、繰り返しから作られています。'),
        h('button', { type: 'button', onclick: () => { close(); openSheet({ rec: fromRec }); } }, '繰り返し設定を開く'))]
      : [h('label', {}, isRec ? '頻度' : '繰り返し'), freqSel,
        !isRec && !isNew && h('p', { class: 'muted hint' }, 'この記録を1回目として、次回以降を自動で記録します (日付が過去なら、今日までの分も記録されます)。')],
    repeatBox, err,
    h('button', { class: 'btn', onclick: save }, '保存'),
    !isNew && h('button', { class: 'btn ghost', onclick: copyIt }, icon('copy', 18), 'コピーして新規入力'),
    !isNew && !isSched && h('button', { class: 'btn danger', onclick: del }, '削除'),
    h('button', { class: 'btn ghost', onclick: close }, 'キャンセル')));
  document.body.append(bg);
  swipeToClose(bg, close);
  setTimeout(() => amount.focus(), 50);
}

// ---------- categories (無制限・階層) ----------
let catTab = 'expense';
let catSort = false; // 並べ替えモード
/** 同じ親の中で、1つ上 (dir=-1) / 下 (1) へ。表示されている兄弟の隣と入れ替える (非表示のカテゴリの位置は動かさない) */
function moveCat(c, dir) {
  const full = (S.kids.get(c.parentId ?? 0) || []).filter((x) => x.type === c.type);
  const vis = full.filter((x) => !x.archived);
  const i = vis.findIndex((x) => x.id === c.id), n = vis[i + dir];
  if (i < 0 || !n) return;
  const a = full.indexOf(c), b = full.indexOf(n);
  [full[a], full[b]] = [full[b], full[a]];
  fire(D.reorderCategories(S.bookId, full.map((x) => x.id)));
}

function renderCategories() {
  const items = flatCats(catTab, null);
  const archived = [...S.cats.values()].filter((c) => c.type === catTab && c.archived);
  const body = h('div', {},
    h('div', { style: 'padding:0 12px' }, h('div', { class: 'seg' },
      [['expense', '支出'], ['income', '収入']].map(([v, l]) => h('button', { class: `${catTab === v ? 'on' : ''} ${v}`, onclick: () => { catTab = v; renderCategories(); } }, l)))),
    catSort && h('p', { class: 'muted', style: 'margin:10px 16px 0' }, '矢印で順番を変えられます (同じ親カテゴリの中で動きます)。'),
    h('div', { class: 'card', 'data-sorting': catSort ? '' : null }, items.map(({ c, depth }) => {
      const vis = (S.kids.get(c.parentId ?? 0) || []).filter((x) => x.type === c.type && !x.archived);
      const i = vis.findIndex((x) => x.id === c.id);
      const pad = `padding-left:${16 + depth * 24}px`;
      return catSort
        ? h('div', { class: 'row sort-row', style: pad, 'data-cat': c.id },
          catChip(c), h('div', { class: 'mid' }, h('div', { class: 't' }, c.name)),
          h('button', { class: 'mv', 'aria-label': `${c.name}を上へ`, 'data-mv': 'up', disabled: i <= 0, onclick: () => moveCat(c, -1) }, icon('arrow-up', 20)),
          h('button', { class: 'mv', 'aria-label': `${c.name}を下へ`, 'data-mv': 'down', disabled: i >= vis.length - 1, onclick: () => moveCat(c, 1) }, icon('arrow-down', 20)))
        : h('button', { class: 'row', style: pad, 'data-cat': c.id, onclick: () => openCategory(c) },
          catChip(c), h('div', { class: 'mid' }, h('div', { class: 't' }, c.name)), chev());
    })),
    archived.length > 0 && h('div', { class: 'sectitle' }, `非表示 (${archived.length})`),
    archived.length > 0 && h('div', { class: 'card' }, archived.map((c) =>
      h('button', { class: 'row', onclick: () => openCategory(c) }, catChip(c), h('div', { class: 'mid muted' }, c.name)))),
    !catSort && h('div', { class: 'pad' }, h('button', { class: 'btn', onclick: () => openCategory(null) }, 'カテゴリを追加'),
      h('p', { class: 'muted' }, 'カテゴリは数に制限なく追加でき、親子関係 (サブカテゴリ) も作れます。')));
  shell('カテゴリ編集', body, {
    fab: false, left: h('button', { class: 'icon-btn', onclick: () => { catSort = false; go('#/settings'); }, 'aria-label': '戻る' }, icon('chevron-left', 22)),
    right: h('button', { class: 'icon-btn txt', 'data-sort-toggle': '', onclick: () => { catSort = !catSort; renderCategories(); } }, catSort ? '完了' : '並べ替え'),
  });
}

const COLORS = ['#e5484d', '#e8890c', '#d4a017', '#3aa76d', '#0ea5a0', '#2d9cdb', '#3b6cf6', '#8b5cf6', '#d6409f', '#f2603a', '#92704f', '#8a8b91'];

function openCategory(cat) {
  const isNew = !cat;
  const type = cat?.type || catTab;
  const st = { icon: cat?.icon || 'tag', color: cat?.color || COLORS[Math.floor(Math.random() * COLORS.length)], parent: cat?.parentId ?? '' };
  const name = h('input', { type: 'text', maxlength: 40, value: cat?.name || '', placeholder: 'カテゴリ名' });
  const err = h('div', { class: 'err' });
  const banned = new Set(); // 自分と子孫は親に選べない
  if (cat) { const stack = [cat.id]; while (stack.length) { const id = stack.pop(); banned.add(id); (S.kids.get(id) || []).forEach((k) => stack.push(k.id)); } }
  const parentSel = h('select', { onchange: (e) => { st.parent = e.target.value; } },
    h('option', { value: '' }, '(なし: 大カテゴリ)'),
    flatCats(type, st.parent || null).filter(({ c }) => !banned.has(c.id))
      .map(({ c, depth }) => h('option', { value: c.id, selected: c.id === st.parent }, '　'.repeat(depth) + c.name)));
  const iconBox = h('div', { class: 'icons' });
  const swatches = h('div', { class: 'swatches' });
  const drawPickers = () => {
    const keys = CATEGORY_ICONS.includes(st.icon) ? CATEGORY_ICONS : [st.icon, ...CATEGORY_ICONS]; // 旧データの絵文字も選択状態で残す
    iconBox.replaceChildren(...keys.map((k) => h('button', { type: 'button', 'aria-label': k, class: st.icon === k ? 'on' : '',
      style: `color:${st.color}`, onclick: () => { st.icon = k; drawPickers(); } }, icon(k, 22))));
    swatches.replaceChildren(...COLORS.map((c) => h('button', { type: 'button', 'aria-label': c, class: st.color === c ? 'on' : '',
      style: `background:${c}`, onclick: () => { st.color = c; drawPickers(); } })));
  };
  drawPickers();

  const bg = h('div', { class: 'sheet-bg', onclick: (e) => e.target === bg && close() });
  const close = () => bg.remove();
  function save(extra = {}) {
    if (!name.value.trim()) return (err.textContent = 'カテゴリ名を入力してください');
    const sibs = [...S.cats.values()].filter((c) => c.type === type);
    const body = {
      type, name: name.value.trim(), icon: st.icon || 'tag', color: st.color, parentId: st.parent || null,
      sort: cat?.sort ?? sibs.reduce((m, c) => Math.max(m, c.sort), -1) + 1, archived: !!cat?.archived, ...extra,
    };
    fire(D.saveCategory(S.bookId, cat?.id ?? null, body));
    close();
  }
  function move(dir) {
    const sibs = (S.kids.get(cat.parentId ?? 0) || []).filter((c) => c.type === type);
    const i = sibs.findIndex((c) => c.id === cat.id), j = i + dir;
    if (j < 0 || j >= sibs.length) return;
    [sibs[i], sibs[j]] = [sibs[j], sibs[i]];
    fire(D.reorderCategories(S.bookId, sibs.map((c) => c.id)));
    close();
  }
  async function del() {
    if (!confirm('このカテゴリを削除しますか？\n(記録で使用中の場合は非表示になります)')) return;
    close();
    try {
      const r = await D.deleteCategory(S.bookId, cat, (S.kids.get(cat.id) || []).map((c) => c.id));
      toast(r.archived ? '使用中のため非表示にしました' : '削除しました');
    } catch (e) { toast(D.friendly(e)); }
  }

  bg.append(h('div', { class: 'sheet form' },
    h('h2', {}, isNew ? `${type === 'expense' ? '支出' : '収入'}カテゴリを追加` : 'カテゴリを編集'),
    h('label', {}, '名前'), name,
    h('label', {}, '親カテゴリ'), parentSel,
    h('label', {}, 'アイコン'), iconBox,
    h('label', {}, '色'), swatches, err,
    h('button', { class: 'btn', onclick: () => save() }, '保存'),
    !isNew && h('div', { style: 'display:flex;gap:8px' },
      h('button', { class: 'btn ghost', onclick: () => move(-1) }, '↑ 上へ'), h('button', { class: 'btn ghost', onclick: () => move(1) }, '↓ 下へ')),
    !isNew && h('button', { class: 'btn ghost', onclick: () => save({ archived: !cat.archived }) }, cat.archived ? '表示に戻す' : '非表示にする'),
    !isNew && h('button', { class: 'btn danger', onclick: del }, '削除'),
    h('button', { class: 'btn ghost', onclick: close }, 'キャンセル')));
  document.body.append(bg);
  swipeToClose(bg, close);
}

// ---------- settings / sharing ----------
function renderSettings() {
  const book = S.books.find((b) => b.id === S.bookId);
  const isOwner = myRole() === 'owner';
  const inviteBox = h('div', {});
  const joinIn = h('input', { type: 'text', placeholder: '招待コードを入力' });

  async function invite() {
    try {
      const { code } = await D.createInvite(S.bookId, book?.name || '家計簿');
      const link = `${location.origin}/#/join/${code}`;
      inviteBox.replaceChildren(h('div', { class: 'pad' },
        h('div', { class: 'muted' }, '招待コード (7日間有効)'), h('div', { class: 'code' }, code),
        h('div', { class: 'muted', style: 'word-break:break-all;margin:6px 0' }, link),
        h('button', { class: 'btn sm', onclick: async () => {
          try { if (navigator.share) await navigator.share({ title: 'マネーダイアリー', text: `家計簿に参加: ${link}` }); else { await navigator.clipboard.writeText(link); toast('リンクをコピーしました'); } } catch {}
        } }, icon('share', 15), '共有する')));
    } catch (e) { toast(D.friendly(e)); }
  }
  async function removeMember(m) {
    const self = m.id === S.me.id;
    if (!confirm(self ? 'この家計簿から退出しますか？' : `${m.name} さんを削除しますか？`)) return;
    try {
      await D.removeMember(S.bookId, m.id);
      if (self) await reloadBooks(true);
    } catch (e) { toast(D.friendly(e)); }
  }
  async function switchTo(id) { openBook(id, todayStr().slice(0, 7)); go('#/month'); }

  const body = h('div', {},
    h('div', { class: 'sectitle' }, 'アカウント'),
    h('div', { class: 'card' }, h('div', { class: 'row', style: 'cursor:default' },
      h('div', { class: 'mid' }, h('div', { class: 't' }, S.me.name), h('div', { class: 's' }, S.me.email)),
      h('button', { class: 'btn sm ghost', onclick: openName }, icon('pencil', 15), '名前を変更'))),
    h('div', { class: 'sectitle' }, '家計簿'),
    h('div', { class: 'card' }, S.books.map((b) => h('button', { class: 'row', onclick: () => b.id !== S.bookId && switchTo(b.id) },
      h('div', { class: 'mid' }, b.name), b.id === S.bookId ? h('span', { class: 'chip' }, '表示中') : h('span', { class: 'muted' }, '切替')))),
    h('div', { class: 'pad' }, h('button', { class: 'btn ghost sm', onclick: async () => {
      const n = prompt('新しい家計簿の名前')?.trim(); if (!n) return;
      try { const id = await D.createBook(n); S.books = await D.listBooks(); openBook(id, todayStr().slice(0, 7)); go('#/month'); } catch (e) { toast(D.friendly(e)); }
    } }, icon('plus', 15), '家計簿を作成')),
    h('div', { class: 'sectitle' }, `共有メンバー — ${book?.name || ''}`),
    h('div', { class: 'card' }, [...S.members.values()].map((m) => h('div', { class: 'row' },
      h('div', { class: 'mid' }, m.name + (m.id === S.me.id ? ' (自分)' : '')), h('span', { class: 'chip' }, m.role === 'owner' ? 'オーナー' : 'メンバー'),
      m.role !== 'owner' && (isOwner || m.id === S.me.id) && h('button', { class: 'btn sm danger', onclick: () => removeMember(m) }, m.id === S.me.id ? '退出' : '削除')))),
    h('div', { class: 'card' }, h('div', { class: 'pad' }, h('button', { class: 'btn sm', onclick: invite }, icon('users', 15), '家族・パートナーを招待')), inviteBox),
    h('div', { class: 'sectitle' }, '招待コードで参加'),
    h('div', { class: 'card form' }, h('div', { class: 'pad' }, joinIn, h('button', { class: 'btn sm', style: 'margin-top:10px', onclick: () => {
      const c = joinIn.value.trim(); if (c) joinWith(c.replace(/^.*\/join\//, ''));
    } }, '参加する'))),
    h('div', { class: 'sectitle' }, '管理'),
    h('div', { class: 'card' },
      h('button', { class: 'row plain', onclick: openBudget }, h('div', { class: 'ic' }, icon('target', 20)), h('div', { class: 'mid' }, '月の予算'), h('span', { class: 'muted num' }, S.budget ? yen(S.budget) : '未設定'), chev()),
      h('button', { class: 'row plain', onclick: () => go('#/recurring') }, h('div', { class: 'ic' }, icon('repeat', 20)), h('div', { class: 'mid' }, '繰り返しの管理'), h('span', { class: 'muted num' }, S.recs.length ? `${S.recs.length}件` : ''), chev()),
      h('button', { class: 'row plain', onclick: () => go('#/categories') }, h('div', { class: 'ic' }, icon('tag', 20)), h('div', { class: 'mid' }, 'カテゴリ編集'), chev()),
      isOwner && h('button', { class: 'row plain', onclick: async () => {
        const n = prompt('家計簿の名前', book?.name)?.trim(); if (!n) return;
        try { await D.renameBook(S.bookId, n); await reloadBooks(); } catch (e) { toast(D.friendly(e)); }
      } }, h('div', { class: 'ic' }, icon('pencil', 20)), h('div', { class: 'mid' }, '家計簿名を変更'), chev())),
    h('div', { class: 'pad' }, h('button', { class: 'btn danger', onclick: logout }, icon('logout', 18), 'ログアウト')),
    h('div', { class: 'sectitle' }, 'アプリ'),
    h('div', { class: 'card' }, h('div', { class: 'row', style: 'cursor:default' },
      h('div', { class: 'mid' }, h('div', { class: 't' }, 'バージョン'), h('div', { class: 's num', 'data-build': BUILD }, BUILD)),
      h('button', { class: 'btn sm ghost', onclick: refreshApp }, icon('repeat', 15), '最新版に更新'))));
  shell('設定', body, { fab: false });
}

function openName() {
  const input = h('input', { type: 'text', maxlength: 40, value: S.me.name, autocomplete: 'nickname' });
  const err = h('div', { class: 'err' });
  const bg = h('div', { class: 'sheet-bg', onclick: (e) => e.target === bg && close() });
  const close = () => bg.remove();
  const btn = h('button', { class: 'btn', onclick: save }, '保存');
  async function save() {
    const n = input.value.trim();
    if (!n) return (err.textContent = '名前を入力してください');
    if (n.length > 40) return (err.textContent = '名前は40文字以内にしてください');
    if (n === S.me.name) return close();
    btn.disabled = true;
    try {
      await D.updateName(n, S.books.map((b) => b.id));
      S.me = { ...S.me, name: n };
      close();
      changed();
      toast('名前を変更しました');
    } catch (e) { err.textContent = D.friendly(e); btn.disabled = false; }
  }
  bg.append(h('div', { class: 'sheet form' },
    h('h2', {}, '名前を変更'), h('p', { class: 'muted', style: 'margin:0' }, '共有しているメンバーにも、この名前で表示されます。'),
    h('label', {}, 'ニックネーム'), input, err, btn,
    h('button', { class: 'btn ghost', onclick: close }, 'キャンセル')));
  document.body.append(bg);
  swipeToClose(bg, close);
  setTimeout(() => { input.focus(); input.select(); }, 50);
}

/** 保存済みのアプリの部品を消して、最新版を取得し直す (ログインやデータは消えない) */
async function refreshApp() {
  try {
    const regs = (await navigator.serviceWorker?.getRegistrations?.()) || [];
    await Promise.all(regs.map((r) => r.unregister()));
    await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
  } catch {}
  location.reload();
}

async function logout() {
  stopAll();
  LS.del('md:snap'); LS.del('md:last');
  try { await D.logout(); } catch {}
  location.hash = '#/month';
  Object.assign(S, { me: null, books: [], bookId: null, snapBook: null, txs: null, ready: false });
  renderAuth();
}

// ---------- auth ----------
function renderAuth(mode = 'login') {
  const email = h('input', { type: 'email', autocomplete: 'email', placeholder: 'メールアドレス' });
  const name = h('input', { type: 'text', autocomplete: 'nickname', placeholder: 'ニックネーム', maxlength: 40 });
  const pw = h('input', { type: 'password', autocomplete: mode === 'login' ? 'current-password' : 'new-password', placeholder: 'パスワード (8文字以上)' });
  const err = h('div', { class: 'err' });
  const btn = h('button', { class: 'btn', type: 'submit' }, mode === 'login' ? 'ログイン' : 'アカウントを作成');
  async function submit(e) {
    e.preventDefault();
    err.textContent = '';
    btn.disabled = true;
    try {
      await loadData();
      if (mode === 'login') await D.login(email.value.trim(), pw.value);
      else {
        if (!name.value.trim()) throw new Error('ニックネームを入力してください');
        S.registering = true;
        await D.register(email.value.trim(), pw.value, name.value.trim());
        S.registering = false;
        await afterLogin(D.currentUser() && { ...D.currentUser(), email: email.value.trim() });
      }
    } catch (x) { S.registering = false; err.textContent = D ? D.friendly(x) : x.message; btn.disabled = false; }
  }
  $app.replaceChildren(h('div', { class: 'auth' },
    mark(), h('h1', {}, 'マネーダイアリー'), h('p', {}, '家族と共有できる家計簿'),
    h('form', { class: 'card pad form', onsubmit: submit },
      h('div', { class: 'seg' }, [['login', 'ログイン'], ['register', '新規登録']].map(([m, l]) =>
        h('button', { type: 'button', class: mode === m ? 'on' : '', onclick: () => renderAuth(m) }, l))),
      mode === 'register' && h('label', {}, 'ニックネーム'), mode === 'register' && name,
      h('label', {}, 'メールアドレス'), email, h('label', {}, 'パスワード'), pw, err, btn)));
}

/** 今月・今日を選択した状態に戻す (月・グラフの画面にいるときは今月へ移動) */
function backToToday() {
  const m = todayStr().slice(0, 7);
  S.selDay = null;
  const tab = route().parts[0];
  if (S.bookId && (tab === 'month' || tab === 'graph' || !tab) && S.month !== m) go(`#/${tab === 'graph' ? 'graph' : 'month'}/${m}`);
  else render();
}

// ---------- boot ----------
async function boot() {
  // ホーム画面から開いたアプリは再読み込みされず再開されるため、戻ってきたときに日付の変化と繰り返し分を反映する
  let hiddenAt = 0, hiddenDay = '';
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); hiddenDay = todayStr(); return; }
    if (document.visibilityState !== 'visible') return;
    // しばらく離れていた / 日付が変わったときは、今月・今日の表示に戻す (すぐ戻ったときは、見ていた場所のまま)
    if (S.me && hiddenAt && (Date.now() - hiddenAt > 10 * 60 * 1000 || todayStr() !== hiddenDay)) backToToday();
    navigator.serviceWorker?.getRegistration().then((r) => r?.update()).catch(() => {}); // 新しい版が公開されていれば取り込む
    runMaterialize();
    if (S.me) changed();
  });
  window.addEventListener('pageshow', () => runMaterialize());
  window.addEventListener('online', () => runMaterialize());
  // アプリとして使うので拡大・縮小を無効にする (iOS Safari は viewport の user-scalable=no を無視するため、ジェスチャも止める)
  for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(ev, (e) => e.preventDefault());
  document.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
  if ('serviceWorker' in navigator) {
    // 新しい版に切り替わったら一度だけ再読み込みして、古い版の部品が混ざらないようにする
    const had = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (had && !reloaded) { reloaded = true; location.reload(); } });
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  if (/^#\/(month|graph)\/\d{4}-\d{2}/.test(location.hash)) history.replaceState(null, '', location.hash.replace(/\/\d{4}-\d{2}.*$/, '')); // 開いたときは今月から
  const m = /^#\/join\/(.+)$/.exec(location.hash);
  if (m) sessionStorage.setItem('md:join', decodeURIComponent(m[1]));

  // 1) 前回のデータがあれば、Firebase の読み込みを待たず即描画
  const snap = LS.get('md:snap');
  if (snap?.me && snap.bookId && !m) { hydrate(snap); S.snapBook = snap.bookId; S.txsMonth = snap.month; S.ready = true; render(); }

  // 2) Firebase を読み込み、ログイン状態に応じて最新データへ切り替える
  await loadData();
  D.onUser((user) => {
    if (S.registering) return;
    if (!user) {
      stopAll();
      LS.del('md:snap');
      Object.assign(S, { me: null, bookId: null, snapBook: null, books: [], txs: null, ready: false });
      return renderAuth();
    }
    if (S.me && S.me.id !== user.id) { Object.assign(S, { bookId: null, snapBook: null, books: [], txs: null }); }
    afterLogin(user).catch((e) => toast(D.friendly(e)));
  });
}
boot();
