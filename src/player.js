// Player HLS khong quang cao:
//  - Mac dinh phat m3u8 truc tiep sau khi loc segment quang cao khoi
//    playlist (xem adfilter.js) -> timeline sach, resume dung giay.
//  - Neu loc/fetch playlist that bai hoac blob khong phat duoc: phat
//    playlist goc + tu dong tua qua khoang quang cao da tinh (auto-skip),
//    hien toast "Da bo qua quang cao".
//  - Luon co nut "Bo qua quang cao" bam tay va toggle tu dong bo qua
//    (mac dinh bat, luu localStorage).
//  - Embed chi la fallback cuoi cung khi m3u8 khong phat duoc; embed co
//    the co quang cao va KHONG luu duoc giay dang xem chinh xac.
// iOS Safari/WKWebView dung native HLS, con lai dung hls.js.
import Hls from 'hls.js';
import { Capacitor } from '@capacitor/core';
import { httpGetText } from './api.js';
import { prepareAdFreeStream } from './adfilter.js';
import { getAutoSkipAds, setAutoSkipAds, getVolumeSetting, setVolumeSetting } from './store.js';

// Trong Electron: stream di qua proxy kinstream:// o main process
// (fetch bang IP may user + Referer/User-Agent, khong vuong CORS/CDN chan).
const isElectronProxy = () =>
  typeof window !== 'undefined' && !!window.kinphimDesktop?.streamProxy;
const proxyStreamUrl = (url, raw = false) =>
  'kinstream://proxy/?u=' + encodeURIComponent(url) + (raw ? '&raw=1' : '');

// Rewrite URL segment/key/map trong playlist da loc quang cao qua proxy,
// de hls.js khong cham thang CDN (noi hay bi chan CORS/Referer).
function rewritePlaylistToProxy(text) {
  return String(text).split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (!t.startsWith('#')) return /^https?:\/\//i.test(t) ? proxyStreamUrl(t) : line;
    if (/URI="/i.test(t)) {
      return line.replace(/URI="([^"]+)"/i, (_m, uri) =>
        /^https?:\/\//i.test(uri) ? `URI="${proxyStreamUrl(uri)}"` : _m);
    }
    return line;
  }).join('\n');
}

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtClock = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
};

// Ten tap tu API thuong da co san chu "Tap" ("Tap 01"): chuan hoa de
// khong thanh "Tap Tap 01" (loi nhan trung chu 1.2.1).
export const epDisplayName = (name) => {
  const raw = String(name ?? '').trim().replace(/^(tập\s+)+/i, '').trim();
  return raw ? `Tập ${raw}` : 'Tập ?';
};
const dedupeTap = (s) => String(s ?? '').replace(/(tập\s+)(tập\s+)+/gi, '$1');

