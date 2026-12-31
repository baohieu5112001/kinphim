// Loc quang cao chen trong HLS playlist (KKPhim / NguonC).
//
// Bang chung da check that tren stream KKPhim (Vermiglio): quang cao la cac
// segment chen giua #EXT-X-DISCONTINUITY, URL chua "convertv9/" (~phut 3,
// ~25s) hoac "/v9/<hash>/segment_*.ts" (~phut 15-16, ~35s, kem
// #EXT-X-KEY:METHOD=NONE). Segment phim chinh la file .ts ten ngau nhien
// trong cung thu muc voi playlist, khong co discontinuity.
//
// Cach loc (chi o phia client, khong sua stream goc):
//  1. Loai segment co URL chua "/v9/" hoac "convertv9/".
//  2. Loai "block" ngan (<=90s) nam giua 2 discontinuity ma thu muc chua
//     segment khac voi thu muc cua da so segment phim.
//  3. Go discontinuity/key/map thua, tuyet doi hoa URL segment + key/map.
// Neu fetch/parse that bai: player phat playlist goc va tu dong tua qua
// cac khoang quang cao da tinh duoc (neu co), kem nut "Bo qua quang cao".

// Mau URL quang cao da biet. convertv9 co the la thu muc (convertv9/ad.ts)
// HOAC ten file cung thu muc phim (convertv9_9f2a.ts) - ban 1.2.6 chi bat
// dang thu muc nen quang cao ~phut 3 lot, chi ~phut 15 (/v9/) bi skip.
const AD_URL_PATTERNS = [/convertv9/i, /(^|\/)v9([\/_-]|$)/i];
const MAX_AD_BLOCK_SECONDS = 90;
const MAX_AD_RUN_SECONDS = 120;
// Chi bo quang cao quanh phut 15 (12-20 phut theo timeline goc).
// Quang cao ~phut 3 va pre/post-roll GIU NGUYEN phat binh thuong:
// cat doan dau phim gay dung hinh o diem noi (2:51, Tap 06 "Nang
// khieu") nen user chot chi bo doan 15 phut (2026-12-28).
const AD_REMOVE_START_MIN = 12 * 60;
const AD_REMOVE_START_MAX = 20 * 60;

function absolutize(uri, baseUrl) {
  try { return new URL(uri, baseUrl).href; } catch { return uri; }
}

function dirOf(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname.replace(/[^/]*$/, '');
  } catch {
    return String(url).replace(/[^/]*$/, '');
  }
}

function rewriteTagUri(tag, baseUrl) {
  return tag.replace(/URI="([^"]+)"/i, (_m, uri) => `URI="${absolutize(uri, baseUrl)}"`);
}

// Phan tich media playlist thanh header + danh sach segment.
// Moi segment: { duration, uri (tuyet doi), discontinuityBefore, key, map, extraTags }
export function parseMediaPlaylist(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  const header = [];
  const segments = [];
  let pendingTags = [];
  let duration = 0;
  let discontinuityBefore = false;
  let currentKey = null;
  let currentMap = null;
  let seenSegment = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith('#')) {
      segments.push({
        duration,
        uri: absolutize(line, baseUrl),
        discontinuityBefore,
        key: currentKey,
        map: currentMap,
        extraTags: pendingTags
      });
      seenSegment = true;
      pendingTags = [];
      duration = 0;
      discontinuityBefore = false;
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      duration = parseFloat(line.slice('#EXTINF:'.length)) || 0;
      pendingTags.push(line);
    } else if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      discontinuityBefore = true;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      // METHOD=NONE = khong ma hoa; chuan hoa ve null de khong phat key thua
      // sau khi block quang cao (co key NONE) bi xoa.
      currentKey = /METHOD=NONE/i.test(line) ? null : rewriteTagUri(line, baseUrl);
    } else if (line.startsWith('#EXT-X-MAP:')) {
      currentMap = rewriteTagUri(line, baseUrl);
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      // bo qua, se them lai o cuoi khi dung playlist sach
    } else if (!seenSegment && !pendingTags.length) {
      // Header: giu cac tag an toan, bo MEDIA-SEQUENCE (playlist da loc
      // bat dau lai tu segment dau tien con lai) va DISCONTINUITY-SEQUENCE
      // (so luong discontinuity thay doi sau khi loc, de lai se lech).
      if (!line.startsWith('#EXT-X-MEDIA-SEQUENCE') &&
          !line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE') &&
          !line.startsWith('#EXT-X-PROGRAM-DATE-TIME')) header.push(line);
    } else if (line.startsWith('#EXT-X-BYTERANGE')) {
      pendingTags.push(line);
    }
    // Bo EXT-X-PROGRAM-DATE-TIME: sau khi cat quang cao, moc gio tuyet
    // doi nhay coc dung doan da cat, hls.js tinh timeline theo PDT se
    // tao lo hong buffer va dung hinh dung diem noi (loi dung o 2:51
    // sat moc quang cao phut 3, ban 1.3.0).
    // Cac tag khac (CUE-OUT/CUE-IN, DATERANGE...) bo qua.
  }
  if (!header.some((l) => l.startsWith('#EXTM3U'))) header.unshift('#EXTM3U');
  return { header, segments };
}

