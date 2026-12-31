import './style.css';
import { SOURCES, TYPES, LANG_FILTERS, SORT_OPTIONS, langKindsOf, langNameOf,
  matchesLangFilter, serverMatchesLang, fetchList, fetchDetail, fetchTaxonomy,
  fetchFilteredList, clearApiCache } from './api.js';
import { APP_VERSION, getGithubRepo, setGithubRepo, parseRepo, checkForUpdate }
  from './update.js';
import {
  getSource, setSource, getHistory, getHistoryEntry, latestForMovie, saveProgress,
  removeHistory, clearHistory, isEpisodeWatched, historyKey,
  getFavorites, isFavorite, toggleFavorite, removeFavorite, updateKnownEpisode,
  getLangFilter, setLangFilter
} from './store.js';
import { mountPlayer } from './player.js';

const app = document.getElementById('app');
let source = getSource(); // 'kkphim' | 'nguonc', nho lua chon
let langFilter = getLangFilter(); // 'all' | 'vietsub' | 'thuyet-minh' | 'long-tieng'
let cleanup = null; // ham don dep cua trang hien tai (player...)
let watchMount = null; // {src, slug, container} cua trang xem hien tai
let pageAbort = null; // AbortController cua trang hien tai
let lastRefreshAt = 0; // lan cuoi tai du lieu thanh cong
let preservedSearchQuery = null; // query tim kiem giu lai khi doi nguon/loc ngon ngu
const STALE_MS = 3 * 60 * 1000; // quay lai app sau 3 phut thi lam moi
const AUTO_REFRESH_MS = 12 * 60 * 1000; // dang mo app: lam moi moi 12 phut

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
};
const detailHref = (m) => `#/phim/${m.source}/${encodeURIComponent(m.slug)}`;
const watchHref = (src, slug, serverIdx, epIdx) =>
  `#/xem/${src}/${encodeURIComponent(slug)}/${serverIdx}/${epIdx}`;
// So tap tu chuoi kieu "Tap 10", "Hoan tat (24/24)", "Full" -> 10 / 24 / 1
const epNumber = (v) => {
  const nums = String(v ?? '').match(/\d+/g);
  return nums ? Number(nums[nums.length - 1]) : 0;
};
// Ten tap API thuong da co "Tap" san: "Tap 01" -> giu "Tap 01",
// khong ghep thanh "Tap Tap 01" (loi nhan 1.2.1).
const epLabelOf = (name) => {
  const raw = String(name ?? '').trim().replace(/^(tập\s+)+/i, '').trim();
  return raw ? `Tập ${raw}` : 'Tập ?';
};
function setUpdated() {
  lastRefreshAt = Date.now();
  const el = document.getElementById('updated-at');
  if (el) el.textContent = `Cập nhật lúc ${new Date(lastRefreshAt)
    .toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}`;
}
const isWatchPage = () => location.hash.startsWith('#/xem/');

// ---- Lich su dieu huong that (1.3.5): nut Quay lai ve dung man hinh
// truoc kem trang thai (vi tri cuon, tu khoa tim kiem; loc/nguon/ngon
// ngu da giu o bien global). Chuyen tap cung phim chi thay muc tren
// cung nen Quay lai trong player ve thang chi tiet phim.
const normHash = () => location.hash || '#/';
let navStack = normHash() === '#/'
  ? [{ hash: '#/', scrollY: 0, searchQuery: '' }]
  : [{ hash: '#/', scrollY: 0, searchQuery: '' },
     { hash: normHash(), scrollY: 0, searchQuery: '' }];
let navBackTarget = null; // hash dang quay lai (khong day them vao stack)
let pendingScrollRestore = null; // {hash, y}
const canGoBack = () => navStack.length > 1;
function goBack() {
  if (!canGoBack()) {
    if (normHash() !== '#/') location.hash = '#/';
    return;
  }
  navStack.pop();
  const prev = navStack[navStack.length - 1];
  navBackTarget = prev.hash;
  pendingScrollRestore = { hash: prev.hash, y: prev.scrollY || 0 };
  if (prev.hash.startsWith('#/tim-kiem')) {
    preservedSearchQuery = prev.searchQuery || '';
  }
  if (normHash() === prev.hash) { navBackTarget = null; render(); restoreScrollSoon(); }
  else location.hash = prev.hash;
}
function restoreScrollSoon() {
  const p = pendingScrollRestore;
  if (!p || !p.y) return;
  [0, 150, 400, 900].forEach((ms) => setTimeout(() => {
    if (normHash() === p.hash) window.scrollTo(0, p.y);
  }, ms));
}
const watchKeyOf = (h) => {
  const mm = String(h).match(/^#\/xem\/([^/]+)\/([^/]+)/);
  return mm ? `${mm[1]}/${mm[2]}` : null;
};
function onHashChange() {
  const h = normHash();
  if (navBackTarget && h === navBackTarget) {
    navBackTarget = null;
    render();
    restoreScrollSoon();
    return;
  }
  const top = navStack[navStack.length - 1];
  if (top && top.hash !== h) {
    top.scrollY = window.scrollY; // luu vi tri cuon cua trang sap roi
    const input = document.getElementById('search-input');
    if (input) top.searchQuery = input.value;
  }
  if (!top || top.hash === h) { render(); return; }
  if (watchKeyOf(top.hash) && watchKeyOf(top.hash) === watchKeyOf(h)) {
    top.hash = h; // chuyen tap/server cung phim: khong day them muc
  } else {
    navStack.push({ hash: h, scrollY: 0, searchQuery: '' });
  }
  render();
}
// Alt+mui ten trai va nut Back cua chuot (button 3) cung quay lai.
window.addEventListener('keydown', (e) => {
  if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); goBack(); }
});
window.addEventListener('mouseup', (e) => {
  if (e.button === 3) { e.preventDefault(); goBack(); }
});
// Moi nut [data-nav-back] (watch-head, overlay player) dung chung goBack.
document.addEventListener('click', (e) => {
  const el = e.target.closest?.('[data-nav-back]');
  if (el) { e.preventDefault(); goBack(); }
});

function posterImg(m, cls = '') {
  // Lich su luu ten o "title", danh sach phim o "name": doc ca hai,
  // khong bao gio de thieu truong lam crash trang (loi man hinh den 1.2.0).
  const name = String(m?.name || m?.title || '?');
  const src = m?.poster || m?.thumb || '';
  const initials = esc(name.slice(0, 2).toUpperCase());
  return src
    ? `<img class="${cls}" src="${esc(src)}" alt="${esc(name)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.outerHTML='<div class=\\'poster-fallback ${cls}\\'>${initials}</div>'">`
    : `<div class="poster-fallback ${cls}">${initials}</div>`;
}

function cardHtml(m) {
  const latest = latestForMovie(m.source, m.slug);
  const pct = latest && !latest.finished ? latest.percent : 0;
  return `<a class="card" href="${detailHref(m)}" data-source="${esc(m.source)}" data-slug="${esc(m.slug)}">
    <div class="card-poster">${posterImg(m)}
      <span class="badge badge-new" data-new-badge hidden>Tập mới</span>
      ${m.episodeCurrent ? `<span class="badge badge-ep">${esc(m.episodeCurrent)}</span>` : ''}
      ${m.quality ? `<span class="badge badge-q">${esc(m.quality)}</span>` : ''}
      ${pct > 0 ? `<span class="card-progress"><i style="width:${pct}%"></i></span>` : ''}
    </div>
    <div class="card-name">${esc(m.name)}</div>
    <div class="card-sub">${esc(m.year || '')}${langKindsOf(m.lang).map((k) =>
      ` <span class="lang-tag lang-${k}">${langNameOf(k)}</span>`).join('')}</div>
  </a>`;
}

function skeletonRow() {
  return `<div class="row-scroll">${'<div class="card skeleton"></div>'.repeat(8)}</div>`;
}
function errorBox(msg, retryHash) {
  return `<div class="error-box"><p>${esc(msg)}</p>
    <p class="muted">Nguồn ${esc(SOURCES[source].name)} có thể đang chặn hoặc lỗi mạng. Bạn thử đổi nguồn ở góc trên, hoặc bấm thử lại.</p>
    ${retryHash ? `<button class="btn" onclick="location.hash='${retryHash}';location.reload()">Thử lại</button>` : ''}
  </div>`;
}

