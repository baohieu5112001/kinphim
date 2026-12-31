// Test loc ket hop + sap xep + tu cap nhat GitHub (mock, khong mang that).
import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { matchesFilters, sortItems, normalizeItem } from '../src/api.js';
import { compareVersions, parseRepo, checkForUpdate, APP_VERSION } from '../src/update.js';

const require = createRequire(import.meta.url);
const { downloadUpdate, buildReplaceScript, sha256File } = require('../electron/updater.cjs');

// --- matchesFilters AND ---
const item = normalizeItem({
  slug: 'x', name: 'Phim X', year: 2024, lang: 'Vietsub + Lồng Tiếng',
  type: 'series', episode_current: 'Tập 10',
  category: [{ slug: 'hanh-dong', name: 'Hành Động' }],
  country: [{ slug: 'han-quoc', name: 'Hàn Quốc' }],
  modified: { time: '2026-01-02T00:00:00Z' }
});
const f = { type: 'phim-bo', genre: 'hanh-dong', country: 'han-quoc', year: 2024, lang: 'long-tieng' };
assert.equal(matchesFilters(item, f), true, 'khop ca 5 thanh phan');
assert.equal(matchesFilters(item, { ...f, year: 2023 }), false, 'sai nam thi loai');
assert.equal(matchesFilters(item, { ...f, genre: 'kinh-di' }), false, 'sai the loai thi loai');
assert.equal(matchesFilters(item, { ...f, lang: 'thuyet-minh' }), false, 'sai ngon ngu thi loai');
assert.equal(matchesFilters(item, { ...f, type: 'phim-le' }), false, 'sai loai thi loai');
// NguonC category dang nhom
const nc = normalizeItem({
  slug: 'y', name: 'Phim Y', year: 2025, language: 'Vietsub',
  category: {
    1: { group: { name: 'Thể loại' }, list: [{ id: 1, name: 'Kinh Dị' }] },
    2: { group: { name: 'Quốc gia' }, list: [{ id: 2, name: 'Mỹ' }] }
  }
}, 'nguonc');
assert.deepEqual(nc.categorySlugs, ['kinh-di']);
assert.deepEqual(nc.countrySlugs, ['my']);
assert.equal(matchesFilters(nc, { genre: 'kinh-di', country: 'my', year: 2025, lang: 'vietsub' }), true);

// --- sortItems ---
const list = [
  { name: 'Beta', year: 2020, modified: '2026-01-03' },
  { name: 'alpha', year: 2025, modified: '2026-01-01' },
  { name: 'Gamma', year: 2025, modified: '2026-01-02' }
];
assert.deepEqual(sortItems(list, 'modified').map((i) => i.name), ['Beta', 'Gamma', 'alpha']);
assert.deepEqual(sortItems(list, 'year').map((i) => i.name), ['Gamma', 'alpha', 'Beta']);
assert.deepEqual(sortItems(list, 'name').map((i) => i.name), ['alpha', 'Beta', 'Gamma']);

// --- version/repo ---
assert.equal(compareVersions('v1.3.5', '1.3.4'), 1);
assert.equal(compareVersions('1.3.4', '1.3.4'), 0);
assert.equal(compareVersions('1.2.9', '1.3.4'), -1);
assert.equal(parseRepo('https://github.com/kin/kinphim.git'), 'kin/kinphim');
assert.equal(parseRepo('kin/kinphim'), 'kin/kinphim');
assert.equal(parseRepo('sai dang'), '');

const mockRelease = (tag, withExe = true) => async (url) => {
  if (url.endsWith('.sha256')) {
    return { ok: true, status: 200, text: async () => `${'a'.repeat(64)}  KinPhim.exe\n` };
  }
  assert.match(url, /api\.github\.com\/repos\/kin\/kinphim\/releases\/latest/);
  return {
    ok: true, status: 200,
    json: async () => ({
      tag_name: tag, body: 'Ban moi',
      assets: withExe ? [
        { name: 'KinPhim.exe', size: 123456,
          browser_download_url: 'https://github.com/kin/kinphim/releases/download/v9.9.9/KinPhim.exe' },
        { name: 'KinPhim.exe.sha256', size: 90,
          browser_download_url: 'https://github.com/kin/kinphim/releases/download/v9.9.9/KinPhim.exe.sha256' }
      ] : []
    })
  };
};
const newer = await checkForUpdate('kin/kinphim', mockRelease('v9.9.9'));
assert.equal(newer.version, '9.9.9');
assert.equal(newer.asset.sha256, 'a'.repeat(64), 'lay SHA256 tu asset checksum');
assert.equal(newer.asset.size, 123456);
assert.match(newer.asset.url, /KinPhim\.exe$/);
const same = await checkForUpdate('kin/kinphim', mockRelease(`v${APP_VERSION}`));
assert.equal(same, null, 'bang version thi khong bao cap nhat');
await assert.rejects(
  checkForUpdate('kin/kinphim', mockRelease('v9.9.9', false)), /KinPhim\.exe/);
await assert.rejects(
  checkForUpdate('kin/kinphim', async () => ({ ok: false, status: 404 })),
  /chưa có bản phát hành/);

// --- updater: tai tu mock server local + kiem tra hash ---
// Payload gia lap PE hop le: MZ + e_lfanew=0x80 + "PE\0\0"
const payload = Buffer.alloc(2 * 1024 * 1024, 7);
payload[0] = 0x4d; payload[1] = 0x5a;
payload.writeUInt32LE(0x80, 0x3c);
payload[0x80] = 0x50; payload[0x81] = 0x45; payload[0x82] = 0; payload[0x83] = 0;
const notPe = Buffer.alloc(2 * 1024 * 1024, 9);
const server = http.createServer((req, res) => {
  if (req.url === '/redir') { res.writeHead(302, { location: '/KinPhim.exe' }); return res.end(); }
  const body = req.url === '/notpe' ? notPe : payload;
  res.writeHead(200, { 'content-length': body.length });
  res.end(body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinphim-upd-'));
const target = path.join(dir, 'KinPhim.exe');
fs.writeFileSync(target, 'ban cu');
const hash = await sha256File(await (async () => {
  const p = path.join(dir, 'ref.bin'); fs.writeFileSync(p, payload); return p;
})());
let lastPct = 0;
const fresh = await downloadUpdate(
  { url: `${base}/redir`, size: payload.length, sha256: hash }, target,
  (pct) => { lastPct = pct; });
assert.equal(lastPct, 100, 'tien do tai dat 100%');
assert.equal(fs.statSync(fresh).size, payload.length);
assert.equal(fs.readFileSync(target, 'utf8'), 'ban cu', 'ban cu nguyen ven truoc khi thay');
// hash sai -> huy, khong de file tam, ban cu nguyen
await assert.rejects(downloadUpdate(
  { url: `${base}/KinPhim.exe`, size: payload.length, sha256: 'b'.repeat(64) }, target),
  /SHA256/);
assert.equal(fs.existsSync(path.join(dir, 'KinPhim-new.exe.tmp')), false);
assert.equal(fs.readFileSync(target, 'utf8'), 'ban cu');
// file khong phai PE -> huy, ban cu nguyen
await assert.rejects(downloadUpdate(
  { url: `${base}/notpe`, size: notPe.length, sha256: '' }, target), /PE/);
assert.equal(fs.readFileSync(target, 'utf8'), 'ban cu');
const script = buildReplaceScript(target, fresh);
assert.match(script, /copy \/Y/);
assert.ok(script.includes(target) && script.includes(fresh));
assert.match(script, /start ""/);
server.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log('filter-update.test.mjs: PASS');