function isAdUrl(uri) {
  return AD_URL_PATTERNS.some((re) => re.test(uri));
}

// Chia segment thanh cac block theo discontinuity; block dau tien bat dau
// tu segment 0 du co discontinuityBefore hay khong.
function splitBlocks(segments) {
  const blocks = [];
  let current = [];
  segments.forEach((seg, i) => {
    if (i > 0 && seg.discontinuityBefore && current.length) {
      blocks.push(current);
      current = [];
    }
    current.push(i);
  });
  if (current.length) blocks.push(current);
  return blocks;
}

export function filterPlaylist(text, baseUrl) {
  const { segments } = parseMediaPlaylist(text, baseUrl);
  if (!segments.length) throw new Error('Playlist không có segment nào');

  const removed = new Set();
  segments.forEach((seg, i) => { if (isAdUrl(seg.uri)) removed.add(i); });

  // Thu muc cua da so segment = thu muc phim chinh.
  const dirCount = new Map();
  for (const seg of segments) dirCount.set(dirOf(seg.uri), (dirCount.get(dirOf(seg.uri)) || 0) + 1);
  const mainDir = [...dirCount.entries()].sort((a, b) => b[1] - a[1])[0][0];

  // Chu ky ten file cua phim chinh (so -> #): segment phim thuong cung
  // mot mau ten, segment quang cao (segment_0001.ts, promo_x.ts...) khac mau.
  const sigOf = (uri) => {
    try { return new URL(uri).pathname.split('/').pop().replace(/\d+/g, '#'); }
    catch { return String(uri).split('/').pop().replace(/\d+/g, '#'); }
  };
  const sigCount = new Map();
  for (const seg of segments) sigCount.set(sigOf(seg.uri), (sigCount.get(sigOf(seg.uri)) || 0) + 1);
  const mainSig = [...sigCount.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const isForeign = (i) => dirOf(segments[i].uri) !== mainDir;
  const isOddSig = (i) => sigOf(segments[i].uri) !== mainSig;

  const blocks = splitBlocks(segments);
  blocks.forEach((block, bi) => {
    const isInterior = bi > 0 && bi < blocks.length - 1;
    const blockDuration = block.reduce((s, i) => s + segments[i].duration, 0);
    if (blockDuration > MAX_AD_BLOCK_SECONDS) return;
    const foreign = block.filter(isForeign).length;
    const odd = block.filter(isOddSig).length;
    // Block ngan kep giua discontinuity: khac thu muc HOAC khac mau ten
    // file so voi phim chinh -> quang cao. Block dau/cuoi (pre/post-roll)
    // chi loc khi vua khac thu muc vua khac mau ten, tranh xoa nham phim.
    if (isInterior && (foreign > block.length / 2 || odd > block.length / 2)) {
      block.forEach((i) => removed.add(i));
    } else if (!isInterior && blocks.length > 1 &&
               foreign > block.length / 2 && odd > block.length / 2) {
      block.forEach((i) => removed.add(i));
    }
  });

  // Quang cao chi co discontinuity mot phia se dinh vao block phim ke
  // tiep: bat theo "run" lien tuc segment la (khac thu muc + khac mau
  // ten) ngan, nam giua playlist.
  let run = [];
  const flushRun = () => {
    if (run.length) {
      const dur = run.reduce((s, i) => s + segments[i].duration, 0);
      const touchesEdge = run[0] === 0 || run[run.length - 1] === segments.length - 1;
      if (dur <= MAX_AD_RUN_SECONDS && !touchesEdge) run.forEach((i) => removed.add(i));
    }
    run = [];
  };
  segments.forEach((seg, i) => {
    if (isForeign(i) && isOddSig(i)) run.push(i); else flushRun();
  });
  flushRun();

  // Chi giu viec xoa cho cac run ung vien bat dau trong cua so
  // 12-20 phut; ung vien ngoai cua so (phut 3, pre/post-roll) tra
  // lai playlist, phat binh thuong.
  {
    const starts = [];
    let acc = 0;
    for (const seg of segments) { starts.push(acc); acc += seg.duration; }
    let i = 0;
    while (i < segments.length) {
      if (!removed.has(i)) { i += 1; continue; }
      let j = i;
      while (j + 1 < segments.length && removed.has(j + 1)) j += 1;
      if (starts[i] < AD_REMOVE_START_MIN || starts[i] > AD_REMOVE_START_MAX) {
        for (let k = i; k <= j; k += 1) removed.delete(k);
      }
      i = j + 1;
    }
  }

  // Khong bao gio xoa het playlist (phong khi heuristic bat nham).
  if (removed.size >= segments.length) removed.clear();

  const adRanges = [];
  let cursor = 0;
  let rangeStart = null;
  segments.forEach((seg, i) => {
    if (removed.has(i)) {
      if (rangeStart === null) rangeStart = cursor;
    } else if (rangeStart !== null) {
      adRanges.push({ start: rangeStart, end: cursor });
      rangeStart = null;
    }
    cursor += seg.duration;
  });
  if (rangeStart !== null) adRanges.push({ start: rangeStart, end: cursor });
  const originalDuration = cursor;

  // Dung playlist bang cach XOA DUNG cac dong cua segment quang cao
  // phut 15 khoi playlist GOC, khong dung lai playlist: moi dong con
  // lai (header, MEDIA/DISCONTINUITY-SEQUENCE, PROGRAM-DATE-TIME,
  // KEY/MAP, CUE, discontinuity quanh quang cao phut 3...) giu nguyen
  // van, chi tuyet doi hoa URI. Ban cu dung lai toan bo playlist va
  // bo PDT/sequence/tag la o moi moc -> doan ~phut 3 bi giat du khong
  // bi cat; user yeu cau xoa han code can thiep doan do (2026-12-29).
  // Giu ca hai discontinuity quanh block bi xoa (diem noi co dau noi,
  // so luong discontinuity khong doi); KEY/MAP giu nguyen vi chung
  // van ap dung cho segment phim ke tiep nhu playlist goc.
  const rawLines = String(text || '').split(/\r?\n/);
  const segUriLine = [];
  rawLines.forEach((line, idx) => {
    const t = line.trim();
    if (t && !t.startsWith('#')) segUriLine.push(idx);
  });
  const deleteLines = new Set();
  const insertDiscBefore = new Set();
  const tagLinesOf = (i) => {
    if (i === 0) return [];
    const from = segUriLine[i - 1] + 1;
    const to = segUriLine[i] - 1;
    const out = [];
    for (let k = from; k <= to; k += 1) if (rawLines[k].trim()) out.push(k);
    return out;
  };
  const hasDisc = (i) => tagLinesOf(i).some((k) =>
    rawLines[k].trim().startsWith('#EXT-X-DISCONTINUITY'));
  let keptDuration = 0;
  segments.forEach((seg, i) => { if (!removed.has(i)) keptDuration += seg.duration; });
  let ri = 0;
  while (ri < segments.length) {
    if (!removed.has(ri)) { ri += 1; continue; }
    let rj = ri;
    while (rj + 1 < segments.length && removed.has(rj + 1)) rj += 1;
    for (let i = ri; i <= rj; i += 1) {
      deleteLines.add(segUriLine[i]);
      for (const k of tagLinesOf(i)) {
        const t = rawLines[k].trim();
        if (t.startsWith('#EXT-X-DISCONTINUITY') ||
            t.startsWith('#EXT-X-KEY:') || t.startsWith('#EXT-X-MAP:')) continue;
        deleteLines.add(k);
      }
    }
    const nextKept = rj + 1;
    if (nextKept < segments.length && !hasDisc(ri) && !hasDisc(nextKept)) {
      const tags = tagLinesOf(nextKept);
      insertDiscBefore.add(tags.length ? tags[0] : segUriLine[nextKept]);
    }
    ri = rj + 1;
  }
  const out = [];
  rawLines.forEach((line, idx) => {
    if (deleteLines.has(idx)) return;
    if (insertDiscBefore.has(idx)) out.push('#EXT-X-DISCONTINUITY');
    const t = line.trim();
    if (t && !t.startsWith('#')) {
      out.push(line.replace(t, absolutize(t, baseUrl)));
    } else if (/URI="/i.test(t)) {
      out.push(line.replace(/URI="([^"]+)"/i,
        (_m, uri) => `URI="${absolutize(uri, baseUrl)}"`));
    } else {
      out.push(line);
    }
  });

  return {
    playlist: out.join('\n'),
    removedCount: removed.size,
    totalSegments: segments.length,
    keptSegments: segments.length - removed.size,
    adRanges,
    originalDuration,
    keptDuration
  };
}