function shell(active, inner) {
  const nav = [
    ['home', '#/', 'Trang chủ', '⌂'],
    ['browse', '#/danh-muc', 'Danh mục', '▦'],
    ['search', '#/tim-kiem', 'Tìm kiếm', '⌕'],
    ['history', '#/lich-su', 'Lịch sử', '◷'],
    ['fav', '#/yeu-thich', 'Yêu thích', '♥']
  ];
  return `
  <header class="topbar">
    <button type="button" id="nav-back" class="btn btn-ghost nav-back"
      title="Quay lại màn hình trước (Alt + ←)" ${canGoBack() ? '' : 'hidden'}>← Quay lại</button>
    <a class="logo" href="#/" aria-label="KinPhim — Trang chủ" title="KinPhim"><svg class="logo-k" viewBox="0 0 512 512" role="img" aria-label="KinPhim"><defs><linearGradient id="kinphim-k-g" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="512" y2="512"><stop offset="0" stop-color="#7c3aed"/><stop offset="0.55" stop-color="#d9046d"/><stop offset="1" stop-color="#e50914"/></linearGradient></defs><rect width="512" height="512" rx="112" fill="url(#kinphim-k-g)"/><g fill="none" stroke="#ffffff" stroke-width="76" stroke-linecap="round"><path d="M182 108 V404"/><path d="M392 108 L214 252"/><path d="M232 238 L404 404"/></g><path d="M196 206 L196 306 L284 256 Z" fill="url(#kinphim-k-g)"/></svg></a>
    <nav class="topnav">
      ${nav.map(([id, href, label]) =>
        `<a href="${href}" class="${active === id ? 'active' : ''}">${label}</a>`).join('')}
    </nav>
    <div class="source-switch" role="group" aria-label="Chọn nguồn phim">
      ${Object.values(SOURCES).map((s) =>
        `<button data-source="${s.id}" class="${source === s.id ? 'active' : ''}">${s.name}</button>`).join('')}
    </div>
    <div class="topbar-actions">
      <span id="updated-at" class="updated-at">${lastRefreshAt
        ? `Cập nhật lúc ${new Date(lastRefreshAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}` : ''}</span>
      <button id="refresh-btn" class="btn btn-ghost btn-sm" title="Tải phim mới nhất từ KKPhim">⟳ Làm mới</button>
    </div>
  </header>
  ${['home', 'browse', 'search'].includes(active) ? `<div class="lang-bar" role="group" aria-label="Lọc ngôn ngữ">
    <span class="lang-bar-label">Ngôn ngữ:</span>
    ${LANG_FILTERS.map((f) => `<button data-lang="${f.id}"
      class="chip ${langFilter === f.id ? 'active' : ''}">${f.name}</button>`).join('')}
  </div>` : ''}
  <main class="page">${inner}</main>
  <nav class="bottomnav">
    ${nav.map(([id, href, label, icon]) =>
      `<a href="${href}" class="${active === id ? 'active' : ''}"><span>${icon}</span>${label}</a>`).join('')}
  </nav>`;
}

// Tai lai trang nhung giu nguyen tu khoa dang go o trang Tim kiem:
// doi nguon/loc ngon ngu/lam moi phai loc lai ket qua cua tu khoa do,
// khong duoc xoa trang o tim kiem (loi 1.2.3).
function renderPreservingSearch() {
  const input = document.getElementById('search-input');
  if (input) preservedSearchQuery = input.value;
  render();
}

function bindShell() {
  document.getElementById('nav-back')?.addEventListener('click', goBack);
  app.querySelectorAll('[data-source]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (source === btn.dataset.source) return;
      source = btn.dataset.source;
      setSource(source);
      renderPreservingSearch();
    });
  });
  document.getElementById('refresh-btn')?.addEventListener('click', () => refreshNow(true));
  app.querySelectorAll('[data-lang]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (langFilter === btn.dataset.lang) return;
      langFilter = btn.dataset.lang;
      setLangFilter(langFilter);
      if (filterDraft) filterDraft.lang = langFilter;
      renderPreservingSearch();
    });
  });
}

// Lam moi du lieu: xoa cache API roi tai lai trang hien tai.
// Dang xem phim thi khong tai lai trang (tranh ngat phat), chi xoa cache
// de lan mo chi tiet/danh sach sau lay ban moi nhat.
function refreshNow(manual = false) {
  clearApiCache();
  if (isWatchPage()) { if (manual) setUpdated(); return; }
  renderPreservingSearch();
}

function setPage(active, inner) {
  if (pageAbort) pageAbort.abort();
  pageAbort = new AbortController();
  if (cleanup) { try { cleanup(); } catch { /* bo qua */ } cleanup = null; }
  app.innerHTML = shell(active, inner);
  bindShell();
  window.scrollTo(0, 0);
}

// Loc ngon ngu: KKPhim loc phia may chu (sort_lang) + limit lon nen mot
// request la day luoi 24-48 phim dung loai. NguonC khong co sort_lang:
// tai SONG SONG nhieu trang mot luc roi loc client, hien theo me lon,
// khong con canh bam "Tai them" ra tung phim (loi 1.2.4).
async function fetchFiltered(kind, value, startPage,
  { min = 24, maxPages = 5, signal } = {}) {
  const sig = signal || pageAbort.signal;
  const seen = new Set();
  const items = [];
  const push = (list) => {
    for (const m of list) {
      const key = `${m.source}:${m.slug}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (matchesLangFilter(m, langFilter)) items.push(m);
    }
  };
  if (source === 'kkphim') {
    const limit = Math.max(24, Math.min(48, min));
    const r = await fetchList(source, kind, value, startPage,
      { signal: sig, lang: langFilter, limit });
    push(r.items);
    return { items, hasMore: r.hasMore, nextPage: startPage + 1 };
  }
  // NguonC: 10 phim/trang -> tai song song de du mot me >= min sau loc.
  let page = startPage;
  let hasMore = true;
  while (hasMore && items.length < min) {
    const pages = Array.from({ length: maxPages }, (_, i) => page + i);
    const results = await Promise.allSettled(pages.map((p) =>
      fetchList(source, kind, value, p, { signal: sig })));
    let got = 0;
    hasMore = false;
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      got += r.value.items.length;
      if (r.value.hasMore) hasMore = true;
      push(r.value.items);
    }
    page += maxPages;
    if (!got) { hasMore = false; break; }
  }
  return { items, hasMore, nextPage: page };
}
const langEmptyNote = () => langFilter === 'all' ? ''
  : ` <span class="muted">(đang lọc ${langNameOf(langFilter)} — thử bấm “Tất cả” ở thanh Ngôn ngữ)</span>`;

// ---------------- Trang chủ ----------------
async function pageHome() {
  const history = getHistory().filter((h) => !h.finished).slice(0, 12);
  setPage('home', `
    <section id="hero" class="hero skeleton-hero"></section>
    ${history.length ? `<section class="section"><div class="section-head">
      <h2>Xem tiếp</h2><a href="#/lich-su">Lịch sử ›</a></div>
      <div class="row-scroll">${history.map(continueCard).join('')}</div></section>` : ''}
    <div id="home-rows"></div>`);
  bindContinueCards();

  const rowsDef = [
    ['new', '', 'Phim mới cập nhật'],
    ['type', 'phim-le', 'Phim lẻ'],
    ['type', 'phim-bo', 'Phim bộ'],
    ['type', 'hoat-hinh', 'Hoạt hình'],
    ['type', 'phim-chieu-rap', 'Phim chiếu rạp']
  ];
  const rowsEl = document.getElementById('home-rows');
  rowsEl.innerHTML = rowsDef.map(([, , title]) =>
    `<section class="section"><div class="section-head"><h2>${title}</h2></div>${skeletonRow()}</section>`).join('');

  const results = await Promise.allSettled(
    rowsDef.map(([kind, value]) => fetchFiltered(kind, value, 1, { min: 24, maxPages: 5 })));

  // Hero tu danh sach DA LOC ngon ngu (sort_lang) nen doi loc la hero doi
  // theo, khong con banner chung cho ca 3 loc (loi 1.2.4). Xoay vong
  // 5 phim noi bat dau hang Moi cap nhat, dung khi di chuot vao.
  const heroItems = (results[0].status === 'fulfilled' ? results[0].value.items : [])
    .filter((m) => m.thumb || m.poster).slice(0, 5);
  const hero = document.getElementById('hero');
  if (hero && heroItems.length) {
    let heroIdx = 0;
    let heroTimer = null;
    const langTag = langFilter === 'all' ? 'Không quảng cáo'
      : `${langNameOf(langFilter)} · Không quảng cáo`;
    const drawHero = () => {
      const m = heroItems[heroIdx];
      hero.className = 'hero';
      hero.innerHTML = `
      <div class="hero-bg" style="background-image:url('${esc(m.thumb || m.poster)}')"></div>
      <div class="hero-shade"></div>
      <div class="hero-content">
        <div class="hero-tag">Mới cập nhật · ${esc(SOURCES[source].name)} · ${esc(langTag)}</div>
        <h1>${esc(m.name)}</h1>
        <p>${esc([m.originName, m.year, m.episodeCurrent, m.quality, m.lang].filter(Boolean).join(' · '))}</p>
        <div class="hero-actions">
          <a class="btn btn-primary" href="${detailHref(m)}">▶ Xem ngay</a>
          <a class="btn btn-ghost" href="#/danh-sach/new/">Khám phá thêm</a>
        </div>
      </div>
      ${heroItems.length > 1 ? `<div class="hero-dots">${heroItems.map((_, i) =>
        `<button data-hero-dot="${i}" class="${i === heroIdx ? 'active' : ''}"
          aria-label="Phim nổi bật ${i + 1}"></button>`).join('')}</div>` : ''}`;
      hero.querySelectorAll('[data-hero-dot]').forEach((b) =>
        b.addEventListener('click', () => {
          heroIdx = Number(b.dataset.heroDot); drawHero(); restartHeroTimer();
        }));
    };
    const restartHeroTimer = () => {
      clearInterval(heroTimer);
      if (heroItems.length > 1) {
        heroTimer = setInterval(() => {
          if (document.hidden || !document.body.contains(hero)) return;
          heroIdx = (heroIdx + 1) % heroItems.length;
          drawHero();
        }, 6000);
      }
    };
    drawHero();
    restartHeroTimer();
    hero.addEventListener('mouseenter', () => clearInterval(heroTimer));
    hero.addEventListener('mouseleave', restartHeroTimer);
    cleanup = () => clearInterval(heroTimer);
  } else if (hero) {
    hero.className = '';
    hero.innerHTML = errorBox(`Không tải được phim từ ${SOURCES[source].name}.`, '#/');
  }

  rowsEl.innerHTML = rowsDef.map(([kind, value, title], i) => {
    const r = results[i];
    const more = `#/danh-sach/${kind}/${encodeURIComponent(value)}`;
    if (r.status !== 'fulfilled' || !r.value.items.length) {
      return `<section class="section"><div class="section-head"><h2>${title}</h2></div>
        <p class="muted pad">Không có phim ${langFilter === 'all' ? '' : langNameOf(langFilter) + ' '}ở mục này từ ${esc(SOURCES[source].name)}.${langEmptyNote()}</p></section>`;
    }
    return `<section class="section"><div class="section-head">
      <h2>${title}</h2><a href="${more}">Xem tất cả ›</a></div>
      <div class="row-scroll">${r.value.items.slice(0, 18).map(cardHtml).join('')}</div></section>`;
  }).join('');
  if (results.some((r) => r.status === 'fulfilled')) setUpdated();
  checkNewEpisodes(history.map((h) => ({
    source: h.source, slug: h.slug,
    known: Math.max(epNumber(h.epName), epNumber(h.episodeCurrent) && h.finished ? epNumber(h.episodeCurrent) : 0)
  })));
}

