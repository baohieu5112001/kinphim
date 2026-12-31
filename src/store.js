// Luu lich su xem / resume / yeu thich bang localStorage.
// Tren iOS WKWebView va Electron, localStorage ben vung theo app.
// Khoa lich su: nguon (kkphim/nguonc) + slug phim + slug tap.
const HISTORY_KEY = 'kinphim_history_v1';
const FAVORITES_KEY = 'kinphim_favorites_v1';
const SOURCE_KEY = 'kinphim_source_v1';

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}
function write(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* het dung luong: bo qua */ }
}

export function getSource() {
  const s = read(SOURCE_KEY, 'kkphim');
  return s === 'nguonc' ? 'nguonc' : 'kkphim';
}
export function setSource(s) { write(SOURCE_KEY, s); }

// ---- Tu dong bo qua quang cao (mac dinh bat) ----
const AUTOSKIP_KEY = 'kinphim_autoskip_ads_v1';
export function getAutoSkipAds() { return read(AUTOSKIP_KEY, true) !== false; }
export function setAutoSkipAds(on) { write(AUTOSKIP_KEY, !!on); }

// ---- Am luong: giu nguyen muc user da chinh qua chuyen tap/mo lai app ----
// (loi 1.2.1: player moi tao lai video volume=1.0 nen chuyen tap la to lai)
const VOLUME_KEY = 'kinphim_volume_v1';
export function getVolumeSetting() {
  const v = read(VOLUME_KEY, null);
  const volume = v && Number.isFinite(Number(v.volume))
    ? Math.min(1, Math.max(0, Number(v.volume))) : 1;
  return { volume, muted: !!(v && v.muted) || volume === 0 };
}
export function setVolumeSetting(volume, muted) {
  const v = Math.min(1, Math.max(0, Number(volume) || 0));
  write(VOLUME_KEY, { volume: v, muted: !!muted || v === 0 });
}

// ---- Lich su / resume ----
export function historyKey(source, slug, epSlug) {
  return `${source}:${slug}:${epSlug}`;
}
// Chuan hoa + loc du lieu lich su: ban cu/du lieu hong thieu truong
// (vd chi co title, khong co name) khong duoc lam crash trang chu.
// Muc nao khong cuu duoc (thieu slug/source) thi bo, phan con lai giu nguyen.
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
function sanitizeHistory(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const h of list) {
    if (!h || typeof h !== 'object') continue;
    const slug = str(h.slug);
    const source = h.source === 'nguonc' ? 'nguonc' : 'kkphim';
    if (!slug) continue;
    const title = str(h.title || h.name || slug);
    const duration = Math.max(0, num(h.duration));
    const position = Math.max(0, num(h.position));
    const percent = duration > 0
      ? Math.min(100, Math.round((position / duration) * 100))
      : Math.min(100, Math.max(0, num(h.percent)));
    out.push({
      ...h, source, slug, title, name: title,
      key: str(h.key) || historyKey(source, slug, str(h.epSlug)),
      epSlug: str(h.epSlug), epName: str(h.epName),
      episodeCurrent: str(h.episodeCurrent), serverName: str(h.serverName),
      serverIndex: Math.max(0, Math.floor(num(h.serverIndex))),
      epIndex: Math.max(0, Math.floor(num(h.epIndex))),
      poster: str(h.poster), thumb: str(h.thumb),
      position, duration, percent,
      finished: h.finished === true || percent >= 95,
      updated_at: num(h.updated_at)
    });
  }
  return out;
}
function readHistoryAll() {
  return sanitizeHistory(read(HISTORY_KEY, []));
}
export function getHistory() {
  return readHistoryAll().sort((a, b) => b.updated_at - a.updated_at);
}
export function getHistoryEntry(source, slug, epSlug) {
  return getHistory().find((h) => h.key === historyKey(source, slug, epSlug)) || null;
}
export function latestForMovie(source, slug) {
  return getHistory().find((h) => h.source === source && h.slug === slug) || null;
}
export function saveProgress(entry) {
  const list = readHistoryAll().filter((h) => h.key !== entry.key);
  const duration = Number(entry.duration) || 0;
  const position = Number(entry.position) || 0;
  const percent = duration > 0 ? Math.min(100, Math.round((position / duration) * 100)) : 0;
  list.unshift({
    ...entry, position, duration, percent,
    finished: percent >= 95,
    updated_at: Date.now()
  });
  write(HISTORY_KEY, list.slice(0, 300));
}
export function removeHistory(key) {
  write(HISTORY_KEY, readHistoryAll().filter((h) => h.key !== key));
}
export function clearHistory() { write(HISTORY_KEY, []); }
export function isEpisodeWatched(source, slug, epSlug) {
  const h = getHistoryEntry(source, slug, epSlug);
  return !!h && (h.finished || h.percent >= 90 || h.position > 60);
}