// Master playlist -> chon variant chat luong cao nhat.
export function pickVariant(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
    const bw = Number((line.match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
    const uri = (lines[i + 1] || '').trim();
    if (uri && !uri.startsWith('#') && (!best || bw > best.bw)) {
      best = { bw, url: absolutize(uri, baseUrl) };
    }
  }
  return best?.url || null;
}

// Tai playlist (master -> variant -> media), loc quang cao, tra ve blob URL
// de phat + thong tin khoang quang cao (theo timeline goc) de auto-skip
// neu blob khong phat duoc. fetchText(url) -> Promise<string> do caller
// cung cap (CapacitorHttp tren iOS, fetch thuong tren web/Electron).
export async function prepareAdFreeStream(m3u8Url, fetchText) {
  let url = m3u8Url;
  let text = await fetchText(url);
  if (/#EXT-X-STREAM-INF/.test(text)) {
    const variant = pickVariant(text, url);
    if (!variant) throw new Error('Master playlist không có variant');
    url = variant;
    text = await fetchText(url);
  }
  const result = filterPlaylist(text, url);
  const blobUrl = typeof Blob !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL
    ? URL.createObjectURL(new Blob([result.playlist], { type: 'application/vnd.apple.mpegurl' }))
    : null;
  return { ...result, blobUrl, mediaUrl: url };
}