function continueCard(h) {
  return `<div class="continue-card" data-source="${esc(h.source)}" data-slug="${esc(h.slug)}">
    <a href="${watchHref(h.source, h.slug, h.serverIndex || 0, h.epIndex || 0)}">
      <div class="continue-thumb">${posterImg(h)}
        <span class="badge badge-new" data-new-badge hidden>Tập mới</span>
        <span class="continue-play">▶</span>
        <span class="card-progress"><i style="width:${h.percent || 0}%"></i></span>
      </div>
      <div class="card-name">${esc(h.title)}</div>
      <div class="card-sub">${esc(h.epName || '')} · còn ${fmtTime((h.duration || 0) - (h.position || 0))} · ${h.percent || 0}%</div>
    </a>
    <button class="icon-btn continue-remove" data-remove="${esc(h.key)}" title="Xóa khỏi Xem tiếp">✕</button>
  </div>`;
}
function bindContinueCards() {
  app.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => { removeHistory(btn.dataset.remove); render(); });
  });
}

// Kiem tra o nen: phim trong Xem tiep/Yêu thich co tap moi hon tap da biet
// thi hien badge "Tap moi". Dung cache chi tiet 1 phut, loi thi bo qua.
async function checkNewEpisodes(entries) {
  const uniq = [...new Map(entries.filter((e) => e.slug)
    .map((e) => [`${e.source}:${e.slug}`, e])).values()].slice(0, 20);
  await Promise.allSettled(uniq.map(async ({ source: src, slug, known }) => {
    const { movie } = await fetchDetail(src, slug, { force: false });
    const latest = epNumber(movie.episodeCurrent);
    if (!latest || latest <= known) return;
    app.querySelectorAll(
      `[data-source="${CSS.escape(src)}"][data-slug="${CSS.escape(slug)}"] [data-new-badge]`)
      .forEach((b) => { b.hidden = false; b.textContent = `Tập mới · ${movie.episodeCurrent}`; });
  }));
}

// ---------------- Danh sách / phân loại ----------------
const LIST_TITLES = {
  new: 'Phim mới cập nhật', type: '', genre: 'Thể loại', country: 'Quốc gia',
  year: 'Năm', search: 'Kết quả tìm kiếm'
};
async function pageList(kind, value, titleOverride) {
  const typeName = TYPES.find((t) => t.slug === value)?.name;
  const title = titleOverride || typeName ||
    (kind === 'genre' || kind === 'country' || kind === 'year'
      ? `${LIST_TITLES[kind]}: ${decodeURIComponent(value)}` : LIST_TITLES[kind] || 'Danh sách phim');
  setPage('browse', `
    <div class="page-head"><h1>${esc(title)}</h1>
      <span class="muted">Nguồn: ${esc(SOURCES[source].name)}</span></div>
    <div id="list-grid" class="grid">${'<div class="card skeleton"></div>'.repeat(12)}</div>
    <div class="load-more-wrap"><button id="load-more" class="btn" hidden>Tải thêm</button>
      <div id="list-sentinel" aria-hidden="true"></div></div>`);

  let page = 1;
  let loading = false;
  let exhausted = false;
  const seenKeys = new Set(); // chong trung the khi cac trang API chong nhau
  const grid = document.getElementById('list-grid');
  const btn = document.getElementById('load-more');
  async function load() {
    if (loading || exhausted) return;
    loading = true;
    btn.disabled = true; btn.textContent = 'Đang tải…';
    try {
      const first = page === 1;
      // Mot me lon ngay lan dau: KKPhim limit=48 loc may chu, NguonC
      // tai song song 5 trang. Cuon gan cuoi tu tai me tiep theo.
      const r = await fetchFiltered(kind, decodeURIComponent(value || ''), page,
        { min: 48, maxPages: 5 });
      if (first) grid.innerHTML = '';
      const fresh = r.items.filter((m) => {
        const key = `${m.source}:${m.slug}`;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      });
      if (!fresh.length && first) {
        grid.innerHTML = `<p class="muted pad">Không có phim nào ở mục này.${langEmptyNote()}</p>`;
      } else if (fresh.length) {
        grid.insertAdjacentHTML('beforeend', fresh.map(cardHtml).join(''));
      }
      btn.hidden = !r.hasMore;
      exhausted = !r.hasMore;
      page = r.nextPage;
      setUpdated();
    } catch (e) {
      if (e.name === 'AbortError') return;
      if (page === 1) grid.innerHTML = errorBox(`Không tải được danh sách (${e.message}).`);
      btn.hidden = true;
      exhausted = true;
    } finally {
      loading = false;
      btn.disabled = false; btn.textContent = 'Tải thêm';
      // Sentinel da nam trong vung nhin tu truoc khi tai xong thi
      // IntersectionObserver khong ban lai: tu kiem tra de tai tiep.
      const s = document.getElementById('list-sentinel');
      if (s && !exhausted && s.getBoundingClientRect().top < innerHeight + 600) {
        setTimeout(load, 50);
      }
    }
  }
  btn.addEventListener('click', load);
  // Infinite scroll: cuon gan cuoi luoi la tu tai me lon tiep theo,
  // khong bat user bam "Tai them" tung chut mot.
  const sentinel = document.getElementById('list-sentinel');
  const io = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) load();
  }, { rootMargin: '600px' });
  if (sentinel) io.observe(sentinel);
  cleanup = () => io.disconnect();
  load();
}

