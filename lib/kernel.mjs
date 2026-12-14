import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { binDir } from './store.mjs';

const RELEASES_URL = 'https://github.com/MetaCubeX/mihomo/releases/latest';
const LATEST_API_URL = 'https://api.github.com/repos/MetaCubeX/mihomo/releases/latest';

function defaultExeName() {
  return process.platform === 'win32' ? 'mihomo.exe' : 'mihomo';
}

function managedExePath() {
  return path.join(binDir(), defaultExeName());
}

/** Return manual download guidance for the user's current OS/architecture. */
export function manualDownloadInfo() {
  const p = process.platform;
  const a = process.arch;
  let assetPattern = 'mihomo-linux-amd64-v*.gz';
  if (p === 'win32') {
    assetPattern =
      a === 'arm64' ? 'mihomo-windows-arm64-v*.zip' : 'mihomo-windows-amd64-compatible-v*.zip（或 mihomo-windows-amd64-v*.zip）';
  } else if (p === 'darwin') {
    assetPattern = a === 'arm64' ? 'mihomo-darwin-arm64-v*.gz' : 'mihomo-darwin-amd64-compatible-v*.gz';
  } else if (p === 'linux' && a === 'arm64') {
    assetPattern = 'mihomo-linux-arm64-v*.gz';
  }

  return {
    releasesUrl: RELEASES_URL,
    assetPattern,
    targetPath: managedExePath(),
    targetDir: binDir(),
  };
}

/** Verify a mihomo binary by checking file status and executing `-v`. */
export function probeKernel(exePath) {
  const cleaned = String(exePath || '').trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return { ok: false, path: '', version: '', error: '路径为空' };

  let st;
  try {
    st = fs.statSync(cleaned);
  } catch {
    return { ok: false, path: cleaned, version: '', error: '文件不存在' };
  }
  if (!st.isFile()) return { ok: false, path: cleaned, version: '', error: '指定路径不是文件' };

  const res = spawnSync(cleaned, ['-v'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  if (res.error) {
    return { ok: false, path: cleaned, version: '', error: `无法执行内核: ${res.error.message}` };
  }
  const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  if (res.status !== 0 && !/mihomo|clash/i.test(out)) {
    return { ok: false, path: cleaned, version: '', error: `内核返回异常状态码 ${res.status}` };
  }
  const firstLine = out.split(/\r?\n/).find((l) => l.trim()) || 'mihomo';
  const verMatch = firstLine.match(/v\d+\.\d+\.\d+[^\s]*/i);
  return {
    ok: true,
    path: cleaned,
    version: verMatch ? verMatch[0] : firstLine.slice(0, 60),
    fullVersion: firstLine,
    error: '',
  };
}

function commonKernelCandidates() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || '';
    const progData = process.env.ProgramData || 'C:\\ProgramData';
    const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      path.join(progData, 'clash-verge-service', 'cores', 'verge-mihomo.exe'),
      path.join(pf, 'Clash Verge', 'verge-mihomo.exe'),
      path.join(pf, 'Clash Verge', 'resources', 'sidecar', 'mihomo.exe'),
      ...(pf86
        ? [
            path.join(pf86, 'Clash Verge', 'verge-mihomo.exe'),
            path.join(pf86, 'Clash Verge', 'resources', 'sidecar', 'mihomo.exe'),
          ]
        : []),
      path.join(localApp, 'Programs', 'Clash Verge', 'verge-mihomo.exe'),
      path.join(localApp, 'Programs', 'Clash Verge', 'resources', 'sidecar', 'mihomo.exe'),
      path.join(localApp, 'Programs', 'mihomo-party', 'resources', 'sidecar', 'mihomo.exe'),
      path.join(localApp, 'Programs', 'Clash Party', 'resources', 'sidecar', 'mihomo.exe'),
    ];
  }
  return ['/usr/local/bin/mihomo', '/usr/bin/mihomo', '/opt/homebrew/bin/mihomo'];
}

/**
 * Detect an available mihomo binary in priority order:
 * customPath -> env MIHOMO_EXE -> plugin-managed bin -> common system locations.
 */
export function detectKernel(store) {
  const manualDownload = manualDownloadInfo();
  const checked = new Set();
  const slots = [];

  const pushSlot = (p, source) => {
    const val = String(p || '').trim();
    if (!val) return;
    const norm = process.platform === 'win32' ? val.toLowerCase() : val;
    if (checked.has(norm)) return;
    checked.add(norm);
    slots.push({ path: val, source });
  };

  pushSlot(store?.kernel?.customPath, 'custom');
  pushSlot(process.env.MIHOMO_EXE, 'env');
  pushSlot(store?.kernel?.autoDownloadedPath, 'managed');
  pushSlot(managedExePath(), 'managed');
  for (const c of commonKernelCandidates()) pushSlot(c, 'detected');

  let active = null;
  const candidates = [];
  for (const s of slots) {
    const p = probeKernel(s.path);
    if (p.ok) {
      candidates.push({ path: p.path, version: p.version, source: s.source });
      if (!active) active = { ...p, source: s.source };
    }
  }

  return {
    found: !!active,
    path: active ? active.path : '',
    version: active ? active.version : '',
    source: active ? active.source : '',
    candidates,
    manualDownload,
  };
}

