// Lop goi API 2 nguon: KKPhim (phimapi.com) va NguonC (phim.nguonc.com/api).
// Ban native goi API tu may cua user (IP nha mang) nen khong vuong
// Cloudflare chan IP may chu cua NguonC nhu ban web/server.
// Tren iOS (Capacitor) dung CapacitorHttp (native) de tranh CORS.
// Tren Electron, main process da them header CORS (xem electron/main.cjs).
// Tren web thuong dung fetch.
//
// Toi uu:
// - Cache theo TTL: danh sach vai phut, the loai/quoc gia 24h, chi tiet ngan.
// - Dedupe: nhieu noi cung goi 1 URL chi ton 1 request.
// - AbortController: nguoi goi huy duoc khi doi tab / go tim kiem tiep.
// - Du lieu luon live tu KKPhim: het TTL la lay moi, phim moi/tap moi
//   tu xuat hien ma khong can cap nhat app.
import { Capacitor, CapacitorHttp } from '@capacitor/core';

export const SOURCES = {
  kkphim: { id: 'kkphim', name: 'KKPhim', base: 'https://phimapi.com' },
  nguonc: { id: 'nguonc', name: 'NguồnC', base: 'https://phim.nguonc.com/api' }
};

export const TYPES = [
  { slug: 'phim-le', name: 'Phim lẻ' },
  { slug: 'phim-bo', name: 'Phim bộ' },
  { slug: 'hoat-hinh', name: 'Hoạt hình' },
  { slug: 'tv-shows', name: 'TV Shows' },
  { slug: 'phim-chieu-rap', name: 'Chiếu rạp' }
];

// Danh sach du phong khi endpoint liet ke loi mang.
export const FALLBACK_GENRES = [
  ['hanh-dong', 'Hành Động'], ['tinh-cam', 'Tình Cảm'], ['hai-huoc', 'Hài Hước'],
  ['co-trang', 'Cổ Trang'], ['tam-ly', 'Tâm Lý'], ['hinh-su', 'Hình Sự'],
  ['chien-tranh', 'Chiến Tranh'], ['the-thao', 'Thể Thao'], ['vo-thuat', 'Võ Thuật'],
  ['vien-tuong', 'Viễn Tưởng'], ['phieu-luu', 'Phiêu Lưu'], ['khoa-hoc', 'Khoa Học'],
  ['kinh-di', 'Kinh Dị'], ['am-nhac', 'Âm Nhạc'], ['than-thoai', 'Thần Thoại'],
  ['tai-lieu', 'Tài Liệu'], ['gia-dinh', 'Gia Đình'], ['chinh-kich', 'Chính Kịch'],
  ['bi-an', 'Bí Ẩn'], ['hoc-duong', 'Học Đường'], ['kinh-dien', 'Kinh Điển']
].map(([slug, name]) => ({ slug, name }));

export const FALLBACK_COUNTRIES = [
  ['viet-nam', 'Việt Nam'], ['han-quoc', 'Hàn Quốc'], ['trung-quoc', 'Trung Quốc'],
  ['nhat-ban', 'Nhật Bản'], ['thai-lan', 'Thái Lan'], ['au-my', 'Âu Mỹ'], ['my', 'Mỹ'],
  ['anh', 'Anh'], ['phap', 'Pháp'], ['duc', 'Đức'], ['an-do', 'Ấn Độ'],
  ['hong-kong', 'Hồng Kông'], ['dai-loan', 'Đài Loan'], ['uc', 'Úc'], ['canada', 'Canada']
].map(([slug, name]) => ({ slug, name }));

const TTL = {
  new: 2 * 60 * 1000,          // phim moi cap nhat: 2 phut
  list: 5 * 60 * 1000,         // danh sach theo loai/the loai/quoc gia/nam
  search: 2 * 60 * 1000,
  taxonomy: 24 * 60 * 60 * 1000,
  detail: 60 * 1000            // chi tiet: mo trang la refetch (force), cache chi chong goi trung
};

const cache = new Map();    // url -> { at, ttl, data }
const inflight = new Map(); // url -> Promise (dedupe)

export function clearApiCache() {
  cache.clear();
}

function abortError() {
  const e = new Error('Đã hủy yêu cầu');
  e.name = 'AbortError';
  return e;
}