// ---------------- Danh mục / Lọc kết hợp (1.3.4) ----------------
// Chon nhieu thanh phan (Loai + The loai + Quoc gia + Nam + Ngon ngu)
// ma KHONG tu nhay/tai lai sau moi lan bam chip: chip chi doi trang thai
// nhap (draft) + tom tat, bam nut "Loc" moi hien ket qua ket hop AND.
// "Xoa loc" dat lai. Sap xep: Moi cap nhat / Nam moi nhat / Ten A-Z.
let filterDraft = null;   // {type,genre,genreName,country,countryName,year,lang,sort}
let appliedFilter = null; // ban da bam Loc
const emptyDraft = () => ({ type: '', genre: '', genreName: '', country: '',
  countryName: '', year: '', lang: langFilter, sort: 'modified' });
function draftSummary(d) {
  const parts = [];
  if (d.type) parts.push(TYPES.find((t) => t.slug === d.type)?.name || d.type);
  if (d.genre) parts.push(d.genreName || d.genre);
  if (d.country) parts.push(d.countryName || d.country);
  if (d.year) parts.push(`Năm ${d.year}`);
  if (d.lang && d.lang !== 'all') parts.push(langNameOf(d.lang));
  return parts;
}

async function pageCategories() {
  if (!filterDraft) filterDraft = emptyDraft();
  const d = filterDraft;
  const years = Array.from({ length: 16 }, (_, i) => new Date().getFullYear() - i);
  const chip = (group, value, name, lg = '') =>
    `<button type="button" class="chip ${lg}" data-fgroup="${group}"
      data-fvalue="${esc(value)}" data-fname="${esc(name)}">${esc(name)}</button>`;
  setPage('browse', `
    <div class="page-head"><h1>Danh mục · Lọc phim</h1>
      <span class="muted">Nguồn: ${esc(SOURCES[source].name)}</span></div>
    <p class="muted">Chọn bao nhiêu thành phần cũng được (loại, thể loại, quốc gia,
      năm, ngôn ngữ) rồi bấm <b>Lọc</b> — trang không tự nhảy khi đang chọn.
      Bấm lại chip đã chọn để bỏ mục đó.</p>
    <section class="section"><h2 class="sub-title">Loại phim</h2>
      <div class="chips">${TYPES.map((t) => chip('type', t.slug, t.name, 'chip-lg')).join('')}</div></section>
    <section class="section"><h2 class="sub-title">Thể loại</h2>
      <div class="chips" id="genres"><span class="muted">Đang tải…</span></div></section>
    <section class="section"><h2 class="sub-title">Quốc gia</h2>
      <div class="chips" id="countries"><span class="muted">Đang tải…</span></div></section>
    <section class="section"><h2 class="sub-title">Năm phát hành</h2>
      <div class="chips">${years.map((y) => chip('year', y, String(y))).join('')}</div></section>
    <section class="section"><h2 class="sub-title">Ngôn ngữ</h2>
      <div class="chips">${LANG_FILTERS.filter((f) => f.id !== 'all')
        .map((f) => chip('lang', f.id, f.name, 'chip-lg')).join('')}</div>
      <p class="muted pad">Không chọn ngôn ngữ = tất cả. Phim “Vietsub + Lồng Tiếng” hiện ở cả hai lọc.</p></section>
    <div class="filter-bar" id="filter-bar">
      <div class="filter-summary" id="filter-summary"></div>
      <label class="sort-label">Sắp xếp
        <select id="filter-sort" class="sort-select">
          ${SORT_OPTIONS.map((s) => `<option value="${s.id}">${s.name}</option>`).join('')}
        </select></label>
      <button type="button" class="btn" id="filter-clear">Xóa lọc</button>
      <button type="button" class="btn btn-primary btn-lg" id="filter-apply">🔍 Lọc</button>
    </div>
    <section class="section" id="filter-results" hidden>
      <div class="section-head"><h2 id="filter-results-title">Kết quả lọc</h2>
        <span class="muted" id="filter-count"></span></div>
      <div id="filter-grid" class="grid"></div>
      <div class="load-more-wrap"><button id="filter-more" class="btn" hidden>Tải thêm</button>
        <div id="filter-sentinel" aria-hidden="true"></div></div>
    </section>
    <section class="section settings-box" id="settings">
      <h2 class="sub-title">⚙ Cài đặt · Cập nhật app</h2>
      <p class="muted">Phiên bản hiện tại: <b>KinPhim ${APP_VERSION}</b>.
        App tự kiểm tra bản mới qua GitHub (miễn phí) khi mở app.</p>
      <div class="settings-row">
        <input id="gh-repo" type="text" placeholder="ten-tai-khoan/kinphim"
          value="${esc(getGithubRepo())}" autocomplete="off" spellcheck="false">
        <button type="button" class="btn" id="gh-save">Lưu kho GitHub</button>
        <button type="button" class="btn btn-primary" id="gh-check">Kiểm tra cập nhật</button>
      </div>
      <p class="muted" id="gh-status">${getGithubRepo()
        ? `Đang dùng kho ${esc(getGithubRepo())} (repo public, ai có link cũng tải được app). Muse tự đẩy bản mới lên kho này, bạn không cần làm gì.`
        : 'Chưa nhập kho GitHub.'}</p>
      <div id="gh-update-box"></div>
    </section>`);

  const summaryEl = document.getElementById('filter-summary');
  const sortSel = document.getElementById('filter-sort');
  sortSel.value = d.sort;
  function paintDraft() {
    app.querySelectorAll('[data-fgroup]').forEach((b) => {
      const g = b.dataset.fgroup;
      b.classList.toggle('active', String(d[g] || '') === b.dataset.fvalue);
    });
    const parts = draftSummary(d);
    summaryEl.innerHTML = parts.length
      ? `Đang chọn: ${parts.map((p) => `<span class="chip chip-sm active">${esc(p)}</span>`).join(' ')}`
      : '<span class="muted">Chưa chọn thành phần nào — bấm Lọc sẽ hiện phim mới cập nhật.</span>';
  }
  function bindChips(scope) {
    scope.querySelectorAll('[data-fgroup]').forEach((b) => {
      if (b.dataset.bound) return;
      b.dataset.bound = '1';
      b.addEventListener('click', () => {
        const g = b.dataset.fgroup;
        if (String(d[g] || '') === b.dataset.fvalue) {
          d[g] = g === 'lang' ? 'all' : '';
          if (g === 'genre') d.genreName = '';
          if (g === 'country') d.countryName = '';
        } else {
          d[g] = g === 'year' ? Number(b.dataset.fvalue) : b.dataset.fvalue;
          if (g === 'genre') d.genreName = b.dataset.fname;
          if (g === 'country') d.countryName = b.dataset.fname;
        }
        paintDraft(); // chi doi trang thai chon, khong tai lai/nhay trang
      });
    });
  }
  bindChips(app);
  paintDraft();

  // ---- Ket qua loc: cuon tai them, khong trung, giu dung thu tu ----
  const resultsEl = document.getElementById('filter-results');
  const grid = document.getElementById('filter-grid');
  const countEl = document.getElementById('filter-count');
  const moreBtn = document.getElementById('filter-more');
  let st = null; // {page, hasMore, loading, seen, count, buffer, shown}
  async function loadBatch() {
    if (!st || st.loading) return;
    if (st.buffer) { // sap xep Ten A-Z: hien dan tu bo dem da sap xep
      const slice = st.buffer.slice(st.shown, st.shown + 48);
      st.shown += slice.length;
      grid.insertAdjacentHTML('beforeend', slice.map(cardHtml).join(''));
      st.count = st.shown;
      moreBtn.hidden = st.shown >= st.buffer.length;
      countEl.textContent = `${st.buffer.length} phim · ${SORT_OPTIONS.find((s) => s.id === appliedFilter.sort)?.name || ''}`;
      return;
    }
    if (!st.hasMore) return;
    st.loading = true;
    moreBtn.disabled = true; moreBtn.textContent = 'Đang tải…';
    try {
      const r = await fetchFilteredList(source, appliedFilter, st.page,
        { signal: pageAbort.signal });
      const fresh = r.items.filter((m) => {
        const key = `${m.source}:${m.slug}`;
        if (st.seen.has(key)) return false;
        st.seen.add(key); return true;
      });
      if (st.page === 1 && appliedFilter.sort === 'name') {
        st.buffer = fresh; st.shown = 0;
        grid.innerHTML = '';
        if (!fresh.length) {
          grid.innerHTML = '<p class="muted pad">Không có phim nào khớp tất cả thành phần đã chọn. Bỏ bớt một mục rồi bấm Lọc lại.</p>';
          countEl.textContent = '0 phim';
        }
        st.loading = false;
        loadBatch();
        return;
      }
      if (st.page === 1) grid.innerHTML = '';
      if (!fresh.length && st.page === 1) {
        grid.innerHTML = '<p class="muted pad">Không có phim nào khớp tất cả thành phần đã chọn. Bỏ bớt một mục rồi bấm Lọc lại.</p>';
      } else if (fresh.length) {
        grid.insertAdjacentHTML('beforeend', fresh.map(cardHtml).join(''));
      }
      st.count += fresh.length;
      st.page = r.nextPage;
      st.hasMore = r.hasMore;
      moreBtn.hidden = !r.hasMore;
      countEl.textContent = `${st.count} phim${r.hasMore ? ' — cuộn xuống xem thêm' : ''} · ${SORT_OPTIONS.find((s) => s.id === appliedFilter.sort)?.name || ''}`;
      setUpdated();
    } catch (e) {
      if (e.name === 'AbortError') return;
      if (st.page === 1) { grid.innerHTML = errorBox(`Không lọc được phim (${e.message}).`); countEl.textContent = ''; }
      st.hasMore = false; moreBtn.hidden = true;
    } finally {
      st.loading = false;
      moreBtn.disabled = false; moreBtn.textContent = 'Tải thêm';
      const s = document.getElementById('filter-sentinel');
      if (s && st.hasMore && s.getBoundingClientRect().top < innerHeight + 600) {
        setTimeout(loadBatch, 50);
      }
    }
  }
  moreBtn.addEventListener('click', loadBatch);
  const sentinel = document.getElementById('filter-sentinel');
  const io = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) loadBatch();
  }, { rootMargin: '600px' });
  if (sentinel) io.observe(sentinel);
  cleanup = () => io.disconnect();

  function applyFilter(scroll = true) {
    appliedFilter = { ...d };
    langFilter = d.lang || 'all';
    setLangFilter(langFilter);
    app.querySelectorAll('[data-lang]').forEach((b) =>
      b.classList.toggle('active', b.dataset.lang === langFilter));
    const parts = draftSummary(appliedFilter);
    document.getElementById('filter-results-title').textContent =
      parts.length ? `Kết quả: ${parts.join(' · ')}` : 'Phim mới cập nhật';
    resultsEl.hidden = false;
    grid.innerHTML = '<div class="card skeleton"></div>'.repeat(12);
    countEl.textContent = 'Đang lọc…';
    st = { page: 1, hasMore: true, loading: false, seen: new Set(), count: 0,
      buffer: null, shown: 0 };
    loadBatch();
    if (scroll) resultsEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  document.getElementById('filter-apply').addEventListener('click', () => applyFilter(true));
  document.getElementById('filter-clear').addEventListener('click', () => {
    filterDraft = { ...emptyDraft(), lang: 'all', sort: d.sort };
    Object.assign(d, filterDraft);
    appliedFilter = null;
    resultsEl.hidden = true;
    grid.innerHTML = '';
    paintDraft();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  sortSel.addEventListener('change', () => {
    d.sort = sortSel.value;
    if (appliedFilter) applyFilter(false); // doi sap xep thi xep lai ket qua ngay
  });

  // The loai/quoc gia tai bat dong bo, giu nguyen lua chon dang nhap.
  const [genres, countries] = await Promise.all([
    fetchTaxonomy(source, 'genre', { signal: pageAbort.signal }),
    fetchTaxonomy(source, 'country', { signal: pageAbort.signal })]).catch(() => [[], []]);
  const g = document.getElementById('genres');
  const c = document.getElementById('countries');
  if (g) { g.innerHTML = genres.map((x) => chip('genre', x.slug, x.name)).join(''); bindChips(g); }
  if (c) { c.innerHTML = countries.map((x) => chip('country', x.slug, x.name)).join(''); bindChips(c); }
  paintDraft();
  bindSettings();
  if (appliedFilter) applyFilter(false); // quay lai trang/doi nguon: hien lai ket qua
}

// ---- Cai dat / cap nhat GitHub ----
function bindSettings() {
  const input = document.getElementById('gh-repo');
  const status = document.getElementById('gh-status');
  const box = document.getElementById('gh-update-box');
  if (!input) return;
  document.getElementById('gh-save').addEventListener('click', () => {
    const repo = parseRepo(input.value);
    if (!repo) {
      status.textContent = 'Nhập chưa đúng dạng. Ví dụ: ten-tai-khoan/kinphim';
      return;
    }
    setGithubRepo(repo);
    input.value = repo;
    status.textContent = `Đã lưu kho ${repo}. Bấm “Kiểm tra cập nhật” để thử.`;
  });
  document.getElementById('gh-check').addEventListener('click', async () => {
    const repo = parseRepo(input.value) || getGithubRepo();
    if (!repo) {
      status.textContent = 'Chưa nhập kho GitHub. Nhập dạng ten-tai-khoan/kinphim rồi bấm Lưu.';
      input.focus();
      return;
    }
    setGithubRepo(repo); input.value = repo;
    status.textContent = 'Đang kiểm tra bản mới trên GitHub…';
    box.innerHTML = '';
    try {
      const info = await checkForUpdate(repo);
      if (!info) {
        status.textContent = `Bạn đang dùng bản mới nhất (KinPhim ${APP_VERSION}).`;
        return;
      }
      status.textContent = `Có bản mới KinPhim ${info.version} (bạn đang dùng ${APP_VERSION}).`;
      showUpdateBox(box, info);
    } catch (e) {
      status.textContent = e.message;
    }
  });
}
function showUpdateBox(box, info) {
  box.innerHTML = `<div class="update-box">
    <b>🎉 KinPhim ${esc(info.version)} đã sẵn sàng</b>
    ${info.notes ? `<p class="muted">${esc(info.notes)}</p>` : ''}
    <p class="muted">Cập nhật giữ nguyên shortcut, lịch sử xem và cài đặt. App sẽ tự đóng và mở lại.</p>
    <div class="settings-row">
      <button type="button" class="btn btn-primary" id="gh-apply">⬇ Cập nhật ngay</button>
      <span class="muted" id="gh-progress"></span>
    </div></div>`;
  box.querySelector('#gh-apply').addEventListener('click', (e) =>
    applyUpdate(info, e.target, box.querySelector('#gh-progress')));
}
async function applyUpdate(info, btn, progressEl) {
  if (!window.kinphimDesktop?.applyUpdate) {
    progressEl.textContent = 'Chỉ bản Windows cài đặt mới tự cập nhật được.';
    return;
  }
  btn.disabled = true;
  progressEl.textContent = 'Đang tải bản mới… 0%';
  try {
    await window.kinphimDesktop.applyUpdate(
      { url: info.asset.url, size: info.asset.size, sha256: info.asset.sha256 },
      (pct) => { progressEl.textContent = `Đang tải bản mới… ${pct}%`; });
    progressEl.textContent = 'Tải xong, app sẽ đóng và mở lại với bản mới…';
  } catch (e) {
    btn.disabled = false;
    progressEl.textContent = `Cập nhật lỗi: ${e.message || e}. Bản cũ vẫn dùng bình thường.`;
  }
}
// Kiem tra tu dong khi mo app: khong chan xem phim, chi hien thong bao
// nho co nut Cap nhat ngay / De sau khi that su co ban moi.
async function autoCheckUpdate() {
  const repo = getGithubRepo();
  if (!repo || !window.kinphimDesktop?.applyUpdate) return;
  try {
    const info = await checkForUpdate(repo);
    if (!info) return;
    const bar = document.createElement('div');
    bar.className = 'update-banner';
    bar.innerHTML = `<span>🎉 Có KinPhim ${esc(info.version)} mới (bạn đang dùng ${APP_VERSION})</span>
      <button type="button" class="btn btn-primary btn-sm" data-up-now>Cập nhật ngay</button>
      <button type="button" class="btn btn-ghost btn-sm" data-up-later>Để sau</button>
      <span class="muted" data-up-progress></span>`;
    document.body.appendChild(bar);
    bar.querySelector('[data-up-later]').addEventListener('click', () => bar.remove());
    bar.querySelector('[data-up-now]').addEventListener('click', (e) =>
      applyUpdate(info, e.target, bar.querySelector('[data-up-progress]')));
  } catch { /* mang loi/repo chua san sang: im lang, khong lam phien */ }
}

// ---------------- Tìm kiếm ----------------
function pageSearch(initial = '') {
  setPage('search', `
    <div class="page-head"><h1>Tìm kiếm</h1><span class="muted">Nguồn: ${esc(SOURCES[source].name)}</span></div>
    <form id="search-form" class="search-bar">
      <input id="search-input" type="search" placeholder="Nhập tên phim… (VD: avengers, conan)"
        value="${esc(initial)}" autocomplete="off" enterkeyhint="search">
      <button class="btn btn-primary" type="submit">Tìm</button>
    </form>
    <div id="search-results"></div>`);
  const input = document.getElementById('search-input');
  const results = document.getElementById('search-results');
  let timer = null;
  let searchAbort = null;
  let searchState = null; // {q, page, hasMore, loading, seen}
  async function loadSearchBatch(first) {
    const st = searchState;
    if (!st || st.loading || (!first && !st.hasMore)) return;
    st.loading = true;
    try {
      // Mot me lon ngay: KKPhim sort_lang + limit=48 phia may chu;
      // NguonC tai song song 5 trang roi loc. Khong ra tung phim mot.
      const r = await fetchFiltered('search', st.q, st.page,
        { min: 48, maxPages: 5, signal: searchAbort.signal });
      if (searchState !== st) return; // da go tu khoa moi
      const fresh = r.items.filter((m) => {
        const key = `${m.source}:${m.slug}`;
        if (st.seen.has(key)) return false;
        st.seen.add(key);
        return true;
      });
      st.page = r.nextPage;
      st.hasMore = r.hasMore;
      st.count += fresh.length;
      const grid = document.getElementById('search-grid');
      if (grid && fresh.length) grid.insertAdjacentHTML('beforeend', fresh.map(cardHtml).join(''));
      const note = document.getElementById('search-note');
      if (note) {
        note.textContent = st.count
          ? `${st.count} phim${langFilter === 'all' ? '' : ` · ${langNameOf(langFilter)}`}${st.hasMore ? ' — cuộn xuống để xem thêm' : ''}`
          : '';
      }
      if (first && !st.count) {
        results.innerHTML = `<p class="muted pad">Không tìm thấy phim nào.${langEmptyNote()} Thử đổi nguồn, gõ ngắn hơn hoặc tên gốc tiếng Anh.</p>`;
      }
      setUpdated();
    } catch (e) {
      if (e.name === 'AbortError') return;
      if (first) results.innerHTML = errorBox(`Tìm kiếm lỗi (${e.message}).`);
    } finally {
      st.loading = false;
      const s = document.getElementById('search-sentinel');
      if (s && st.hasMore && searchState === st &&
          s.getBoundingClientRect().top < innerHeight + 600) {
        setTimeout(() => loadSearchBatch(false), 50);
      }
    }
  }
  async function doSearch(q) {
    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    if (!q.trim()) {
      searchState = null;
      results.innerHTML = '<p class="muted pad">Gõ tên phim để tìm.</p>';
      return;
    }
    searchState = { q: q.trim(), page: 1, hasMore: true, loading: false, seen: new Set(), count: 0 };
    results.innerHTML = `<p class="muted pad" id="search-note">Đang tìm…</p>
      <div class="grid" id="search-grid">${'<div class="card skeleton"></div>'.repeat(12)}</div>
      <div id="search-sentinel" aria-hidden="true"></div>`;
    const sentinel = document.getElementById('search-sentinel');
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) loadSearchBatch(false);
    }, { rootMargin: '600px' });
    if (sentinel) io.observe(sentinel);
    cleanup = () => io.disconnect();
    await loadSearchBatch(true);
    document.querySelectorAll('#search-grid .skeleton').forEach((el) => el.remove());
  }
  document.getElementById('search-form').addEventListener('submit', (e) => {
    e.preventDefault(); doSearch(input.value);
  });
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => doSearch(input.value), 400);
  });
  if (initial) doSearch(initial); else input.focus();
}

