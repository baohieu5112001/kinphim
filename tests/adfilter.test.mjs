// Test bo loc quang cao HLS bang fixture mo phong dung cau truc da check
// that tren stream KKPhim (Vermiglio):
//  - ~phut 3: 6 segment "convertv9/*.ts" (~25s) kep giua discontinuity
//  - ~phut 15-16: 9 segment "/v9/<hash>/segment_0001..0009.ts" (~35s)
//    giua discontinuity + #EXT-X-KEY:METHOD=NONE
//  - Segment phim chinh: .ts ten ngau nhien cung thu muc playlist.
// Chay: npm test   (hoac: node tests/adfilter.test.mjs)
import assert from 'node:assert/strict';
import { filterPlaylist, pickVariant, parseMediaPlaylist } from '../src/adfilter.js';

const BASE = 'https://cdn.example.com/20261226/SopWXsw0/6000kb/hls/index.m3u8';

function mainSegs(n, startAt) {
  return Array.from({ length: n }, (_, i) =>
    `#EXTINF:6.006,\nseg${String(startAt + i).padStart(4, '0')}x${(startAt + i) * 7 % 997}.ts`).join('\n');
}

const adBlock1 = [
  '#EXT-X-DISCONTINUITY',
  ...Array.from({ length: 6 }, (_, i) =>
    `#EXTINF:4.167,\nhttps://cdn.example.com/convertv9/ad${i}.ts`),
  '#EXT-X-DISCONTINUITY'
].join('\n');

const adBlock2 = [
  '#EXT-X-DISCONTINUITY',
  '#EXT-X-KEY:METHOD=NONE',
  ...Array.from({ length: 9 }, (_, i) =>
    `#EXTINF:3.889,\nhttps://ads.example.net/v9/9f2ac41b/segment_${String(i + 1).padStart(4, '0')}.ts`),
  '#EXT-X-DISCONTINUITY'
].join('\n');

const fixture = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:7',
  '#EXT-X-MEDIA-SEQUENCE:0',
  '#EXT-X-PLAYLIST-TYPE:VOD',
  mainSegs(30, 0),          // ~0-180s (phut 0-3)
  adBlock1,                  // ~180-205s quang cao 1
  mainSegs(110, 30),         // ~205-866s
  adBlock2,                  // ~866-901s quang cao 2 (quanh phut 15)
  mainSegs(40, 140),         // phan phim con lai
  '#EXT-X-ENDLIST',
  ''
].join('\n');

const r = filterPlaylist(fixture, BASE);

// 1. CHI loai quang cao quanh phut 15 (9 segment /v9/); quang cao
// phut 3 (convertv9) giu nguyen phat binh thuong theo yeu cau user
// 2026-12-28 (cat doan dau gay dung hinh o diem noi 2:51).
assert.equal(r.removedCount, 9, `removedCount=${r.removedCount}`);
assert.equal(r.keptSegments, 186);
assert.ok(r.playlist.includes('convertv9'), 'quang cao phut 3 phai duoc giu');
assert.equal(r.totalSegments, 195);