async function rawGetJson(url, signal) {
  if (signal?.aborted) throw abortError();
  if (Capacitor.isNativePlatform()) {
    // CapacitorHttp khong ho tro huy giua chung: kiem tra signal truoc/sau,
    // ket qua den muon cua trang cu se bi bo o tang giao dien.
    const res = await CapacitorHttp.get({
      url,
      headers: { Accept: 'application/json' },
      connectTimeout: 15000,
      readTimeout: 20000
    });
    if (signal?.aborted) throw abortError();
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
    return typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
  }
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// GET JSON co cache + dedupe + abort. force=true: bo qua cache (van dedupe).
async function httpGetJson(url, { ttl = TTL.list, signal, force = false } = {}) {
  const hit = cache.get(url);
  if (!force && hit && Date.now() - hit.at < hit.ttl) return hit.data;

  let shared = inflight.get(url);
  if (!shared) {
    shared = rawGetJson(url)
      .then((data) => {
        cache.set(url, { at: Date.now(), ttl, data });
        return data;
      })
      .finally(() => inflight.delete(url));
    inflight.set(url, shared);
  }
  if (!signal) return shared;
  if (signal.aborted) throw abortError();
  // Huy chi ap dung cho nguoi goi nay; request dung chung van chay cho noi khac.
  return Promise.race([
    shared,
    new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(abortError()), { once: true }))
  ]);
}

