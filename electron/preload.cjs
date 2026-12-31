// Danh dau cho renderer biet dang chay trong Electron va co proxy stream
// kinstream:// (main process fetch m3u8/segment bang IP may user, gan
// Referer/User-Agent, khong vuong CORS). contextIsolation bat,
// renderer khong truy cap duoc Node.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kinphimDesktop', {
  platform: process.platform,
  streamProxy: true,
  // Ghi loi renderer ra file log trong userData de user gui chan doan.
  logError: (msg) => ipcRenderer.send('kinphim:log-error', String(msg || '')),
  // Tu cap nhat GitHub: thong tin version + tai/thay exe (bao tien do %).
  appInfo: () => ipcRenderer.invoke('kinphim:app-info'),
  applyUpdate: (payload, onProgress) => {
    const handler = (_e, pct) => { try { onProgress?.(pct); } catch { /* bo qua */ } };
    ipcRenderer.on('kinphim:update-progress', handler);
    return ipcRenderer.invoke('kinphim:apply-update', payload)
      .finally(() => ipcRenderer.removeListener('kinphim:update-progress', handler));
  }
});
