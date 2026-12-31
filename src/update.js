// Tu cap nhat qua GitHub Releases mien phi:
//   - Muse day source len repo public, GitHub Actions (windows-latest)
//     tu build KinPhim.exe va dang Release tag v<version> kem asset
//     KinPhim.exe + KinPhim.exe.sha256.
//   - App doc https://api.github.com/repos/<owner>/<repo>/releases/latest,
//     so tag_name voi version hien tai, tai asset KinPhim.exe va kiem tra
//     dung luong + SHA256 + PE hop le truoc khi thay exe cu.
// Repo da cau hinh san ben duoi; user van doi duoc trong Cai dat.
export const APP_VERSION = '1.3.4';
export const GITHUB_REPO_DEFAULT = 'baohieu5112001/kinphim';
const REPO_KEY = 'kinphim_github_repo_v1';

export function getGithubRepo() {
  try {
    return (localStorage.getItem(REPO_KEY) || GITHUB_REPO_DEFAULT || '').trim();
  } catch { return GITHUB_REPO_DEFAULT; }
}
export function setGithubRepo(v) {
  try { localStorage.setItem(REPO_KEY, String(v || '').trim()); } catch { /* bo qua */ }
}
// Chap nhan "owner/repo", URL github.com/owner/repo(.git) -> "owner/repo"
export function parseRepo(input) {
  const s = String(input || '').trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/\.git$/i, '').replace(/\/+$/, '');
  const m = s.match(/^([\w.-]+)\/([\w.-]+)$/);
  return m ? `${m[1]}/${m[2]}` : '';
}
// So sanh version dang "1.3.4" / "v1.3.4": tra 1 neu a>b, -1 neu a<b, 0 bang.
export function compareVersions(a, b) {
  const pa = String(a).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}
export const releasesLatestUrl = (repo) =>
  `https://api.github.com/repos/${repo}/releases/latest`;

// Boc Release JSON cua GitHub thanh thong tin cap nhat. Tra null neu
// tag khong moi hon ban hien tai; nem loi tieng Viet neu thieu asset.
export function parseRelease(feed, currentVersion = APP_VERSION) {
  const version = String(feed?.tag_name || '').replace(/^v/i, '').trim();
  if (!version) throw new Error('Release trên GitHub chưa ghi tag version (VD "v1.3.5").');
  if (compareVersions(version, currentVersion) <= 0) return null;
  const assets = Array.isArray(feed.assets) ? feed.assets : [];
  const exe = assets.find((a) => a && a.name === 'KinPhim.exe');
  if (!exe || !/^https:\/\//i.test(exe.browser_download_url || '')) {
    throw new Error(`Release KinPhim ${version} chưa có file KinPhim.exe để tải.`);
  }
  const checksum = assets.find((a) => a && a.name === 'KinPhim.exe.sha256');
  return {
    version,
    notes: String(feed.body || '').slice(0, 600),
    asset: {
      name: 'KinPhim.exe',
      url: exe.browser_download_url,
      size: Number(exe.size) || 0,
      sha256: ''
    },
    checksumUrl: checksum && /^https:\/\//i.test(checksum.browser_download_url || '')
      ? checksum.browser_download_url : ''
  };
}

// Kiem tra ban moi qua GitHub Releases API. Tra null neu da moi nhat;
// nem loi tieng Viet neu repo chua co Release hoac mang loi.
export async function checkForUpdate(repoInput, fetchFn = fetch) {
  const repo = parseRepo(repoInput) || GITHUB_REPO_DEFAULT;
  const res = await fetchFn(releasesLatestUrl(repo), {
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    cache: 'no-store'
  });
  if (res.status === 404) {
    throw new Error(`Repo "${repo}" chưa có bản phát hành nào trên GitHub. Muse sẽ đăng bản mới lên đó.`);
  }
  if (!res.ok) throw new Error(`GitHub trả lỗi HTTP ${res.status}. Thử lại sau.`);
  const info = parseRelease(await res.json());
  if (!info) return null;
  // Lay SHA256 tu asset checksum neu Release co dinh kem; loi o buoc nay
  // thi van cap nhat duoc nho kiem tra dung luong + PE o main process.
  if (info.checksumUrl) {
    try {
      const cres = await fetchFn(info.checksumUrl, { cache: 'no-store' });
      if (cres.ok) {
        const m = String(await cres.text()).match(/[0-9a-f]{64}/i);
        if (m) info.asset.sha256 = m[0].toLowerCase();
      }
    } catch { /* khong co checksum thi bo qua */ }
  }
  delete info.checksumUrl;
  return info;
}