// Tai text (playlist m3u8) bang cung duong native nhu API de tranh CORS.
export async function httpGetText(url) {
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.get({
      url,
      headers: { Accept: 'application/vnd.apple.mpegurl, text/plain, */*' },
      connectTimeout: 15000,
      readTimeout: 20000
    });
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
    return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function fixImage(url, source) {
  if (!url || typeof url !== 'string') return '';
  if (/^https?:\/\//i.test(url)) return url;
  const clean = url.replace(/^\/+/, '');
  return source === 'nguonc'
    ? `https://phim.nguonc.com/${clean}`
    : `https://phimimg.com/${clean}`;
}

function namesOf(list) {
  if (!Array.isArray(list)) return [];
  return list.map((x) => (typeof x === 'string' ? x : x?.name)).filter(Boolean);
}
function slugsOf(list) {
  if (!Array.isArray(list)) return [];
  return list.map((x) => (typeof x === 'string' ? slugify(x) : (x?.slug || slugify(x?.name))))
    .filter(Boolean);
}
// NguonC tra category dang object nhom: {1:{group:{name:'The loai'},
// list:[{id,name}]}, 2:{group:{name:'Quoc gia'},list:[...]}} (chi tiet),
// danh sach co the la mang thuong. Boc ca hai dang, tach the loai/quoc gia
// theo ten nhom de loc ket hop phia client khong loai oan.
function taxonomyOf(raw) {
  const genres = [], countries = [];
  const push = (arr, list) => { for (const n of namesOf(list)) if (!arr.includes(n)) arr.push(n); };
  push(genres, raw.category || raw.categories || raw.genres);
  push(countries, raw.country || raw.countries);
  const cat = raw.category;
  if (cat && typeof cat === 'object' && !Array.isArray(cat)) {
    for (const group of Object.values(cat)) {
      const gname = slugify(group?.group?.name || '');
      if (/quoc-gia|country/.test(gname)) push(countries, group?.list);
      else if (/the-loai|genre|danh-muc/.test(gname)) push(genres, group?.list);
    }
  }
  return { genres, countries };
}
export function slugify(s) {
  return String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export function normalizeItem(raw, source = 'kkphim') {
  if (!raw || typeof raw !== 'object') return null;
  const slug = raw.slug || raw._id || '';
  if (!slug) return null;
  const tax = taxonomyOf(raw);
  return {
    source,
    slug,
    name: raw.name || raw.title || 'Chưa có tên',
    originName: raw.origin_name || raw.original_name || '',
    poster: fixImage(raw.poster_url || raw.poster || raw.thumb_url || raw.thumb || raw.image, source),
    thumb: fixImage(raw.thumb_url || raw.thumb || raw.poster_url || raw.poster || raw.image, source),
    year: raw.year || '',
    episodeCurrent: raw.episode_current || raw.episodeCurrent || raw.current_episode || '',
    quality: raw.quality || '',
    lang: raw.lang || raw.language || '',
    time: raw.time || raw.duration || '',
    categories: tax.genres,
    countries: tax.countries,
    categorySlugs: [...new Set([...slugsOf(raw.category), ...tax.genres.map(slugify)])],
    countrySlugs: [...new Set([...slugsOf(raw.country), ...tax.countries.map(slugify)])],
    type: raw.type || '',
    chieurap: !!raw.chieurap,
    modified: raw.modified?.time || raw.modified || raw.updated_at || raw.created?.time || ''
  };
}

function extractItems(json) {
  const candidates = [
    json?.items, json?.data?.items, json?.data, json?.films, json?.movies,
    json?.result?.items, json?.result, json?.list
  ];
  for (const c of candidates) if (Array.isArray(c)) return c;
  return [];
}

function extractPagination(json, page, itemCount) {
  const p = json?.pagination || json?.data?.params?.pagination || json?.paginate ||
    json?.data?.pagination || json?.meta?.pagination || {};
  const totalPages = Number(p.totalPages || p.total_pages || p.last_page || p.totalPage || 0);
  return {
    page: Number(p.currentPage || p.current_page || page),
    totalPages: totalPages || (itemCount >= 20 ? page + 1 : page),
    hasMore: totalPages ? page < totalPages : itemCount >= 20
  };
}

// ---- Endpoint builders -------------------------------------------------
// kind: 'new' | 'type' | 'genre' | 'country' | 'year' | 'search'
// KKPhim loc ngon ngu phia may chu bang sort_lang (kiem chung live
// 2026-12-27: danh-sach/the-loai/quoc-gia/nam-phat-hanh/tim-kiem va
// danh-sach/phim-moi-cap-nhat dang v1 deu ho tro, limit=48 ok).
// Endpoint cu /danh-sach/phim-moi-cap-nhat khong co truong lang nen
// loc client khong an -> hero giong nhau o ca 3 loc (loi 1.2.4).
function buildUrl(source, kind, value, page, { lang = 'all', limit = 24 } = {}) {
  const q = encodeURIComponent(value || '');
  if (source === 'nguonc') {
    const b = SOURCES.nguonc.base;
    switch (kind) {
      case 'new': return `${b}/films/phim-moi-cap-nhat?page=${page}`;
      case 'type': return `${b}/films/danh-sach/${q}?page=${page}`;
      case 'genre': return `${b}/films/the-loai/${q}?page=${page}`;
      case 'country': return `${b}/films/quoc-gia/${q}?page=${page}`;
      case 'year': return `${b}/films/nam-phat-hanh/${q}?page=${page}`;
      case 'search': return `${b}/films/search?keyword=${q}&page=${page}`;
    }
  }
  const b = SOURCES.kkphim.base;
  const langQ = lang && lang !== 'all' ? `&sort_lang=${encodeURIComponent(lang)}` : '';
  const tail = `?page=${page}&limit=${limit}${langQ}`;
  switch (kind) {
    case 'new': return `${b}/v1/api/danh-sach/phim-moi-cap-nhat${tail}`;
    case 'type': return `${b}/v1/api/danh-sach/${q}${tail}`;
    case 'genre': return `${b}/v1/api/the-loai/${q}${tail}`;
    case 'country': return `${b}/v1/api/quoc-gia/${q}${tail}`;
    case 'year': return `${b}/v1/api/nam-phat-hanh/${q}${tail}`;
    case 'search': return `${b}/v1/api/tim-kiem?keyword=${q}&page=${page}&limit=${limit}${langQ}`;
    default: throw new Error('Loại danh sách không hợp lệ');
  }
}

export async function fetchList(source, kind, value = '', page = 1, opts = {}) {
  const ttl = kind === 'new' ? TTL.new : kind === 'search' ? TTL.search : TTL.list;
  const { lang, limit, ...rest } = opts;
  const json = await httpGetJson(buildUrl(source, kind, value, page, { lang, limit }),
    { ttl, ...rest });
  const items = extractItems(json).map((r) => normalizeItem(r, source)).filter(Boolean);
  return { items, fetchedAt: Date.now(), ...extractPagination(json, page, items.length) };
}

export async function fetchTaxonomy(source, kind, opts = {}) {
  // kind: 'genre' | 'country'. NguonC khong co endpoint liet ke trong tai lieu.
  if (source === 'nguonc') {
    return kind === 'genre' ? FALLBACK_GENRES : FALLBACK_COUNTRIES;
  }
  try {
    const path = kind === 'genre' ? 'the-loai' : 'quoc-gia';
    const json = await httpGetJson(`${SOURCES.kkphim.base}/v1/api/${path}`,
      { ttl: TTL.taxonomy, ...opts });
    const arr = extractItems(json).length ? extractItems(json)
      : (Array.isArray(json?.data) ? json.data : []);
    const list = arr
      .map((x) => ({ slug: x.slug, name: x.name }))
      .filter((x) => x.slug && x.name);
    if (list.length) return list;
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    /* dung danh sach du phong ben duoi */
  }
  return kind === 'genre' ? FALLBACK_GENRES : FALLBACK_COUNTRIES;
}

function normalizeEpisode(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    name: String(raw.name ?? raw.episode ?? 'Full'),
    slug: String(raw.slug ?? raw.name ?? 'full'),
    embed: raw.link_embed || raw.embed || raw.linkEmbed || raw.iframe || '',
    m3u8: raw.link_m3u8 || raw.m3u8 || raw.linkM3u8 || raw.hls || ''
  };
}

// Chi tiet phim: mac dinh refetch moi lan mo (force) de tap moi hien ngay,
// van dedupe neu nhieu noi goi cung luc. Truyen {force:false} khi chi
// kiem tra tap moi o nen (dung cache 1 phut).
export async function fetchDetail(source, slug, opts = {}) {
  const url = source === 'nguonc'
    ? `${SOURCES.nguonc.base}/film/${encodeURIComponent(slug)}`
    : `${SOURCES.kkphim.base}/phim/${encodeURIComponent(slug)}`;
  const json = await httpGetJson(url, { ttl: TTL.detail, force: true, ...opts });
  const movieRaw = json?.movie || json?.film || json?.data?.movie || json?.data?.film ||
    json?.data || json;
  if (!movieRaw || typeof movieRaw !== 'object' || !(movieRaw.name || movieRaw.slug)) {
    throw new Error('API không trả về thông tin phim');
  }
  const item = normalizeItem({ ...movieRaw, slug: movieRaw.slug || slug }, source);
  const movie = {
    ...item,
    content: (movieRaw.content || movieRaw.description || movieRaw.plot || '')
      .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
    actor: namesOf(movieRaw.actor || movieRaw.actors || movieRaw.cast),
    director: namesOf(movieRaw.director || movieRaw.directors),
    episodeTotal: movieRaw.episode_total || movieRaw.total_episodes || '',
    status: movieRaw.status || '',
    trailer: movieRaw.trailer_url || movieRaw.trailer || ''
  };
  const serversRaw = json?.episodes || movieRaw.episodes || json?.data?.episodes || [];
  const servers = (Array.isArray(serversRaw) ? serversRaw : [])
    .map((s) => ({
      name: s.server_name || s.name || 'Server',
      episodes: (s.server_data || s.data || s.items || s.episodes || [])
        .map(normalizeEpisode).filter(Boolean)
    }))
    .filter((s) => s.episodes.length);
  return { movie, servers, fetchedAt: Date.now() };
}

// ---- Loc ngon ngu: Vietsub / Thuyet Minh / Long Tieng ----
// KKPhim: item.lang dang "Vietsub", "Vietsub + Thuyet Minh",
// "Vietsub + Long Tieng"; server_name cung ten do (co the kem hau to).
// NguonC: doc language/server name tuong tu neu co.
export const LANG_FILTERS = [
  { id: 'all', name: 'Tất cả' },
  { id: 'vietsub', name: 'Vietsub' },
  { id: 'thuyet-minh', name: 'Thuyết Minh' },
  { id: 'long-tieng', name: 'Lồng Tiếng' }
];
const stripAccents = (s) => String(s ?? '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D')
  .toLowerCase();
// Tra ve mang loai ngon ngu co trong chuoi, vd "Vietsub + Long Tieng"
// -> ['vietsub','long-tieng'] (phim combo hien o ca hai loc).
export function langKindsOf(text) {
  const t = stripAccents(text);
  const kinds = [];
  if (/vietsub|viet\s*sub|phu\s*de/.test(t)) kinds.push('vietsub');
  if (/thuyet\s*minh/.test(t)) kinds.push('thuyet-minh');
  if (/long\s*tieng/.test(t)) kinds.push('long-tieng');
  return kinds;
}
export const langNameOf = (id) => LANG_FILTERS.find((f) => f.id === id)?.name || id;
// Phim khong co du lieu ngon ngu (mot so item NguonC) thi KHONG loai oan:
// van hien o moi loc, the phim khong co nhan ngon ngu.
export function matchesLangFilter(item, filter) {
  if (!filter || filter === 'all') return true;
  const kinds = langKindsOf(item?.lang);
  return kinds.length === 0 || kinds.includes(filter);
}
export function serverMatchesLang(serverName, filter) {
  if (!filter || filter === 'all') return false;
  return langKindsOf(serverName).includes(filter);
}

// ---- Loc ket hop nhieu thanh phan (1.3.4) ----
// filters: {type, genre, country, year, lang, sort}
// sort: 'modified' (moi cap nhat) | 'year' (nam moi nhat) | 'name' (A-Z)
// KKPhim kiem chung live 2026-12-31: danh-sach/{loai}?category=&country=
// &year=&sort_lang= ket hop AND phia may chu dung (vd phim-bo + hanh-dong
// + han-quoc + 2024 + long-tieng tra dung 2 phim khop ca 5 dieu kien);
// the-loai/{slug}?country=&year=&sort_lang= cung dung. sort_field=
// modified.time/year + sort_type=desc dung; sort_field=name KHONG ra
// thu tu chu cai -> ten A-Z sap xep client tren me lon.
// NguonC: khong co param ket hop -> chon endpoint chon loc nhat
// (loai > the loai > quoc gia > nam) roi loc AND phia client tren cac
// trang tai song song, dung category/country/year/lang cua tung phim.
export const SORT_OPTIONS = [
  { id: 'modified', name: 'Mới cập nhật' },
  { id: 'year', name: 'Năm mới nhất' },
  { id: 'name', name: 'Tên A-Z' }
];
export function sortItems(items, sort) {
  const arr = [...items];
  if (sort === 'year') {
    arr.sort((a, b) => (Number(b.year) || 0) - (Number(a.year) || 0) ||
      String(b.modified).localeCompare(String(a.modified)));
  } else if (sort === 'name') {
    arr.sort((a, b) => String(a.name).localeCompare(String(b.name), 'vi',
      { sensitivity: 'base' }));
  } else {
    arr.sort((a, b) => String(b.modified).localeCompare(String(a.modified)));
  }
  return arr;
}
// Kiem tra phim khop cac dieu kien client (bo qua dieu kien da loc o
// endpoint server: skip). Thieu du lieu o mot truong thi khong loai oan
// tru nam (nam luon co) — rieng the loai/quoc gia: item co du lieu ma
// khong chua slug da chon thi loai.
export function matchesFilters(item, f, skip = {}) {
  if (!skip.genre && f.genre && item.categorySlugs?.length &&
      !item.categorySlugs.includes(f.genre)) return false;
  if (!skip.country && f.country && item.countrySlugs?.length &&
      !item.countrySlugs.includes(f.country)) return false;
  if (!skip.year && f.year && Number(item.year) !== Number(f.year)) return false;
  if (!skip.lang && f.lang && f.lang !== 'all' && !matchesLangFilter(item, f.lang)) return false;
  if (!skip.type && f.type) {
    const ep = String(item.episodeCurrent || '');
    if (f.type === 'phim-le' && item.type && item.type !== 'single') return false;
    if (f.type === 'phim-bo' && item.type && item.type !== 'series' && item.type !== 'tvshows') return false;
    if (f.type === 'hoat-hinh' && item.categorySlugs?.length &&
        !item.categorySlugs.includes('hoat-hinh')) return false;
    if (f.type === 'phim-chieu-rap' && item.type && !item.chieurap &&
        item.categorySlugs?.length && !item.categorySlugs.includes('phim-chieu-rap')) return false;
    if (!item.type && f.type === 'phim-bo' && /^full$/i.test(ep.trim())) return false;
    if (!item.type && f.type === 'phim-le' && /tập\s*\d+\s*\/\s*\d+/i.test(ep)) return false;
  }
  return true;
}

function kkFilterUrl(f, page, limit) {
  const b = SOURCES.kkphim.base;
  let path;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (f.type) {
    path = `/v1/api/danh-sach/${encodeURIComponent(f.type)}`;
    if (f.genre) params.set('category', f.genre);
  } else if (f.genre) {
    path = `/v1/api/the-loai/${encodeURIComponent(f.genre)}`;
  } else if (f.country) {
    path = `/v1/api/quoc-gia/${encodeURIComponent(f.country)}`;
  } else if (f.year) {
    path = `/v1/api/nam-phat-hanh/${encodeURIComponent(f.year)}`;
  } else {
    path = '/v1/api/danh-sach/phim-moi-cap-nhat';
  }
  if (f.country && !path.includes('/quoc-gia/')) params.set('country', f.country);
  if (f.year && !path.includes('/nam-phat-hanh/')) params.set('year', String(f.year));
  if (f.lang && f.lang !== 'all') params.set('sort_lang', f.lang);
  if (f.sort === 'year') { params.set('sort_field', 'year'); params.set('sort_type', 'desc'); }
  else { params.set('sort_field', 'modified.time'); params.set('sort_type', 'desc'); }
  return `${b}${path}?${params.toString()}`;
}

// Tra ve {items, hasMore, nextPage, totalItems?}. Voi sort=name: tai me
// lon (KKPhim toi 8 trang x48, NguonC toi 20 trang x10) roi sap xep A-Z
// toan bo me, hasMore=false, giao dien hien dan tu bo dem.
export async function fetchFilteredList(source, f, page = 1, opts = {}) {
  const { signal } = opts;
  if (source === 'kkphim') {
    if (f.sort === 'name' && page === 1) {
      const pages = Array.from({ length: 8 }, (_, i) => i + 1);
      const results = await Promise.allSettled(pages.map((p) =>
        httpGetJson(kkFilterUrl(f, p, 48), { ttl: TTL.list, signal })));
      const seen = new Set(); const items = [];
      let total = 0;
      for (const r of results) {
        if (r.status !== 'fulfilled') continue;
        total = extractPagination(r.value, 1, 0).totalPages;
        for (const raw of extractItems(r.value)) {
          const m = normalizeItem(raw, source);
          if (m && !seen.has(m.slug) && matchesFilters(m, f)) { seen.add(m.slug); items.push(m); }
        }
      }
      if (!items.length && results.every((r) => r.status !== 'fulfilled')) {
        throw new Error('Không tải được danh sách lọc');
      }
      return { items: sortItems(items, 'name'), hasMore: false, nextPage: 2,
        capped: total > 8 };
    }
    const json = await httpGetJson(kkFilterUrl(f, page, 48), { ttl: TTL.list, signal });
    const items = extractItems(json).map((r) => normalizeItem(r, source)).filter(Boolean)
      .filter((m) => matchesFilters(m, f));
    const pg = extractPagination(json, page, items.length);
    return { items: sortItems(items, f.sort), hasMore: pg.hasMore, nextPage: page + 1 };
  }
  // NguonC
  const kind = f.type ? 'type' : f.genre ? 'genre' : f.country ? 'country'
    : f.year ? 'year' : 'new';
  const value = f.type || f.genre || f.country || f.year || '';
  const skip = { [kind === 'type' ? 'type' : kind]: true };
  const batchPages = f.sort === 'name' ? 20 : 6;
  const seen = new Set(); const items = [];
  let p = page; let hasMore = true; let rounds = 0;
  while (hasMore && items.length < 48 && rounds < 4) {
    rounds += 1;
    const pages = Array.from({ length: batchPages }, (_, i) => p + i);
    const results = await Promise.allSettled(pages.map((pg) =>
      fetchList(source, kind, value, pg, { signal })));
    let got = 0; hasMore = false;
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      got += r.value.items.length;
      if (r.value.hasMore) hasMore = true;
      for (const m of r.value.items) {
        if (seen.has(m.slug)) continue;
        seen.add(m.slug);
        if (matchesFilters(m, f, skip)) items.push(m);
      }
    }
    p += batchPages;
    if (!got) { hasMore = false; break; }
    if (f.sort === 'name') break; // mot me lon roi sap xep A-Z
  }
  return { items: sortItems(items, f.sort), hasMore: f.sort === 'name' ? false : hasMore,
    nextPage: p };
}