// ---------------- Chi tiết ----------------
async function pageDetail(src, slug) {
  setPage('browse', '<div class="loading">Đang tải thông tin phim…</div>');
  let data;
  try {
    data = await fetchDetail(src, slug, { signal: pageAbort.signal }); // refetch moi lan mo
  } catch (e) {
    if (e.name === 'AbortError') return;
    app.querySelector('.page').innerHTML = errorBox(`Không tải được phim (${e.message}).`, '#/');
    return;
  }
  const { movie, servers } = data;
  setUpdated();
  updateKnownEpisode(src, slug, movie.episodeCurrent);
  const latest = latestForMovie(src, slug);
  // Dang loc ngon ngu thi uu tien server dung loai do (vd loc Long Tieng
  // -> vao xem la server Long Tieng); khong co thi giu server da xem/0
  // va bao ro trong trang chi tiet.
  const langServerIdx = servers.findIndex((s) => serverMatchesLang(s.name, langFilter));
  let serverIdx = langServerIdx >= 0 ? langServerIdx
    : (latest?.serverIndex && servers[latest.serverIndex] ? latest.serverIndex : 0);
  const langMissing = langFilter !== 'all' && langServerIdx < 0;

  function renderDetail() {
    const fav = isFavorite(src, slug);
    const eps = servers[serverIdx]?.episodes || [];
    app.querySelector('.page').innerHTML = `
    <section class="detail-hero">
      <div class="hero-bg" style="background-image:url('${esc(movie.thumb || movie.poster)}')"></div>
      <div class="hero-shade"></div>
      <div class="detail-head">
        <div class="detail-poster">${posterImg(movie)}</div>
        <div class="detail-info">
          <h1>${esc(movie.name)}</h1>
          <p class="muted">${esc(movie.originName)}</p>
          <div class="meta-chips">
            ${[movie.year, movie.episodeCurrent, movie.quality, movie.lang, movie.time,
               ...movie.categories, ...movie.countries].filter(Boolean)
              .map((x) => `<span class="chip chip-sm">${esc(x)}</span>`).join('')}
          </div>
          <div class="hero-actions">
            ${eps.length ? `<a class="btn btn-primary" href="${watchHref(src, slug,
                serverIdx, serverIdx === (latest?.serverIndex || 0) ? (latest?.epIndex || 0) : 0)}">
              ▶ ${latest && !latest.finished && serverIdx === (latest?.serverIndex || 0)
                ? `Xem tiếp ${esc(latest.epName || '')} (${latest.percent}%)`
                : `Xem ngay${langFilter !== 'all' && !langMissing ? ` · ${langNameOf(langFilter)}` : ''}`}</a>` : ''}
            <button id="fav-btn" class="btn btn-ghost">${fav ? '♥ Đã yêu thích' : '♡ Yêu thích'}</button>
          </div>
          <p class="muted">Nguồn: ${esc(SOURCES[src]?.name || src)}</p>
        </div>
      </div>
    </section>
    ${movie.content ? `<section class="section"><h2 class="sub-title">Nội dung</h2>
      <p class="content-text">${esc(movie.content)}</p></section>` : ''}
    ${(movie.director.length || movie.actor.length) ? `<section class="section">
      ${movie.director.length ? `<p><b>Đạo diễn:</b> ${esc(movie.director.join(', '))}</p>` : ''}
      ${movie.actor.length ? `<p><b>Diễn viên:</b> ${esc(movie.actor.join(', '))}</p>` : ''}
    </section>` : ''}
    <section class="section">
      <h2 class="sub-title">Danh sách tập</h2>
      ${langMissing ? `<p class="lang-missing">⚠ Phim này không có server ${langNameOf(langFilter)} (đang lọc ${langNameOf(langFilter)}).
        Bạn xem server khác bên dưới, hoặc đổi lọc ở thanh Ngôn ngữ phía trên.</p>` : ''}
      ${!langMissing && langFilter !== 'all' ? `<p class="muted pad">Đang ưu tiên server ${langNameOf(langFilter)} theo bộ lọc của bạn — vẫn đổi server tay được.</p>` : ''}
      ${servers.length > 1 ? `<div class="chips">${servers.map((s, i) =>
        `<button class="chip ${i === serverIdx ? 'active' : ''}" data-server="${i}">${esc(s.name)}</button>`).join('')}</div>` : ''}
      ${eps.length ? `<div class="ep-grid">${eps.map((ep, i) => {
          const watched = isEpisodeWatched(src, slug, ep.slug);
          const entry = getHistoryEntry(src, slug, ep.slug);
          return `<a class="ep-btn ${watched ? 'watched' : ''}" href="${watchHref(src, slug, serverIdx, i)}"
            title="${entry ? `Đã xem ${entry.percent}%` : ''}">${watched ? '✓ ' : ''}${esc(ep.name)}</a>`;
        }).join('')}</div>`
        : '<p class="muted">Chưa có tập nào từ nguồn này.</p>'}
    </section>`;
    document.getElementById('fav-btn').addEventListener('click', () => {
      toggleFavorite(movie); renderDetail();
    });
    app.querySelectorAll('[data-server]').forEach((b) =>
      b.addEventListener('click', () => { serverIdx = Number(b.dataset.server); renderDetail(); }));
  }
  renderDetail();
}

