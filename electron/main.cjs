const { app, BrowserWindow, session, shell, protocol, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

// Log loi ra file trong userData (kinphim-error.log, toi da ~512KB)
// de user gui lai khi app loi. Ctrl+Shift+L mo thu muc log,
// F12 / Ctrl+Shift+I mo DevTools.
function logFilePath() {
  return path.join(app.getPath('userData'), 'kinphim-error.log');
}
function appendLog(line) {
  try {
    const file = logFilePath();
    try {
      if (fs.statSync(file).size > 512 * 1024) fs.renameSync(file, file + '.old');
    } catch { /* chua co file */ }
    fs.appendFileSync(file, String(line).slice(0, 8000) + '\n');
  } catch { /* khong ghi duoc log thi bo qua, khong lam crash app */ }
}
ipcMain.on('kinphim:log-error', (_e, msg) => appendLog(msg));

// ---- Tu cap nhat qua GitHub Releases (1.3.4) ----
// Renderer kiem tra version qua GitHub API; main process tai asset
// KinPhim.exe (bao tien do), kiem tra dung luong/SHA256, roi script cho
// app dong xong ghi de dung file exe dang chay (cung duong dan nen
// shortcut/taskbar/lich su giu nguyen) va mo lai. Loi o bat ky buoc nao
// thi bao ro va giu ban cu chay tiep.
const os = require('os');
const { spawn } = require('child_process');
const { downloadUpdate, buildReplaceScript } = require('./updater.cjs');
function runningExePath() {
  // Portable: PORTABLE_EXECUTABLE_FILE la file .exe user bam chay;
  // ban cai dat: process.execPath chinh la %LOCALAPPDATA%\KinPhim\KinPhim.exe.
  if (process.env.PORTABLE_EXECUTABLE_FILE) return process.env.PORTABLE_EXECUTABLE_FILE;
  return app.isPackaged ? process.execPath : '';
}
ipcMain.handle('kinphim:app-info', () => ({
  version: app.getVersion(), exePath: runningExePath(), packaged: app.isPackaged
}));
ipcMain.handle('kinphim:apply-update', async (event, payload) => {
  const target = runningExePath();
  if (!target) throw new Error('Bản chạy thử (dev) không tự cập nhật được');
  const fresh = await downloadUpdate(payload || {}, target, (pct) => {
    try { event.sender.send('kinphim:update-progress', pct); } catch { /* bo qua */ }
  });
  const script = path.join(os.tmpdir(), 'kinphim-cap-nhat.bat');
  fs.writeFileSync(script, buildReplaceScript(target, fresh));
  spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true })
    .unref();
  appendLog(`[update] da tai ban moi, script thay the: ${target}`);
  setTimeout(() => app.quit(), 600);
  return { ok: true };
});
process.on('uncaughtException', (err) => appendLog(`[main] uncaughtException: ${err?.stack || err}`));
process.on('unhandledRejection', (err) => appendLog(`[main] unhandledRejection: ${err?.stack || err}`));

// ---------------------------------------------------------------------------
// Proxy stream kinstream:// — diem mau chot de phat duoc m3u8 tren Windows.
//
// Loi that da gap o ban web: stream truc tiep khong phat duoc (CDN chan
// CORS / thieu Referer / chan IP), roi xuong embed thi trang trang.
// Trong Electron, main process fetch bang IP may user (khong vuong CORS),
// gan User-Agent trinh duyet + Referer hop le, thu lan luot cac Referer
// khi CDN tra 403/404, roi cap playlist + segment cho renderer qua
// custom protocol. Renderer rewrite URL segment trong playlist da loc
// quang cao thanh kinstream://proxy/?u=<url goc> nen hls.js chi noi
// chuyen voi protocol noi bo, khong cham thang CDN nua.
// ---------------------------------------------------------------------------

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

protocol.registerSchemesAsPrivileged([{
  scheme: 'kinstream',
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true
  }
}]);

function refererCandidates(targetUrl) {
  let host = '';
  try { host = new URL(targetUrl).hostname; } catch { /* bo qua */ }
  const list = /nguonc/i.test(host)
    ? ['https://phim.nguonc.com/', 'https://kkphim.com/', 'https://phimapi.com/']
    : ['https://kkphim.com/', 'https://phimapi.com/', 'https://player.phimapi.com/',
       'https://phim.nguonc.com/'];
  try { list.push(new URL(targetUrl).origin + '/'); } catch { /* bo qua */ }
  list.push(null); // cuoi cung: khong Referer
  return list;
}