// ---- Yeu thich ----
function readFavoritesAll() {
  const list = read(FAVORITES_KEY, []);
  if (!Array.isArray(list)) return [];
  return list.filter((f) => f && typeof f === 'object' && str(f.slug)).map((f) => ({
    ...f,
    source: f.source === 'nguonc' ? 'nguonc' : 'kkphim',
    slug: str(f.slug), name: str(f.name || f.title || f.slug),
    originName: str(f.originName), poster: str(f.poster), thumb: str(f.thumb),
    year: f.year ?? '', episodeCurrent: str(f.episodeCurrent),
    quality: str(f.quality), lang: str(f.lang)
  }));
}
export function getFavorites() {
  return readFavoritesAll();
}
export function isFavorite(source, slug) {
  return getFavorites().some((f) => f.source === source && f.slug === slug);
}
export function toggleFavorite(movie) {
  const list = readFavoritesAll();
  const idx = list.findIndex((f) => f.source === movie.source && f.slug === movie.slug);
  if (idx >= 0) list.splice(idx, 1);
  else list.unshift({
    source: movie.source, slug: movie.slug, name: movie.name,
    originName: movie.originName || '', poster: movie.poster, thumb: movie.thumb,
    year: movie.year, episodeCurrent: movie.episodeCurrent || '',
    quality: movie.quality || '', lang: movie.lang || '', added_at: Date.now()
  });
  write(FAVORITES_KEY, list.slice(0, 300));
  return idx < 0;
}
export function removeFavorite(source, slug) {
  write(FAVORITES_KEY,
    readFavoritesAll().filter((f) => !(f.source === source && f.slug === slug)));
}

// Cap nhat "tap moi nhat da biet" cho phim trong lich su/yeu thich sau khi
// kiem tra API o nen, de badge "Tap moi" khong hien lai oai sau khi da xem.
export function updateKnownEpisode(source, slug, episodeCurrent) {
  if (!slug || !episodeCurrent) return;
  const history = readHistoryAll();
  let changed = false;
  for (const h of history) {
    if (h.source === source && h.slug === slug && h.episodeCurrent !== episodeCurrent) {
      h.episodeCurrent = episodeCurrent; changed = true;
    }
  }
  if (changed) write(HISTORY_KEY, history);
  const favs = readFavoritesAll();
  changed = false;
  for (const f of favs) {
    if (f.source === source && f.slug === slug && f.episodeCurrent !== episodeCurrent) {
      f.episodeCurrent = episodeCurrent; changed = true;
    }
  }
  if (changed) write(FAVORITES_KEY, favs);
}

// ---- Loc ngon ngu (nho lua chon) ----
const LANG_KEY = 'kinphim_lang_v1';
export function getLangFilter() {
  const v = read(LANG_KEY, 'all');
  return ['vietsub', 'thuyet-minh', 'long-tieng'].includes(v) ? v : 'all';
}
export function setLangFilter(v) { write(LANG_KEY, v); }
