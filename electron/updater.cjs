// Loi tu cap nhat: tai file exe moi ve tam, kiem tra dung luong/SHA256,
// roi script cho app dong xong moi ghi de dung duong dan cu va mo lai.
// Tach rieng khong phu thuoc Electron de test bang mock server local.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

function downloadFile(url, dest, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Chuyển hướng tải quá nhiều lần'));
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, {
      headers: { 'User-Agent': 'KinPhim-Updater', Accept: 'application/octet-stream' }
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        return resolve(downloadFile(new URL(res.headers.location, url).toString(),
          dest, onProgress, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Tải bản mới lỗi HTTP ${res.statusCode}`));
      }
      const total = Number(res.headers['content-length'] || 0);
      let got = 0;
      const out = fs.createWriteStream(dest);
      res.on('data', (chunk) => {
        got += chunk.length;
        if (onProgress && total) onProgress(Math.min(100, Math.round(got / total * 100)));
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve({ size: got })));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error('Tải bản mới quá lâu (timeout)')));
  });
}

// Kiem tra file la PE Windows hop le: chu ky MZ o dau + "PE\0\0" tai
// offset e_lfanew (0x3C). Tranh thay exe bang file tai hong/trang loi.
function isValidPeFile(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(64);
      if (fs.readSync(fd, head, 0, 64, 0) < 64) return false;
      if (head[0] !== 0x4d || head[1] !== 0x5a) return false; // MZ
      const peOff = head.readUInt32LE(0x3c);
      if (!peOff || peOff > 1024 * 1024) return false;
      const sig = Buffer.alloc(4);
      if (fs.readSync(fd, sig, 0, 4, peOff) < 4) return false;
      return sig[0] === 0x50 && sig[1] === 0x45 && sig[2] === 0 && sig[3] === 0; // PE\0\0
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

// Tai + kiem tra. Sai dung luong/hash thi xoa file tam, nem loi, ban cu
// nguyen ven. Thanh cong tra duong dan file moi nam canh exe dang chay.
async function downloadUpdate({ url, size, sha256 }, targetExe, onProgress) {
  if (!/^https:\/\//i.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)/i.test(url)) {
    throw new Error('Địa chỉ tải bản mới không hợp lệ');
  }
  const dir = path.dirname(targetExe);
  const tmp = path.join(dir, 'KinPhim-new.exe.tmp');
  const fresh = path.join(dir, 'KinPhim-new.exe');
  try { fs.unlinkSync(tmp); } catch { /* chua co */ }
  try {
    const { size: got } = await downloadFile(url, tmp, onProgress);
    if (size && got !== size) {
      throw new Error(`File tải về sai dung lượng (${got} / ${size} byte), đã hủy cập nhật`);
    }
    if (got < 1024 * 1024) throw new Error('File tải về quá nhỏ, không phải KinPhim.exe');
    if (!isValidPeFile(tmp)) {
      throw new Error('File tải về không phải chương trình Windows hợp lệ (PE), đã hủy cập nhật');
    }
    if (sha256) {
      const hash = await sha256File(tmp);
      if (hash !== String(sha256).toLowerCase()) {
        throw new Error('File tải về không khớp mã kiểm tra SHA256, đã hủy cập nhật');
      }
    }
    try { fs.unlinkSync(fresh); } catch { /* chua co */ }
    fs.renameSync(tmp, fresh);
    return fresh;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* bo qua */ }
    throw e;
  }
}

// Script .bat: cho app dong (thu ghi de toi da ~30 giay), ghi de dung
// KinPhim.exe cu (shortcut/taskbar khong gay), xoa file tam, mo lai app.
// Ghi de that bai thi mo lai ban cu, khong de app bien mat.
function buildReplaceScript(targetExe, freshExe) {
  const q = (s) => `"${String(s).replace(/"/g, '')}"`;
  return [
    '@echo off',
    'setlocal',
    'set /a tries=0',
    ':retry',
    `copy /Y ${q(freshExe)} ${q(targetExe)} >nul 2>&1`,
    'if not errorlevel 1 goto done',
    'set /a tries+=1',
    'if %tries% GEQ 30 goto giveup',
    'ping -n 2 127.0.0.1 >nul',
    'goto retry',
    ':done',
    `del /Q ${q(freshExe)} >nul 2>&1`,
    ':giveup',
    `start "" ${q(targetExe)}`,
    'del /Q "%~f0" >nul 2>&1',
    ''
  ].join('\r\n');
}

module.exports = { downloadFile, sha256File, downloadUpdate, buildReplaceScript, isValidPeFile };