async function fetchUpstream(targetUrl, extraHeaders = {}) {
  let last = null;
  for (const referer of refererCandidates(targetUrl)) {
    const headers = {
      'User-Agent': UA,
      Accept: '*/*',
      'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
      ...extraHeaders
    };
    if (referer) headers.Referer = referer;
    try {
      const res = await fetch(targetUrl, { headers, redirect: 'follow' });
      if (res.ok || res.status === 206) return res;
      last = res;
      // 403/404 co the do Referer: thu Referer tiep theo. Loi khac thi dung.
      if (res.status !== 403 && res.status !== 404 && res.status !== 401) return res;
      try { await res.body?.cancel(); } catch { /* bo qua */ }
    } catch (e) {
      last = e;
    }
  }
  if (last && typeof last.status === 'number') return last;
  throw last || new Error('Không tải được stream');
}

function proxyUrl(absUrl) {
  return 'kinstream://proxy/?u=' + encodeURIComponent(absUrl);
}

// Rewrite moi URI trong playlist (variant, segment, key, map) qua proxy.
function rewritePlaylist(text, baseUrl) {
  return String(text).split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (!t.startsWith('#')) {
      try { return proxyUrl(new URL(t, baseUrl).href); } catch { return line; }
    }
    if (/URI="/i.test(t)) {
      return t.replace(/URI="([^"]+)"/i, (_m, uri) => {
        try { return `URI="${proxyUrl(new URL(uri, baseUrl).href)}"`; }
        catch { return _m; }
      });
    }
    return line;
  }).join('\n');
}

function registerStreamProxy() {
  protocol.handle('kinstream', async (request) => {
    try {
      const reqUrl = new URL(request.url);
      const target = reqUrl.searchParams.get('u') || '';
      if (!/^https?:\/\//i.test(target)) {
        return new Response('Bad stream URL', { status: 400 });
      }
      const raw = reqUrl.searchParams.get('raw') === '1';
      const range = request.headers.get('range');
      const upstream = await fetchUpstream(target, range ? { Range: range } : {});
      const contentType = upstream.headers.get('content-type') || '';
      const isPlaylist = /\.m3u8(\?|$)/i.test(target) ||
        /mpegurl/i.test(contentType);

      const headers = {
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      };

      if (isPlaylist && upstream.ok) {
        const text = await upstream.text();
        // raw=1: renderer can playlist goc de loc quang cao (giu URL that
        // de nhan dien segment /v9/, convertv9). Mac dinh: rewrite qua proxy.
        const body = raw ? text : rewritePlaylist(text, upstream.url || target);
        headers['Content-Type'] = 'application/vnd.apple.mpegurl';
        return new Response(body, { status: 200, headers });
      }

      headers['Content-Type'] = contentType || 'application/octet-stream';
      const len = upstream.headers.get('content-length');
      if (len) headers['Content-Length'] = len;
      const cr = upstream.headers.get('content-range');
      if (cr) headers['Content-Range'] = cr;
      headers['Accept-Ranges'] = 'bytes';
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (e) {
      return new Response('Stream proxy error: ' + (e?.message || e), {
        status: 502,
        headers: { 'Access-Control-Allow-Origin': '*' }
      });
    }
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 420,
    minHeight: 560,
    backgroundColor: '#0b0e14',
    autoHideMenuBar: true,
    title: 'KinPhim',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // API phim (dac biet NguonC) va mot so CDN khong gui header CORS.
  // Trong app desktop ca nhan nay, bo sung Access-Control-Allow-Origin
  // cho response de fetch API/poster chay duoc. Stream m3u8 di qua
  // kinstream:// proxy o tren, khong phu thuoc header nay.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    headers['Access-Control-Allow-Origin'] = ['*'];
    headers['Access-Control-Allow-Headers'] = ['*'];
    headers['Access-Control-Allow-Methods'] = ['GET, POST, OPTIONS'];
    callback({ responseHeaders: headers });
  });

  // Gan Referer/User-Agent cho request thang toi CDN/embed (du phong khi
  // renderer con cham truc tiep, vd iframe embed player.phimapi.com).
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    headers['User-Agent'] = UA;
    if (!headers.Referer && !headers.referer) {
      const u = details.url || '';
      if (/nguonc/i.test(u)) headers.Referer = 'https://phim.nguonc.com/';
      else if (/phimapi|kkphim|kvp\d+\.com/i.test(u)) headers.Referer = 'https://kkphim.com/';
    }
    callback({ requestHeaders: headers });
  });

  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 3) appendLog(`[renderer] ${message}`);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    appendLog(`[main] render-process-gone: ${JSON.stringify(details)}`);
    if (!win.isDestroyed()) win.reload();
  });
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type !== 'keyDown') return;
    const key = (input.key || '').toLowerCase();
    if (key === 'f12' || (input.control && input.shift && key === 'i')) {
      win.webContents.toggleDevTools();
    } else if (input.control && input.shift && key === 'l') {
      shell.showItemInFolder(logFilePath());
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    win.loadURL(devUrl);
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

app.whenReady().then(() => {
  registerStreamProxy();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