/** Validate and save a user-specified kernel path (supports file or directory). */
export function setCustomKernel(store, inputPath) {
  let target = String(inputPath || '').trim().replace(/^["']|["']$/g, '');
  if (!target) {
    store.kernel.customPath = '';
    return { cleared: true, ok: true, path: '', version: '' };
  }

  try {
    if (fs.statSync(target).isDirectory()) {
      const names =
        process.platform === 'win32' ? ['mihomo.exe', 'verge-mihomo.exe'] : ['mihomo'];
      const hit = names.map((n) => path.join(target, n)).find((p) => {
        try { return fs.statSync(p).isFile(); } catch { return false; }
      });
      if (hit) target = hit;
    }
  } catch { /* let probeKernel report missing file */ }

  const probe = probeKernel(target);
  if (!probe.ok) throw new Error(`内核校验失败（${probe.error}）：${target}`);

  store.kernel.customPath = probe.path;
  return probe;
}

function pickReleaseAsset(assets) {
  if (!Array.isArray(assets)) return null;
  const names = assets.map((a) => ({ name: String(a.name || ''), url: a.browser_download_url || '' }));

  if (process.platform === 'win32') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const isWantedZip = (n) =>
      n.endsWith('.zip') &&
      n.includes(`windows-${arch}`) &&
      !/go120|v1|v2|v3|alpha|cgo/i.test(n);
    const compatible = names.find((a) => isWantedZip(a.name) && a.name.includes('compatible'));
    if (compatible) return compatible;
    const standard = names.find((a) => isWantedZip(a.name));
    if (standard) return standard;
    return names.find((a) => a.name.endsWith('.zip') && a.name.includes(`windows-${arch}`)) || null;
  }

  const plat = process.platform === 'darwin' ? 'darwin' : 'linux';
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const isWantedGz = (n) =>
    n.endsWith('.gz') &&
    !n.endsWith('.tar.gz') &&
    n.includes(`${plat}-${arch}`) &&
    !/go120|v1|v2|v3|alpha/i.test(n);
  return (
    names.find((a) => isWantedGz(a.name) && a.name.includes('compatible')) ||
    names.find((a) => isWantedGz(a.name)) ||
    names.find((a) => a.name.endsWith('.gz') && a.name.includes(`${plat}-${arch}`)) ||
    null
  );
}

function findExeInDir(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findExeInDir(full);
      if (nested) return nested;
    } else if (entry.isFile() && /\.exe$/i.test(entry.name)) {
      return full;
    }
  }
  return null;
}

/** Download the latest official MetaCubeX/mihomo binary into plugin's binDir. */
export async function downloadKernel(store, opts = {}) {
  const info = manualDownloadInfo();
  const timeoutMs = opts.timeoutMs || 25000;
  let release;
  try {
    const resp = await fetch(LATEST_API_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'magpie-mihomo-proxy/0.1.3',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    release = await resp.json();
  } catch (err) {
    throw new Error(
      `无法访问 GitHub 获取最新 mihomo 版本（${err?.message || err}）。可手动前往 ${info.releasesUrl} 下载 ${info.assetPattern} 并解压到 ${info.targetPath}`,
    );
  }

  const asset = pickReleaseAsset(release?.assets);
  if (!asset || !asset.url) {
    throw new Error(`未找到匹配当前系统的安装包，请前往 ${info.releasesUrl} 手动下载`);
  }

  const targetDir = binDir();
  fs.mkdirSync(targetDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mihomo-dl-'));
  const archivePath = path.join(tmpDir, asset.name);
  const destPath = managedExePath();

  try {
    const dl = await fetch(asset.url, {
      headers: { 'User-Agent': 'magpie-mihomo-proxy/0.1.3' },
      signal: AbortSignal.timeout(120000),
    });
    if (!dl.ok) throw new Error(`下载返回 HTTP ${dl.status}`);
    const buf = Buffer.from(await dl.arrayBuffer());
    if (buf.length < 1024 * 1024) throw new Error('下载文件过小，可能不完整');
    fs.writeFileSync(archivePath, buf);

    let stagedPath = '';
    if (asset.name.endsWith('.zip')) {
      const extractDir = path.join(tmpDir, 'out');
      fs.mkdirSync(extractDir, { recursive: true });
      const ps = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 45000 },
      );
      if (ps.status !== 0) throw new Error(`解压失败: ${ps.stderr || ps.stdout}`);
      const extractedExe = findExeInDir(extractDir);
      if (!extractedExe) throw new Error('压缩包内未找到 .exe 内核文件');
      stagedPath = extractedExe;
    } else if (asset.name.endsWith('.gz')) {
      const raw = zlib.gunzipSync(buf);
      stagedPath = path.join(tmpDir, defaultExeName());
      fs.writeFileSync(stagedPath, raw);
      fs.chmodSync(stagedPath, 0o755);
    } else {
      throw new Error(`不支持的安装包格式: ${asset.name}`);
    }

    const probe = probeKernel(stagedPath);
    if (!probe.ok) throw new Error(`下载后校验失败: ${probe.error}`);

    if (typeof opts.beforeReplace === 'function') {
      await opts.beforeReplace(destPath);
    }
    fs.copyFileSync(stagedPath, destPath);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(destPath, 0o755); } catch {}
    }

    store.kernel.autoDownloadedPath = destPath;
    return {
      ok: true,
      path: destPath,
      version: probe.version,
      tag: release.tag_name || probe.version,
      assetName: asset.name,
    };
  } catch (err) {
    throw new Error(
      `自动下载 mihomo 失败（${err?.message || err}）。可手动前往 ${info.releasesUrl} 下载 ${info.assetPattern} 并放到 ${info.targetPath}`,
    );
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}