export function mountPlayer(container, episode, {
  resumeAt = 0, onProgress, onEnded,
  alternatives = [], onSwitchServer, onPlaying,
  // UI kieu Netflix tren khung coi:
  title = '', epLabel = '', backHref = '#/', latestInfo = '',
  episodes = [], onSelectEpisode, nextEpisode = null, onNextEpisode
} = {}) {
  container.innerHTML = '';
  epLabel = dedupeTap(epLabel);
  latestInfo = dedupeTap(latestInfo);
  let destroyed = false;
  let hls = null;
  let saveTimer = null;
  let stallTimer = null;
  let mode = 'none'; // 'video' | 'embed'
  let video = null;
  let blobUrl = null;
  let adRanges = []; // khoang quang cao theo timeline GOC (de auto-skip)
  let filtered = false; // dang phat playlist da loc (timeline sach)
  let autoSkip = getAutoSkipAds();
  // Am luong user da chinh: doc tu localStorage, ap lai cho moi video moi
  // (chuyen tap/mo lai app khong reset ve 1.0 nhu loi 1.2.1).
  let volumeSetting = getVolumeSetting();
  let applyingVolume = false;
  let startedPlaying = false;
  let hideTimer = null;

  const status = document.createElement('div');
  status.className = 'player-status';
  container.appendChild(status);
  let statusTimer = null;
  const setStatus = (msg, ms = 0) => {
    status.textContent = msg || '';
    status.style.display = msg ? 'flex' : 'none';
    clearTimeout(statusTimer);
    if (msg && ms) statusTimer = setTimeout(() => setStatus(''), ms);
  };
  const toast = (msg) => setStatus(msg, 3500);
  // Truoc phut 12 KHONG can thiep gi vao phat (user 2026-12-29: doan
  // ~3p giat, xoa code lam thay doi doan do, chi tua doan 15p):
  // watchdog/avsync/resync/auto-skip/nut skip deu tat trong vung nay,
  // tua cua user ap thang nhu trinh phat thuong.
  const NO_INTERVENE_BEFORE = 12 * 60;

  // ---- Overlay kieu Netflix: tren (quay lai + ten phim + tap moi nhat
  // + nut Tap), duoi (dieu khien phat), tu an khi dang xem ----
  const overlay = document.createElement('div');
  overlay.className = 'nf-overlay show';
  overlay.innerHTML = `
    <div class="nf-top">
      <a class="nf-back" href="${escHtml(backHref)}" title="Quay lại">←</a>
      <div class="nf-title"><b>${escHtml(title)}</b><span>${escHtml(epLabel)}</span></div>
      <div class="nf-top-right">
        ${latestInfo ? `<span class="nf-latest">🆕 ${escHtml(latestInfo)}</span>` : ''}
        ${episodes.length > 1 ? '<button type="button" class="nf-episodes-btn">☰ Tập</button>' : ''}
      </div>
    </div>
    <div class="nf-bottom">
      <div class="nf-seekrow">
        <input type="range" class="nf-seek" min="0" max="1000" value="0" aria-label="Tiến độ">
        <span class="nf-time">0:00</span>
      </div>
      <div class="nf-controls">
        <button type="button" class="nf-btn nf-play" title="Phát/Dừng (Space)">⏸</button>
        <button type="button" class="nf-btn nf-back10" title="Tua lại 10 giây">↺10</button>
        <button type="button" class="nf-btn nf-fwd10" title="Tua tới 10 giây">10↻</button>
        <span class="nf-volwrap"><button type="button" class="nf-btn nf-mute" title="Tắt/bật tiếng">${volumeSetting.muted ? '🔇' : '🔊'}</button>
          <input type="range" class="nf-volume" min="0" max="100" value="${Math.round(volumeSetting.volume * 100)}" aria-label="Âm lượng"></span>
        <span class="nf-epname">${escHtml(epLabel)}</span>
        <span class="nf-spacer"></span>
        <button type="button" class="skip-ad-btn" hidden>⏭ Bỏ qua quảng cáo</button>
        <button type="button" class="skip-ad-btn server-switch-btn" hidden>⇄ Thử server khác</button>
        <button type="button" class="skip-ad-btn retry-stream-btn" hidden>↻ Thử lại stream</button>
        <label class="autoskip-toggle" title="Tự động lọc/tua qua quảng cáo chèn trong phim">
          <input type="checkbox" ${autoSkip ? 'checked' : ''}><span>Tự bỏ quảng cáo</span>
        </label>
        <button type="button" class="nf-btn nf-speed" title="Tốc độ phát">1x</button>
        <button type="button" class="nf-btn nf-full" title="Toàn màn hình (F)">⛶</button>
      </div>
    </div>
    <aside class="nf-drawer" hidden>
      <div class="nf-drawer-head"><b>Danh sách tập</b>
        ${latestInfo ? `<span>${escHtml(latestInfo)}</span>` : ''}
        <button type="button" class="nf-drawer-close" title="Đóng (Esc)">✕</button></div>
      <div class="nf-ep-list">
        ${episodes.map((e, i) => `
        <button type="button" class="nf-ep ${e.current ? 'current' : ''}" data-ep="${i}">
          <span class="nf-ep-thumb">${e.thumb ? `<img src="${escHtml(e.thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}<i>${e.current ? '▶' : i + 1}</i></span>
          <span class="nf-ep-meta"><b>${escHtml(epDisplayName(e.name))}${e.isLatest ? ' <em class="nf-new">Mới</em>' : ''}</b>
            <small>${e.current ? 'Đang xem' : e.watched ? 'Đã xem' : 'Chưa xem'}${e.percent ? ` · ${e.percent}%` : ''}</small>
            ${e.percent ? `<span class="nf-ep-progress"><i style="width:${e.percent}%"></i></span>` : ''}
          </span>
        </button>`).join('')}
      </div>
    </aside>
    ${nextEpisode ? `<div class="nf-next" hidden>
      <small>Tập tiếp theo</small><b>${escHtml(dedupeTap(nextEpisode.label))}</b>
      <div><button type="button" class="nf-next-play">▶ Xem ngay (<span class="nf-next-count">8</span>)</button>
      <button type="button" class="nf-next-cancel">Huỷ</button></div>
    </div>` : ''}`;
  container.appendChild(overlay);
  const skipBtn = overlay.querySelector('.skip-ad-btn');
  const serverBtn = overlay.querySelector('.server-switch-btn');
  const retryBtn = overlay.querySelector('.retry-stream-btn');
  const toggle = overlay.querySelector('.autoskip-toggle input');
  const playBtn = overlay.querySelector('.nf-play');
  const seekBar = overlay.querySelector('.nf-seek');
  const timeEl = overlay.querySelector('.nf-time');
  const volumeBar = overlay.querySelector('.nf-volume');
  const drawer = overlay.querySelector('.nf-drawer');
  const nextCard = overlay.querySelector('.nf-next');
  let nextTimer = null;
  let nextCancelled = false;

  function toggleDrawer(force) {
    if (!drawer) return;
    drawer.hidden = force !== undefined ? !force : !drawer.hidden;
    drawer.setAttribute('aria-hidden', drawer.hidden ? 'true' : 'false');
    if (!drawer.hidden) {
      drawer.querySelector('.nf-ep.current')?.scrollIntoView({ block: 'center' });
      pokeOverlay(true);
    } else {
      pokeOverlay();
    }
  }
  // Bam vung video ngoai panel: dong panel, khong toggle play/pause.
  container.addEventListener('click', (e) => {
    if (!drawer || drawer.hidden) return;
    if (drawer.contains(e.target)) return;
    if (e.target.closest?.('.nf-episodes-btn')) return; // nut Tap tu toggle
    toggleDrawer(false);
    if (!e.target.closest?.('.nf-bottom,.nf-top')) {
      e.stopPropagation();
      e.preventDefault();
    }
  }, true);
  overlay.querySelector('.nf-episodes-btn')?.addEventListener('click', () => toggleDrawer());
  overlay.querySelector('.nf-drawer-close')?.addEventListener('click', () => toggleDrawer(false));
  overlay.querySelectorAll('.nf-ep').forEach((b) => b.addEventListener('click', () => {
    toggleDrawer(false);
    onSelectEpisode?.(Number(b.dataset.ep));
  }));

  // The tap tiep theo: hien khi con <=30s, so dem nguoc = so giay con
  // lai that va chi chay theo video dang phat (khong co timer rieng):
  // dung phim thi dung dem, tua lui xa khoi cuoi thi an the, khong bao
  // gio nhay tap som hon luc het tap. Bam Huy = khong tu chuyen tap
  // ke ca khi video chay het (ended). Xem ngay bam tay van duoc.
  function hideNextCard() {
    clearInterval(nextTimer); nextTimer = null;
    if (nextCard && !nextCard.hidden) { nextCard.hidden = true; pokeOverlay(); }
  }
  function updateNextCard() {
    if (!nextCard || nextCancelled) return;
    if (!video || !isFinite(video.duration) || video.duration <= 0) return;
    const remaining = video.duration - video.currentTime;
    if (video.currentTime <= 30 || remaining > 30) { hideNextCard(); return; }
    if (nextCard.hidden) { nextCard.hidden = false; pokeOverlay(true); }
    nextCard.querySelector('.nf-next-count').textContent =
      String(Math.max(0, Math.ceil(remaining)));
  }
  nextCard?.querySelector('.nf-next-play')?.addEventListener('click', () => {
    hideNextCard(); onNextEpisode?.();
  });
  nextCard?.querySelector('.nf-next-cancel')?.addEventListener('click', () => {
    nextCancelled = true; hideNextCard();
  });

  // Dang keo thanh tien do: chi xem truoc vi tri, tha tay moi tua mot
  // lan. Loi 1.2.6: moi su kien input deu set currentTime -> bao seek
  // tren CDN cham, va thanh giu focus nen syncControls khong cap nhat
  // nua (thanh dung yen trong khi phim chay tiep).
  let scrubbingSeek = false;
  // Gop cac lenh tua nhanh (bam +-10 / phim mui ten lien tuc) thanh mot
  // seek cuoi: moi seek rieng le tren CDN cham deu huy tai fragment dang
  // do, tua chong nhau lam audio/video mat dong bo (tieng chay truoc
  // hinh, loi user bao o 1.2.7). pendingSeekTarget la moc dich tich luy.
  let pendingSeekTarget = null;
  let pendingSeekTimer = null;
  // Tuan tu hoa seek (1.2.9): user bam +10s cach nhau 400-800ms tren
  // stream that van lech tieng-hinh rat nang ("lech di dau luon") du
  // da gop lenh 300ms o 1.2.8: moi lan bam la mot seek chong len seek
  // truoc chua xong (CDN cham, seeking keo dai), timestamp audio/video
  // cua TS that (PTS khong cung moc, discontinuity quang cao da loc)
  // tich luy lech qua tung lan. Chan tu lan tua thu 2-3: dang seeking
  // hoac dang buffer (readyState < 3) thi KHONG ap seek moi, chi don
  // moc dich; seek truoc xong + phat on dinh moi ap mot lan toi moc
  // cuoi. Bam bao nhieu lan cung chi thanh cac seek noi tiep sach.
  let seekBusySince = 0;
  const seekBusy = () => !!video && (video.seeking ||
    (startedPlaying && !video.paused && video.readyState < 3));
  function diagLog(msg) {
    try { window.kinphimDesktop?.logError?.(`[avsync] ${msg}`); } catch { /* bo qua */ }
    try { console.debug(`[avsync] ${msg}`); } catch { /* bo qua */ }
  }
  function applySeek(target) {
    if (!video || !isFinite(video.duration) || video.duration <= 0) return;
    const clamped = Math.min(Math.max(0, target), Math.max(0, video.duration - 0.1));
    if (Math.abs(clamped - video.currentTime) < 0.05) return;
    if (seekBusy() && Date.now() - seekBusySince < 4000) {
      pendingSeekTarget = clamped; // don moc, ap khi seek truoc xong
      syncControls();
      return;
    }
    seekBusySince = Date.now();
    video.currentTime = clamped;
    // KHONG goi hls.startLoad(target): ham do stopLoad() + reset
    // transmuxer moi lan tua, moc timestamp audio/video bi tinh lai
    // tung lan nen tua nhieu la lech tieng-hinh tich luy. hls.js tu
    // nghe su kien seeking va tai fragment o vi tri moi (ke ca dang
    // pause, buffer van nap truoc).
    syncControls();
  }
  function seekTo(sec, immediate = false) {
    if (!video || !isFinite(video.duration) || video.duration <= 0) return;
    // Vung truoc phut 12: tua thang, khong gop lenh/khong xep hang.
    if (video.currentTime < NO_INTERVENE_BEFORE && sec < NO_INTERVENE_BEFORE) {
      clearTimeout(pendingSeekTimer);
      pendingSeekTarget = null;
      video.currentTime = Math.min(Math.max(0, sec), Math.max(0, video.duration - 0.1));
      syncControls();
      return;
    }
    pendingSeekTarget = Math.min(Math.max(0, sec), Math.max(0, video.duration - 0.1));
    clearTimeout(pendingSeekTimer);
    if (immediate) {
      const target = pendingSeekTarget;
      pendingSeekTarget = null;
      applySeek(target);
      return;
    }
    pendingSeekTimer = setTimeout(() => {
      const target = pendingSeekTarget;
      pendingSeekTarget = null;
      if (target !== null) applySeek(target);
    }, 300);
    syncControls();
  }
  // Moc dich hien tai de tua tuong doi (+-10s) cong don dung khi bam
  // nhanh: currentTime chua kip cap nhat trong luc cho gop seek.
  const seekBase = () => pendingSeekTarget ?? video?.currentTime ?? 0;
  function syncControls() {
    if (!video) return;
    playBtn.textContent = video.paused ? '▶' : '⏸';
    const d = video.duration;
    if (isFinite(d) && d > 0) {
      if (!scrubbingSeek) {
        const shown = pendingSeekTarget ?? video.currentTime;
        seekBar.value = Math.round((shown / d) * 1000);
        timeEl.textContent = `${fmtClock(shown)} / -${fmtClock(d - shown)}`;
      }
      if (nextEpisode) updateNextCard();
    }
  }
  playBtn.addEventListener('click', () => {
    if (!video) return;
    if (video.paused) video.play().catch(() => {}); else video.pause();
  });
  overlay.querySelector('.nf-back10').addEventListener('click', () => {
    if (video) seekTo(seekBase() - 10);
  });
  overlay.querySelector('.nf-fwd10').addEventListener('click', () => {
    if (video) seekTo(seekBase() + 10);
  });
  seekBar.addEventListener('pointerdown', () => { scrubbingSeek = true; });
  seekBar.addEventListener('input', () => {
    scrubbingSeek = true;
    if (video && isFinite(video.duration)) {
      const preview = (Number(seekBar.value) / 1000) * video.duration;
      timeEl.textContent = `${fmtClock(preview)} / -${fmtClock(video.duration - preview)}`;
    }
  });
  seekBar.addEventListener('change', () => {
    scrubbingSeek = false;
    if (video && isFinite(video.duration)) {
      seekTo((Number(seekBar.value) / 1000) * video.duration, true);
    }
    seekBar.blur(); // tra focus de thanh tiep tuc chay theo phim
    pokeOverlay();
  });
  const muteBtn = overlay.querySelector('.nf-mute');
  function applyVolumeToVideo() {
    if (!video) return;
    applyingVolume = true;
    video.volume = volumeSetting.volume;
    video.muted = volumeSetting.muted;
    applyingVolume = false;
    volumeBar.value = Math.round(volumeSetting.volume * 100);
    muteBtn.textContent = volumeSetting.muted ? '🔇' : '🔊';
  }
  function saveVolume(volume, muted) {
    volumeSetting = { volume: Math.min(1, Math.max(0, volume)), muted: !!muted };
    setVolumeSetting(volumeSetting.volume, volumeSetting.muted);
    applyVolumeToVideo();
  }
  volumeBar.addEventListener('input', () => {
    const v = Number(volumeBar.value) / 100;
    saveVolume(v, v === 0);
  });
  muteBtn.addEventListener('click', () => {
    // Tat tieng giu nguyen muc volume; bat lai dung muc cu (0 thi len 0.5).
    if (volumeSetting.muted) {
      saveVolume(volumeSetting.volume > 0 ? volumeSetting.volume : 0.5, false);
    } else {
      saveVolume(volumeSetting.volume, true);
    }
  });
  const speeds = [1, 1.25, 1.5, 2, 0.75];
  let speedIdx = 0;
  const speedBtn = overlay.querySelector('.nf-speed');
  // Ap toc do da chon cho moi video moi (thu lai stream/fallback tao
  // video moi o 1x, nhan nut phai khop toc do that - loi 1.2.3).
  function applySpeedToVideo() {
    if (video) video.playbackRate = speeds[speedIdx];
    speedBtn.textContent = `${speeds[speedIdx]}x`;
  }
  speedBtn.addEventListener('click', () => {
    speedIdx = (speedIdx + 1) % speeds.length;
    applySpeedToVideo();
  });
  overlay.querySelector('.nf-full').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else container.requestFullscreen?.().catch(() => {});
  });

  const onKey = (e) => {
    if (destroyed || !container.isConnected) return;
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' && e.target !== seekBar && e.target !== volumeBar) return;
    if (tag === 'textarea' || tag === 'select') return;
    const k = e.key.toLowerCase();
    if (k === ' ' || k === 'k') { e.preventDefault(); playBtn.click(); pokeOverlay(); }
    // preventDefault: thanh tien do/am luong dang focus thi phim mui
    // ten tu nhay gia tri native + handler nay tua them 10s = tua doi.
    else if (k === 'arrowleft') { e.preventDefault(); if (video) seekTo(seekBase() - 10); pokeOverlay(); }
    else if (k === 'arrowright') {
      e.preventDefault();
      if (video) seekTo(seekBase() + 10);
      pokeOverlay();
    } else if (k === 'arrowup') {
      e.preventDefault();
      saveVolume(Math.min(1, volumeSetting.volume + 0.1), false); pokeOverlay();
    } else if (k === 'arrowdown') {
      e.preventDefault();
      const v = Math.max(0, volumeSetting.volume - 0.1);
      saveVolume(v, v === 0); pokeOverlay();
    } else if (k === 'f') overlay.querySelector('.nf-full').click();
    else if (k === 'e') toggleDrawer();
    else if (k === 'escape') toggleDrawer(false);
  };
  document.addEventListener('keydown', onKey);
  const nextAlternative = alternatives.find((a) => a && a.episode &&
    (a.episode.m3u8 || a.episode.embed));
  if (nextAlternative && onSwitchServer) {
    serverBtn.textContent = `⇄ Thử server ${nextAlternative.serverName || 'khác'}`;
    serverBtn.addEventListener('click', () => {
      setStatus(`Đang chuyển sang server ${nextAlternative.serverName || 'khác'}…`);
      onSwitchServer(nextAlternative.serverIndex);
    });
  }
  retryBtn.addEventListener('click', () => { start(); pokeOverlay(); });

  // ---- Tu an TOAN BO overlay (thanh tren + thanh duoi + con tro) ----
  // Loi 1.2.5 user bao: thanh dieu khien khong tu an. Nguyen nhan:
  // con tro dung yen tren thanh dieu khien, khi overlay mo di phan tu
  // duoi con tro thay doi -> Chromium ban mousemove tong hop (toa do
  // khong doi) -> pokeOverlay hien lai ngay, lap vo han. Cach sua:
  // chi coi la "di chuot" khi toa do doi that (>3px), va khi con tro
  // dang nam tren thanh tren/duoi/panel thi khong an giua chung.
  let pointerOnControls = false;
  let scrubbing = false;
  let lastMouse = null;
  const HIDE_AFTER_MS = 2800;
  function canAutoHide() {
    return mode === 'video' && video && !video.paused && !video.ended &&
      (!drawer || drawer.hidden) && (!nextCard || nextCard.hidden) &&
      !scrubbing && !pointerOnControls;
  }
  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (destroyed) return;
      if (canAutoHide()) {
        overlay.classList.remove('show');
        container.classList.add('nf-hide-cursor');
      } else if (mode === 'video' && video && !video.paused) {
        scheduleHide(); // dang bi chan (panel/keo/chuot tren thanh): doi tiep
      }
    }, HIDE_AFTER_MS);
  }
  function pokeOverlay(sticky = false) {
    overlay.classList.add('show');
    container.classList.remove('nf-hide-cursor');
    clearTimeout(hideTimer);
    if (sticky) return;
    scheduleHide();
  }
  container.addEventListener('mousemove', (e) => {
    if (lastMouse && Math.abs(e.clientX - lastMouse.x) <= 3 &&
        Math.abs(e.clientY - lastMouse.y) <= 3) return; // mousemove tong hop
    lastMouse = { x: e.clientX, y: e.clientY };
    pokeOverlay();
  });
  container.addEventListener('touchstart', () => pokeOverlay(), { passive: true });
  container.addEventListener('mouseleave', () => {
    pointerOnControls = false;
    if (canAutoHide()) scheduleHide();
  });
  // Con tro nam tren thanh tren/duoi/panel/the tap tiep: giu hien.
  overlay.querySelectorAll('.nf-top,.nf-bottom,.nf-drawer,.nf-next').forEach((el) => {
    el.addEventListener('mouseenter', () => { pointerOnControls = true; pokeOverlay(true); });
    el.addEventListener('mouseleave', () => { pointerOnControls = false; pokeOverlay(); });
  });
  // Dang keo thanh tien do/am luong: khong an giua chung.
  [seekBar, volumeBar].forEach((bar) => {
    bar.addEventListener('pointerdown', () => { scrubbing = true; pokeOverlay(true); });
    bar.addEventListener('input', () => pokeOverlay(true));
  });
  const onPointerUp = () => { if (scrubbing) { scrubbing = false; pokeOverlay(); } };
  document.addEventListener('pointerup', onPointerUp);
  // Bam phim bat ky: hien lai ngay.
  const onAnyKey = () => pokeOverlay();
  document.addEventListener('keydown', onAnyKey);
  pokeOverlay();

  toggle.addEventListener('change', () => {
    autoSkip = toggle.checked;
    setAutoSkipAds(autoSkip);
    toast(autoSkip
      ? 'Đã bật tự động bỏ qua đoạn quảng cáo quanh phút 15.'
      : 'Đã tắt tự động bỏ qua quảng cáo phút 15.');
    pokeOverlay();
  });

  function currentAdRange() {
    if (!video || filtered) return null;
    const t = video.currentTime;
    return adRanges.find((r) => r.start >= NO_INTERVENE_BEFORE &&
      t >= r.start - 0.5 && t < r.end - 0.3) || null;
  }
  function skipCurrentAd(manual) {
    const range = currentAdRange();
    if (range && video) {
      video.currentTime = Math.min(range.end + 0.1, (video.duration || range.end) - 0.1);
      toast('Đã bỏ qua quảng cáo');
      return true;
    }
    if (manual) {
      // Chi bo qua doan quang cao quanh phut 15 (yeu cau user
      // 2026-12-28): quang cao phut 3 phat binh thuong, nut nay
      // khong tua 30s bua nua.
      toast('Chỉ bỏ qua đoạn quảng cáo quanh phút 15.');
    }
    return false;
  }
  skipBtn.addEventListener('click', () => { skipCurrentAd(true); pokeOverlay(); });

  function refreshSkipButton() {
    // Chi hien khi dang o trong doan quang cao phut 15 (playlist goc
    // chua loc duoc doan do). Playlist da loc thi doan do khong con,
    // quang cao phut 3 giu nguyen nen khong hien nut o do.
    skipBtn.hidden = !(mode === 'video' && currentAdRange());
    if (!skipBtn.hidden) pokeOverlay();
  }

  function save() {
    if (mode !== 'video' || !video || !isFinite(video.duration) || video.duration <= 0) return;
    onProgress?.({ position: video.currentTime, duration: video.duration });
  }

  // keepBlobUrl: blob playlist sap phat KHONG duoc revoke. Loi 1.2.6:
  // start() tao blob da loc roi playHls() -> cleanupVideo() revoke
  // chinh blob do -> hls.js tai blob chet -> roi ve playlist goc +
  // auto-skip, nen quang cao chi duoc skip o khoang nhan dien duoc.
  function cleanupVideo(keepBlobUrl = null) {
    if (saveTimer) { clearInterval(saveTimer); saveTimer = null; }
    if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
    if (hls) { try { hls.destroy(); } catch { /* bo qua */ } hls = null; }
    if (blobUrl && blobUrl !== keepBlobUrl) {
      try { URL.revokeObjectURL(blobUrl); } catch { /* bo qua */ }
      blobUrl = null;
    }
    container.querySelectorAll('video,iframe').forEach((el) => el.remove());
    video = null;
  }

  // Stream server nay chet han: tu thu server khac cua cung phim truoc,
  // chi khi het server moi roi xuong embed / bao loi ro rang.
  let switchedServer = false;
  function failStream(reason) {
    if (destroyed || switchedServer) return;
    if (nextAlternative && onSwitchServer) {
      switchedServer = true;
      setStatus(`Server này không phát được — đang tự thử server ${nextAlternative.serverName || 'khác'}…`);
      setTimeout(() => { if (!destroyed) onSwitchServer(nextAlternative.serverIndex); }, 600);
      return;
    }
    showEmbed(reason);
  }

  function showEmbed(reason) {
    if (destroyed) return;
    if (!episode.embed) {
      mode = 'none';
      cleanupVideo();
      serverBtn.hidden = !(nextAlternative && onSwitchServer);
      retryBtn.hidden = !episode.m3u8;
      pokeOverlay();
      setStatus((reason || 'Không phát được tập này.') +
        ' Bấm "Thử lại stream trực tiếp"' +
        (nextAlternative ? ' hoặc "Thử server khác"' : '') + ' ở góc player.');
      return;
    }
    mode = 'embed';
    overlay.classList.add('nf-embed');
    cleanupVideo();
    const iframe = document.createElement('iframe');
    iframe.src = episode.embed;
    iframe.className = 'player-frame';
    iframe.allow = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
    iframe.allowFullscreen = true;
    // KHONG dung referrerPolicy 'no-referrer': nhieu CDN/embed chan hotlink
    // khi thieu Referer, hien khung trang 🚫 (loi that da gap). De mac dinh
    // cua trinh duyet/Electron gui Referer hop le.
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    container.insertBefore(iframe, overlay);
    skipBtn.hidden = true;
    // Khung embed trang khong tu bao loi duoc (cross-origin): luon hien
    // nut thoat ro rang thay vi de trang trang im lang.
    serverBtn.hidden = !(nextAlternative && onSwitchServer);
    retryBtn.hidden = !episode.m3u8;
    pokeOverlay();
    setStatus('Đang phát bằng trình phát nhúng (embed) — dự phòng cuối, có thể có quảng cáo ' +
      'và không lưu giây chính xác. Nếu khung trắng/không phát, bấm "Thử lại stream trực tiếp"' +
      (nextAlternative ? ' hoặc "Thử server khác"' : '') + '.', 12000);
    onProgress?.({ position: 0, duration: 0, embed: true });
  }

  // ---- Giam sat + tu dong bo lai tieng-hinh (1.2.9) ----
  // currentTime chay theo dong ho audio, mediaTime cua
  // requestVideoFrameCallback la moc frame hinh dang trinh chieu:
  // hieu so la do lech tieng-hinh do duoc. Binh thuong ~0-40ms.
  // Lech >250ms keo dai 1s (hoac >600ms ngay) khi dang phat on dinh
  // thi resync manh: tao lai hls instance tai vi tri hien tai
  // (transmuxer moi can lai PTS tu dau nhu luc moi mo phim, trang
  // thai user xac nhan la khong lech), giu nguyen vi tri + toc do.
  let currentHlsUrl = null;
  let currentOnFatal = null;
  let resyncCount = 0;
  let lastResyncAt = 0;
  let driftSince = 0;
  let driftGraceUntil = 0; // sau seek/noi lai: mediaTime co the lech tam thoi
  function hardResync(reason, drift) {
    if (destroyed || !video || !hls || !currentHlsUrl) return;
    const now = Date.now();
    if (now - lastResyncAt < 8000 || resyncCount >= 6) return;
    lastResyncAt = now; resyncCount += 1;
    const pos = video.currentTime;
    if (pos < NO_INTERVENE_BEFORE) return; // khong resync truoc phut 12
    const wasPaused = video.paused;
    diagLog(`resync #${resyncCount} reason=${reason} drift=${drift?.toFixed(3)} pos=${pos.toFixed(2)} rate=${video.playbackRate}`);
    try { hls.destroy(); } catch { /* bo qua */ }
    hls = createHls(currentOnFatal);
    hls.loadSource(currentHlsUrl);
    hls.attachMedia(video);
    const onManifest = () => {
      hls?.off(Hls.Events.MANIFEST_PARSED, onManifest);
      if (destroyed || !video) return;
      video.currentTime = pos;
      applySpeedToVideo();
      if (!wasPaused) video.play().catch(() => {});
    };
    hls.on(Hls.Events.MANIFEST_PARSED, onManifest);
  }
  function startAvSyncMonitor() {
    if (!video?.requestVideoFrameCallback) return;
    const v = video;
    const cb = (_now, meta) => {
      if (destroyed || video !== v) return;
      v.requestVideoFrameCallback(cb);
      if (v.currentTime < NO_INTERVENE_BEFORE ||
          v.paused || v.seeking || v.readyState < 3 || !startedPlaying ||
          Date.now() < driftGraceUntil) {
        driftSince = 0; return;
      }
      const drift = v.currentTime - meta.mediaTime;
      const ad = Math.abs(drift);
      if (ad > 0.6) { hardResync('drift-big', drift); driftSince = 0; return; }
      if (ad > 0.25) {
        if (!driftSince) driftSince = Date.now();
        else if (Date.now() - driftSince > 1000) {
          hardResync('drift-sustained', drift); driftSince = 0;
        }
      } else driftSince = 0;
    };
    v.requestVideoFrameCallback(cb);
  }
  function createHls(onFatal) {
    const instance = new Hls({
      enableWorker: true,
      maxBufferLength: 60,
      maxMaxBufferLength: 180,
      backBufferLength: 90, // tua lui gan khong phai tai lai
      startFragPrefetch: true,
      fragLoadingMaxRetry: 6,
      manifestLoadingMaxRetry: 2,
      // Khong ghi de maxBufferHole/nudge/highBufferWatchdog cua hls.js:
      // cac can thiep do cham ca doan phut 3 (giat), da xoa theo yeu
      // cau user 2026-12-29. Diem noi phut 15 giu discontinuity goc.
    });
    let recoveries = 0;
    instance.on(Hls.Events.ERROR, (_evt, data) => {
      if (!data.fatal || destroyed) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && recoveries < 2 && startedPlaying) {
        recoveries += 1;
        instance.startLoad();
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recoveries < 2 && startedPlaying) {
        recoveries += 1;
        instance.recoverMediaError();
      } else {
        onFatal?.();
      }
    });
    return instance;
  }

  // Phat mot URL HLS (blob da loc hoac playlist goc). onFatal: khi loi
  // khong cuu duoc truoc/sau khi phat.
  function playHls(url, onFatal) {
    currentHlsUrl = url;
    currentOnFatal = onFatal;
    cleanupVideo(url);
    overlay.classList.remove('nf-embed');
    mode = 'video';
    startedPlaying = false;
    video = document.createElement('video');
    video.className = 'player-video';
    video.controls = false; // dieu khien Netflix tu che o overlay
    video.autoplay = true;
    video.addEventListener('click', () => playBtn.click());
    video.addEventListener('dblclick', () => overlay.querySelector('.nf-full').click());
    video.playsInline = true;
    video.setAttribute('webkit-playsinline', 'true');
    container.insertBefore(video, overlay);
    applyVolumeToVideo();
    applySpeedToVideo();
    video.addEventListener('volumechange', () => {
      // App tu set khi tao video/chuyen tap: khong ghi de setting da luu.
      if (applyingVolume || destroyed) return;
      // User chinh bang duong khac (vd phim tat native): dong bo + luu.
      volumeSetting = { volume: video.volume, muted: video.muted };
      setVolumeSetting(video.volume, video.muted);
      volumeBar.value = Math.round(video.volume * 100);
      muteBtn.textContent = video.muted ? '🔇' : '🔊';
    });

    const isIOS = Capacitor.getPlatform() === 'ios' ||
      /iPad|iPhone|iPod/.test(navigator.userAgent);
    const nativeHls = video.canPlayType('application/vnd.apple.mpegurl');

    if ((isIOS && nativeHls) || (!Hls.isSupported() && nativeHls)) {
      video.src = url;
    } else if (Hls.isSupported()) {
      hls = createHls(onFatal);
      hls.loadSource(url);
      hls.attachMedia(video);
    } else {
      onFatal?.();
      return;
    }

    video.addEventListener('loadedmetadata', () => {
      applySpeedToVideo();
      if (resumeAt > 10 && video.duration > 0 && resumeAt < video.duration * 0.95) {
        video.currentTime = resumeAt;
      }
      video.play().catch(() => { /* trinh duyet chan autoplay: nguoi dung bam play */ });
    });
    video.addEventListener('playing', () => {
      startedPlaying = true;
      serverBtn.hidden = true;
      retryBtn.hidden = true;
      onPlaying?.();
    });
    video.addEventListener('error', () => {
      if (!destroyed && mode === 'video' && !startedPlaying) onFatal?.();
    }, true);
    video.addEventListener('timeupdate', () => {
      refreshSkipButton();
      syncControls();
      if (autoSkip && currentAdRange()) skipCurrentAd(false);
    });
    video.addEventListener('play', () => { syncControls(); pokeOverlay(); });
    video.addEventListener('pause', () => { save(); syncControls(); pokeOverlay(true); });
    video.addEventListener('seeked', () => {
      driftGraceUntil = Date.now() + 4000;
      // Sau moi seek, toc do phat phai dung muc user chon: Chromium
      // doi khi giu playbackRate cu sau seek/buffering lam tieng-hinh
      // chay lech nhip so voi nhan toc do.
      applySpeedToVideo();
      save(); syncControls();
      // Seek vua xong ma con moc dich don lai (user bam tiep trong luc
      // seeking): doi phat on dinh 250ms roi ap mot lan duy nhat.
      if (pendingSeekTarget !== null) {
        clearTimeout(pendingSeekTimer);
        pendingSeekTimer = setTimeout(() => {
          const target = pendingSeekTarget;
          pendingSeekTarget = null;
          if (target !== null && !destroyed) applySeek(target);
        }, 250);
      }
    });
    startAvSyncMonitor();
    video.addEventListener('ratechange', () => {
      if (!destroyed && video.playbackRate !== speeds[speedIdx]) applySpeedToVideo();
    });
    video.addEventListener('loadedmetadata', syncControls);
    video.addEventListener('ended', () => {
      save();
      // Co tap tiep theo: chi tu chuyen khi user chua bam Huy.
      // Da Huy thi dung yen o cuoi tap, khong goi onEnded (noi cung
      // chuyen tap) nua.
      if (nextEpisode) {
        hideNextCard();
        if (!nextCancelled) (onNextEpisode || onEnded)?.();
      } else {
        onEnded?.();
      }
    });

    // Watchdog chong dung hinh (1.3.1): dang play ma currentTime khong
    // tien >3s (ket lo hong buffer diem noi quang cao/segment loi) thi
    // tu khoi phuc leo thang: nudge nhe -> recoverMediaError/startLoad
    // -> tao lai hls tai vi tri hien tai. Khong de dung mai mot cho.
    {
      const v = video;
      let lastT = -1; let lastAdvanceAt = Date.now(); let stallStep = 0;
      stallTimer = setInterval(() => {
        if (destroyed || video !== v || mode !== 'video') return;
        if (v.currentTime < NO_INTERVENE_BEFORE ||
            v.paused || v.seeking || !startedPlaying || v.ended) {
          lastT = v.currentTime; lastAdvanceAt = Date.now(); stallStep = 0; return;
        }
        if (Math.abs(v.currentTime - lastT) > 0.05) {
          lastT = v.currentTime; lastAdvanceAt = Date.now(); stallStep = 0; return;
        }
        const stuckMs = Date.now() - lastAdvanceAt;
        if (stuckMs < 3000) return;
        stallStep += 1;
        diagLog(`stall step=${stallStep} pos=${v.currentTime.toFixed(2)} readyState=${v.readyState}`);
        driftGraceUntil = Date.now() + 4000;
        if (stallStep === 1) {
          try { v.currentTime = v.currentTime + 0.1; } catch { /* bo qua */ }
          v.play().catch(() => {});
        } else if (stallStep === 2 && hls) {
          try { hls.recoverMediaError(); } catch { /* bo qua */ }
          try { hls.startLoad(); } catch { /* bo qua */ }
          v.play().catch(() => {});
        } else {
          hardResync('stall', 0);
          stallStep = 0;
        }
        lastAdvanceAt = Date.now();
      }, 1000);
    }
    saveTimer = setInterval(() => { if (video && !video.paused) save(); }, 5000);
    refreshSkipButton();
  }

  const onVisibility = () => { if (document.hidden) save(); };
  document.addEventListener('visibilitychange', onVisibility);

  async function start() {
    switchedServer = false;
    serverBtn.hidden = true;
    retryBtn.hidden = true;
    if (!episode.m3u8) { failStream('Tập này không có link stream trực tiếp.'); return; }
    setStatus('Đang tải phim…');
    const viaProxy = isElectronProxy();
    // Electron: lay playlist goc qua main process (IP may user + Referer),
    // khong vuong CORS/CDN chan nhu ban web.
    const fetchText = viaProxy
      ? async (url) => {
          const res = await fetch(proxyStreamUrl(url, true));
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.text();
        }
      : httpGetText;
    // Playlist goc (chua loc) cung di qua proxy de segment khong cham CDN.
    const originalUrl = viaProxy ? proxyStreamUrl(episode.m3u8) : episode.m3u8;
    let prepared = null;
    try {
      prepared = await prepareAdFreeStream(episode.m3u8, fetchText);
    } catch { prepared = null; }
    if (destroyed) return;
    setStatus('');

    if (prepared && prepared.playlist && prepared.removedCount > 0) {
      adRanges = prepared.adRanges || [];
      filtered = true;
      // Electron: rewrite segment qua proxy roi moi tao blob.
      const playlistText = viaProxy
        ? rewritePlaylistToProxy(prepared.playlist)
        : prepared.playlist;
      if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch { /* bo qua */ } }
      blobUrl = URL.createObjectURL(
        new Blob([playlistText], { type: 'application/vnd.apple.mpegurl' }));
      // Khong toast luc mo phim: chi thong bao khi that su tua qua
      // doan phut 15 o duong phat goc.
      const filteredBlob = blobUrl;
      playHls(filteredBlob, () => {
        // Blob khong phat duoc (vd AVPlayer tren iOS): phat goc + auto-skip.
        if (destroyed) return;
        if (startedPlaying) { failStream('Stream bị ngắt giữa chừng.'); return; }
        filtered = false;
        toast('Sẽ tự tua qua đoạn quảng cáo quanh phút 15.');
        playHls(originalUrl, () =>
          failStream('Link stream trực tiếp lỗi ở server này.'));
      });
      return;
    }

    // Khong loc duoc playlist: phat goc (qua proxy neu Electron), nut skip
    // tay van co; auto-skip chi hoat dong khi biet khoang quang cao.
    filtered = false;
    adRanges = prepared?.adRanges || [];
    playHls(originalUrl, () =>
      failStream('Link stream trực tiếp lỗi ở server này.'));
  }

  start();

  return {
    get mode() { return mode; },
    forceEmbed() { showEmbed(); },
    skipAd() { return skipCurrentAd(true); },
    destroy() {
      destroyed = true;
      save();
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('keydown', onAnyKey);
      document.removeEventListener('pointerup', onPointerUp);
      clearTimeout(hideTimer);
      clearTimeout(pendingSeekTimer);
      clearTimeout(statusTimer);
      clearInterval(nextTimer);
      cleanupVideo();
      container.classList.remove('nf-hide-cursor');
      container.innerHTML = '';
    }
  };
}