// ---------------- Xem phim ----------------
// Chuyen tap/server cua CUNG phim: giu nguyen container #player trong
// DOM, chi thay noi dung ben trong. Loi 1.2.9 user bao: dang toan man
// hinh, chuyen tap la tu thu nho ve cua so. Nguyen nhan: route dung
// lai toan bo DOM (setPage -> app.innerHTML) go phan tu dang fullscreen
// khoi tai lieu -> trinh duyet bat buoc thoat fullscreen. Duong tu
// chuyen tap khi het tap khong co user gesture nen requestFullscreen
// lai bi chan; cach dung la khong pha phan tu dang fullscreen.
async function pageWatch(src, slug, serverIdx, epIdx) {
  const existingPlayer = document.getElementById('player');
  const reusePlayer = !!(existingPlayer && existingPlayer.isConnected &&
    watchMount && watchMount.container === existingPlayer &&
    watchMount.src === src && watchMount.slug === slug);
  if (reusePlayer) {
    if (pageAbort) pageAbort.abort();
    pageAbort = new AbortController();
  } else {
    setPage('browse', '<div class="loading">Đang tải tập phim…</div>');
  }
  let data;
  try {
    data = await fetchDetail(src, slug, { signal: pageAbort.signal }); // tap moi nhat khi mo xem
  } catch (e) {
    if (e.name === 'AbortError') return;
    if (reusePlayer && existingPlayer.isConnected) {
      // Tai tap moi that bai khi dang xem: giu tap cu dang phat (ke ca
      // dang fullscreen), tra hash ve tap cu ma khong kich hoat route.
      history.replaceState(null, '',
        location.pathname + location.search +
        watchHref(src, slug, watchMount.serverIdx, watchMount.epIdx));
      return;
    }
    app.querySelector('.page').innerHTML = errorBox(`Không tải được phim (${e.message}).`, '#/');
    return;
  }
  setUpdated();
  updateKnownEpisode(src, slug, data.movie.episodeCurrent);
  const { movie, servers } = data;
  serverIdx = Math.min(serverIdx, Math.max(0, servers.length - 1));
  const server = servers[serverIdx];
  if (!server) {
    app.querySelector('.page').innerHTML = errorBox('Phim chưa có server/tập nào để xem.', '#/');
    return;
  }
  epIdx = Math.min(epIdx, server.episodes.length - 1);
  const ep = server.episodes[epIdx];
  const entry = getHistoryEntry(src, slug, ep.slug);
  const resumeAt = entry && !entry.finished ? entry.position : 0;

  const headHtml = `
      <button type="button" class="btn btn-ghost btn-sm" data-nav-back title="Quay lại (Alt + ←)">← Quay lại</button>
      <div>
        <h1>${esc(movie.name)}</h1>
        <p class="muted">${esc(server.name)} · ${esc(epLabelOf(ep.name))}${resumeAt > 10 ? ` · Xem tiếp từ ${fmtTime(resumeAt)}` : ''}</p>
      </div>`;
  const actionsHtml = `
      ${epIdx > 0 ? `<a class="btn" href="${watchHref(src, slug, serverIdx, epIdx - 1)}">‹ Tập trước</a>` : ''}
      ${epIdx < server.episodes.length - 1
        ? `<a class="btn" href="${watchHref(src, slug, serverIdx, epIdx + 1)}">Tập tiếp ›</a>` : ''}
      ${ep.embed ? '<button id="force-embed" class="btn btn-ghost" title="Dự phòng cuối: có thể có quảng cáo, không lưu giây chính xác">Trình phát nhúng (dự phòng)</button>' : ''}
      <span class="adfree-note">🛡 Đã bật lọc quảng cáo trong phim</span>
      <button id="fav-btn" class="btn btn-ghost">${isFavorite(src, slug) ? '♥ Đã yêu thích' : '♡ Yêu thích'}</button>`;
  const serverHtml = servers.length > 1 ? `
      <h2 class="sub-title">Server</h2>
      <div class="chips">${servers.map((s, i) =>
        `<a class="chip ${i === serverIdx ? 'active' : ''}" href="${watchHref(src, slug, i, Math.min(epIdx, s.episodes.length - 1))}">${esc(s.name)}</a>`).join('')}</div>
      <p class="muted pad">Chuyển tập ngay trên khung coi bằng nút “☰ Tập” ở góc trên phải.</p>` : '';

  let playerContainer;
  if (reusePlayer && existingPlayer.isConnected) {
    // Giu nguyen node #player (phan tu dang fullscreen neu co): chi
    // cap nhat cac khoi xung quanh va don player cu ben trong no.
    playerContainer = existingPlayer;
    const head = app.querySelector('.watch-head');
    if (head) head.innerHTML = headHtml;
    const actions = app.querySelector('.watch-actions');
    if (actions) actions.innerHTML = actionsHtml;
    let serverSection = app.querySelector('.watch-servers');
    if (serverHtml) {
      if (!serverSection) {
        serverSection = document.createElement('section');
        serverSection.className = 'section watch-servers';
        (actions || playerContainer).after(serverSection);
      }
      serverSection.innerHTML = serverHtml;
    } else if (serverSection) {
      serverSection.remove();
    }
    if (cleanup) { try { cleanup(); } catch { /* bo qua */ } cleanup = null; }
  } else {
    app.querySelector('.page').innerHTML = `
    <div class="watch-head">${headHtml}
    </div>
    <div id="player" class="player"></div>
    <div class="watch-actions">${actionsHtml}
    </div>
    ${serverHtml ? `<section class="section watch-servers">${serverHtml}
    </section>` : ''}`;
    playerContainer = document.getElementById('player');
  }

  // Server khac cua cung phim (cung tap) de player tu thu khi stream chet.
  // Ghi nho server da thu trong phien de khong vong lap chuyen qua lai.
  const triedKey = `kinphim-tried-${src}-${slug}-${epIdx}`;
  let triedServers = [];
  try { triedServers = JSON.parse(sessionStorage.getItem(triedKey) || '[]'); } catch { triedServers = []; }
  const alternatives = servers
    .map((s, i) => ({
      serverIndex: i,
      serverName: s.name,
      episode: s.episodes[Math.min(epIdx, s.episodes.length - 1)]
    }))
    .filter((a) => a.serverIndex !== serverIdx && !triedServers.includes(a.serverIndex));

  const latestEp = server.episodes[server.episodes.length - 1];
  const finishedSeries = /hoàn|full|complete/i.test(movie.episodeCurrent || '');
  const latestInfo = `Tập mới nhất: ${epLabelOf(latestEp?.name)} · ${finishedSeries ? 'Hoàn tất' : 'Đang chiếu'}`;
  const player = mountPlayer(playerContainer, ep, {
    resumeAt,
    title: movie.name,
    epLabel: `${epLabelOf(ep.name)} · ${server.name}`,
    backHref: detailHref({ source: src, slug }),
    latestInfo,
    episodes: server.episodes.map((e, i) => {
      const h = getHistoryEntry(src, slug, e.slug);
      return {
        name: e.name, thumb: movie.thumb || movie.poster,
        current: i === epIdx, isLatest: i === server.episodes.length - 1,
        watched: isEpisodeWatched(src, slug, e.slug),
        percent: h && !h.finished ? h.percent : 0
      };
    }),
    onSelectEpisode: (i) => {
      if (i !== epIdx) location.hash = watchHref(src, slug, serverIdx, i).slice(1);
    },
    nextEpisode: epIdx < server.episodes.length - 1
      ? { label: epLabelOf(server.episodes[epIdx + 1].name) } : null,
    onNextEpisode: () => {
      location.hash = watchHref(src, slug, serverIdx, epIdx + 1).slice(1);
    },
    alternatives,
    onSwitchServer: (nextIdx) => {
      try {
        sessionStorage.setItem(triedKey, JSON.stringify([...triedServers, serverIdx]));
      } catch { /* bo qua */ }
      location.hash = watchHref(src, slug, nextIdx, epIdx).slice(1);
    },
    onPlaying: () => {
      try { sessionStorage.removeItem(triedKey); } catch { /* bo qua */ }
    },
    onProgress: ({ position, duration, embed }) => {
      // Embed khong co giay that: chi ghi nhan da mo, khong ghi de tien do cu.
      if (embed && entry && entry.position > 0) return;
      saveProgress({
        key: historyKey(src, slug, ep.slug), source: src, slug,
        episodeCurrent: movie.episodeCurrent || '',
        epSlug: ep.slug, epName: epLabelOf(ep.name), serverName: server.name,
        serverIndex: serverIdx, epIndex: epIdx,
        title: movie.name, poster: movie.poster, thumb: movie.thumb,
        position, duration
      });
    },
    onEnded: () => {
      if (epIdx < server.episodes.length - 1) {
        location.hash = watchHref(src, slug, serverIdx, epIdx + 1).slice(1);
      }
    }
  });
  watchMount = { src, slug, serverIdx, epIdx, container: playerContainer };
  cleanup = () => {
    player.destroy();
    if (watchMount && watchMount.container === playerContainer) watchMount = null;
  };

  document.getElementById('force-embed')?.addEventListener('click', () => player.forceEmbed());
  document.getElementById('fav-btn').addEventListener('click', (e) => {
    const now = toggleFavorite(movie);
    e.target.textContent = now ? '♥ Đã yêu thích' : '♡ Yêu thích';
  });
}