// 2. Playlist sach khong con URL quang cao/key thua; moi diem noi sau
// khi cat quang cao co dung 1 discontinuity de hls.js can lai PTS
// (thieu no thi dung hinh dung diem cat, loi 2:51 ban 1.3.0).
assert.ok(!/\/v9\//.test(r.playlist), 'con URL quang cao phut 15');
assert.equal((r.playlist.match(/#EXT-X-DISCONTINUITY/g) || []).length, 4,
  'giu nguyen ca 4 discontinuity goc, ke ca 2 quanh diem noi phut 15');
assert.ok(r.playlist.includes('#EXT-X-KEY:METHOD=NONE'),
  'KEY goc giu nguyen van (khong dung lai playlist)');
assert.ok(r.playlist.trimEnd().endsWith('#EXT-X-ENDLIST'));

// 3. URL segment da tuyet doi hoa, dung thu muc playlist goc.
assert.ok(r.playlist.includes('https://cdn.example.com/20261226/SopWXsw0/6000kb/hls/seg0000x0.ts'));

// 4. Chi 1 khoang quang cao bi loai, quanh phut 15.
assert.equal(r.adRanges.length, 1);
assert.ok(r.adRanges[0].start > 14 * 60 && r.adRanges[0].start < 16 * 60,
  `ad start=${r.adRanges[0].start}`);
assert.ok(Math.abs((r.adRanges[0].end - r.adRanges[0].start) - 35) < 0.5);

// 5. Thoi luong sau loc = goc - 35s (chi doan phut 15).
assert.ok(Math.abs((r.originalDuration - r.keptDuration) - 35) < 0.5);

// 6. Heuristic block la: block ngan <=90s khac thu muc, khong chua /v9/,
//    van bi loai; block phim dai khac thu muc (chuyen CDN) thi giu.
const foreign = [
  '#EXTM3U', '#EXT-X-TARGETDURATION:7',
  mainSegs(145, 0),
  '#EXT-X-DISCONTINUITY',
  ...Array.from({ length: 5 }, (_, i) => `#EXTINF:5,\nhttps://other-cdn.example.org/promo/p${i}.ts`),
  '#EXT-X-DISCONTINUITY',
  mainSegs(20, 20),
  '#EXT-X-ENDLIST'
].join('\n');
const rf = filterPlaylist(foreign, BASE);
assert.equal(rf.removedCount, 5, 'block la ngan phai bi loai');

const longForeign = [
  '#EXTM3U', '#EXT-X-TARGETDURATION:7',
  mainSegs(20, 0),
  '#EXT-X-DISCONTINUITY',
  ...Array.from({ length: 30 }, (_, i) => `#EXTINF:6,\nhttps://cdn2.example.com/movie/m${i}.ts`),
  '#EXT-X-DISCONTINUITY',
  mainSegs(20, 20),
  '#EXT-X-ENDLIST'
].join('\n');
assert.equal(filterPlaylist(longForeign, BASE).removedCount, 0,
  'block dai >90s khong duoc loai');

// 7. Playlist sach san: khong loai gi, khong pha cau truc.
const clean = ['#EXTM3U', '#EXT-X-TARGETDURATION:7', mainSegs(10, 0), '#EXT-X-ENDLIST'].join('\n');
const rc = filterPlaylist(clean, BASE);
assert.equal(rc.removedCount, 0);
assert.equal(rc.keptSegments, 10);

// 8. Master playlist: chon variant bandwidth cao nhat, tuyet doi hoa.
const master = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360', '360p/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080', '6000kb/hls/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720', '720p/index.m3u8'
].join('\n');
assert.equal(pickVariant(master, 'https://cdn.example.com/movie/index.m3u8'),
  'https://cdn.example.com/movie/6000kb/hls/index.m3u8');

// 9. Parse: discontinuity/key gan dung segment.
const parsed = parseMediaPlaylist(fixture, BASE);
assert.equal(parsed.segments.length, 195);
assert.equal(parsed.segments[30].discontinuityBefore, true);
assert.equal(parsed.segments[146].key, null); // METHOD=NONE chuan hoa ve null

// 10. Bien the quang cao ~phut 3: ten file convertv9_* cung thu muc phim
// (ban 1.2.6 lot dang nay, chi skip duoc quang cao /v9/ ~phut 15).
for (const uri of ['convertv9_9f2a.ts', 'convertv9-9f2a.ts', 'convertv99f2a.ts']) {
  const pl = ['#EXTM3U', '#EXT-X-TARGETDURATION:7', mainSegs(145, 0),
    '#EXT-X-DISCONTINUITY',
    ...Array.from({ length: 6 }, (_, i) => `#EXTINF:4.167,\n${uri.replace('9f2a', '9f2' + i)}`),
    '#EXT-X-DISCONTINUITY', mainSegs(30, 30), '#EXT-X-ENDLIST'].join('\n');
  assert.equal(filterPlaylist(pl, BASE).removedCount, 6, `${uri} phai bi loai`);
}

// 11. Block la khac mau ten file (segment_0001.ts) cung thu muc, kep giua
// discontinuity: bi loai du URL khong chua v9/convertv9.
const oddSig = ['#EXTM3U', '#EXT-X-TARGETDURATION:7', mainSegs(145, 0),
  '#EXT-X-DISCONTINUITY',
  ...Array.from({ length: 6 }, (_, i) => `#EXTINF:4,\nsegment_000${i + 1}.ts`),
  '#EXT-X-DISCONTINUITY', mainSegs(30, 30), '#EXT-X-ENDLIST'].join('\n');
assert.equal(filterPlaylist(oddSig, BASE).removedCount, 6, 'block segment_* la phai bi loai');

// 12. Quang cao chi discontinuity mot phia (dinh vao block phim sau):
// run segment la ngan giua playlist van bi loai.
const oneSided = ['#EXTM3U', '#EXT-X-TARGETDURATION:7', mainSegs(145, 0),
  '#EXT-X-DISCONTINUITY',
  ...Array.from({ length: 6 }, (_, i) => `#EXTINF:4,\nhttps://ads.example.net/promo/p${i}.ts`),
  mainSegs(30, 30), '#EXT-X-ENDLIST'].join('\n');
assert.equal(filterPlaylist(oneSided, BASE).removedCount, 6, 'run quang cao mot phia phai bi loai');

// 13. PROGRAM-DATE-TIME + DISCONTINUITY-SEQUENCE + MEDIA-SEQUENCE giu
// NGUYEN VAN: 1.3.3 khong dung lai playlist nua, chi xoa dung dong
// segment quang cao phut 15 (user: xoa code can thiep doan phut 3).
const pdt = ['#EXTM3U', '#EXT-X-TARGETDURATION:7', '#EXT-X-DISCONTINUITY-SEQUENCE:2',
  '#EXT-X-PROGRAM-DATE-TIME:2026-12-28T00:00:00.000Z', mainSegs(30, 0),
  adBlock1, '#EXT-X-PROGRAM-DATE-TIME:2026-12-28T00:03:25.000Z',
  mainSegs(30, 30), '#EXT-X-ENDLIST'].join('\n');
const rp = filterPlaylist(pdt, BASE);
assert.ok(rp.playlist.includes('PROGRAM-DATE-TIME'), 'PDT goc phai giu nguyen');
assert.ok(rp.playlist.includes('DISCONTINUITY-SEQUENCE'), 'sequence goc phai giu nguyen');
assert.equal((rp.playlist.match(/#EXT-X-DISCONTINUITY\n/g) || []).length, 2, 'quang cao phut 3 giu ca 2 discontinuity');
assert.equal(rp.removedCount, 0, 'doan phut 3 khong bi loai');

console.log('adfilter.test: PASS (chi loai 9 segment quang cao phut 15, giu quang cao phut 3, ' +
  `adRanges=${JSON.stringify(r.adRanges.map((x) => [Math.round(x.start), Math.round(x.end)]))})`);

// 14. Diff playlist: phan truoc cua so 12 phut (gom quang cao phut 3)
// khong doi mot dong nao ngoai tuyet doi hoa URI segment.
{
  const origLines = fixture.split('\n');
  const outLines = r.playlist.split('\n');
  const cutAt = origLines.findIndex((l) => l.includes('/v9/'));
  // Lui ve discontinuity ngay truoc block phut 15.
  let discAt = cutAt;
  while (!origLines[discAt].startsWith('#EXT-X-DISCONTINUITY')) discAt -= 1;
  const expectedPrefix = origLines.slice(0, discAt).map((l) => {
    const t = l.trim();
    return t && !t.startsWith('#') && !/^https?:\/\//.test(t)
      ? new URL(t, BASE).href : l;
  });
  assert.deepEqual(outLines.slice(0, discAt), expectedPrefix,
    'phan playlist truoc phut 15 phai nguyen van');
  assert.ok(r.playlist.includes('#EXT-X-MEDIA-SEQUENCE:0'), 'media-sequence goc giu nguyen');
  console.log(`diff-prefix: ${discAt} dong truoc diem cat phut 15 nguyen van`);
}