// ---------------- Lịch sử / Yêu thích ----------------
function pageHistory() {
  const history = getHistory();
  setPage('history', `
    <div class="page-head"><h1>Lịch sử xem</h1>
      ${history.length ? '<button id="clear-history" class="btn btn-danger btn-sm">Xóa hết</button>' : ''}</div>
    ${history.length ? `<div class="history-list">${history.map((h) => `
      <div class="history-item">
        <a class="history-main" href="${watchHref(h.source, h.slug, h.serverIndex || 0, h.epIndex || 0)}">
          <div class="history-thumb">${posterImg(h)}
            <span class="card-progress"><i style="width:${h.percent || 0}%"></i></span></div>
          <div>
            <div class="card-name">${esc(h.title)}</div>
            <div class="card-sub">${esc(h.epName || '')} · ${esc(SOURCES[h.source]?.name || h.source)} ·
              ${h.finished ? 'Đã xem xong' : `Đã xem ${fmtTime(h.position)} / ${fmtTime(h.duration)} (${h.percent || 0}%)`}</div>
            <div class="card-sub">${new Date(h.updated_at).toLocaleString('vi-VN')}</div>
          </div>
        </a>
        <button class="icon-btn" data-del="${esc(h.key)}" title="Xóa mục này">✕</button>
      </div>`).join('')}</div>`
      : '<p class="muted pad">Chưa xem phim nào. Lịch sử và vị trí xem tiếp sẽ hiện ở đây.</p>'}`);
  app.querySelectorAll('[data-del]').forEach((b) =>
    b.addEventListener('click', () => { removeHistory(b.dataset.del); render(); }));
  document.getElementById('clear-history')?.addEventListener('click', () => {
    if (confirm('Xóa toàn bộ lịch sử xem?')) { clearHistory(); render(); }
  });
}

function pageFavorites() {
  const favs = getFavorites();
  setPage('fav', `
    <div class="page-head"><h1>Yêu thích</h1></div>
    ${favs.length ? `<div class="grid">${favs.map((f) => `
      <div class="fav-wrap">${cardHtml(f)}
        <button class="icon-btn fav-remove" data-fav="${esc(f.source)}:${esc(f.slug)}" title="Bỏ yêu thích">✕</button>
      </div>`).join('')}</div>`
      : '<p class="muted pad">Chưa có phim yêu thích. Bấm ♡ ở trang chi tiết để lưu.</p>'}`);
  app.querySelectorAll('[data-fav]').forEach((b) =>
    b.addEventListener('click', () => {
      const [s, ...rest] = b.dataset.fav.split(':');
      removeFavorite(s, rest.join(':')); render();
    }));
  checkNewEpisodes(favs.map((f) => {
    const latest = latestForMovie(f.source, f.slug);
    return { source: f.source, slug: f.slug, known: Math.max(epNumber(f.episodeCurrent), epNumber(latest?.epName)) };
  }));
}

// ---------------- Chống màn hình đen ----------------
// Moi loi render deu hien man hinh cuu ho (Trang chu / Tai lai / Xoa du
// lieu loi) thay vi den man hinh, va ghi log ra file (Electron) de gui
// chan doan. Navigation khong bao gio bi khoa boi player loi.
function logError(kind, err) {
  const msg = `[${new Date().toISOString()}] ${kind}: ${err?.stack || err?.message || err}`;
  try { console.error(msg); } catch { /* bo qua */ }
  try { window.kinphimDesktop?.logError?.(msg); } catch { /* bo qua */ }
}
window.addEventListener('error', (e) => logError('window.error', e.error || e.message));
window.addEventListener('unhandledrejection', (e) => logError('unhandledrejection', e.reason));

function showFatal(err) {
  logError('render', err);
  if (cleanup) { try { cleanup(); } catch { /* bo qua */ } cleanup = null; }
  app.innerHTML = shell('home', `
    <div class="error-box" style="margin:48px auto;max-width:560px">
      <h2>App gặp lỗi hiển thị</h2>
      <p class="muted">Dữ liệu đã lưu có thể bị hỏng. Bạn về Trang chủ, tải lại app,
      hoặc xoá dữ liệu lỗi (chỉ xoá lịch sử/yêu thích trên máy này).</p>
      <p class="muted" style="word-break:break-word">${esc(err?.message || err)}</p>
      <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center">
        <a class="btn btn-primary" href="#/">Về Trang chủ</a>
        <button class="btn" id="fatal-reload">Tải lại app</button>
        <button class="btn btn-danger" id="fatal-clear">Xoá dữ liệu lỗi</button>
      </div>
    </div>`);
  bindShell();
  document.getElementById('fatal-reload')?.addEventListener('click', () => location.reload());
  document.getElementById('fatal-clear')?.addEventListener('click', () => {
    try {
      ['kinphim_history_v1', 'kinphim_favorites_v1', 'kinphim_source_v1']
        .forEach((k) => localStorage.removeItem(k));
    } catch { /* bo qua */ }
    location.hash = '#/';
    location.reload();
  });
}

// ---------------- Router ----------------
function render() {
  try {
    const p = route();
    if (p && typeof p.catch === 'function') p.catch(showFatal);
  } catch (err) {
    showFatal(err);
  }
}
function route() {
  const hash = location.hash.replace(/^#/, '') || '/';
  const parts = hash.split('/').filter(Boolean).map(decodeURIComponent);
  if (parts.length === 0) return pageHome();
  if (parts[0] === 'danh-muc') return pageCategories();
  if (parts[0] === 'danh-sach') return pageList(parts[1] || 'new', parts[2] || '');
  if (parts[0] === 'tim-kiem') {
    const q = parts[1] || preservedSearchQuery || '';
    preservedSearchQuery = null;
    return pageSearch(q);
  }
  if (parts[0] === 'phim' && parts[1] && parts[2]) return pageDetail(parts[1], parts[2]);
  if (parts[0] === 'xem' && parts[1] && parts[2]) {
    return pageWatch(parts[1], parts[2], Number(parts[3] || 0), Number(parts[4] || 0));
  }
  // Link khong co segment nguon (ban KKPhim-only tam thoi): mac dinh KKPhim
  if (parts[0] === 'phim' && parts[1]) return pageDetail('kkphim', parts[1]);
  if (parts[0] === 'xem' && parts[1]) {
    return pageWatch('kkphim', parts[1], Number(parts[2] || 0), Number(parts[3] || 0));
  }
  if (parts[0] === 'lich-su') return pageHistory();
  if (parts[0] === 'yeu-thich') return pageFavorites();
  return pageHome();
}
window.addEventListener('hashchange', onHashChange);
// Mo lai app luon vao trang chu an toan: khong khoi phuc trang player cu
// (hash #/xem/... con sot khi dong app giua chung de gay ket/man hinh den).
if (location.hash.startsWith('#/xem/')) {
  history.replaceState(null, '', location.pathname + location.search + '#/');
}
render();
autoCheckUpdate(); // kiem tra ban moi GitHub khi mo app, khong chan xem phim

// ---- Tu cap nhat phim ----
// Du lieu lay live tu KKPhim/NguonC nen phim/tap moi tu xuat hien, khong can
// cap nhat app. Quay lai app (focus/hien lai) ma du lieu cu hon 3 phut
// thi lam moi; dang mo app thi lam moi dinh ky 12 phut (tru luc dang xem).
function maybeAutoRefresh() {
  if (document.hidden || isWatchPage()) return;
  if (Date.now() - lastRefreshAt > STALE_MS) refreshNow();
}
document.addEventListener('visibilitychange', maybeAutoRefresh);
window.addEventListener('focus', maybeAutoRefresh);
setInterval(() => {
  if (!document.hidden && !isWatchPage()) refreshNow();
}, AUTO_REFRESH_MS);
