import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { atomicWriteText, dataDir, magpieDir } from './store.mjs';

export function providersPath() {
  return path.join(magpieDir(), 'providers.json');
}

export function loginsPath() {
  return path.join(magpieDir(), 'logins.json');
}

export function settingsPath() {
  return path.join(magpieDir(), 'settings.json');
}

export function quotasPath() {
  return path.join(magpieDir(), 'quotas.json');
}

export function limitNoticesPath() {
  return path.join(magpieDir(), 'limit-notices.json');
}

export function restoreSnapshotPath() {
  return path.join(dataDir(), 'restore-snapshot.json');
}

function readJsonSafe(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function readJsonStrict(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`配置文件格式无效: ${file}`);
  }
  return data;
}

export function readProviders() {
  const file = providersPath();
  const data = readJsonSafe(file, null);
  if (!data || !Array.isArray(data.providers)) {
    throw new Error(`无法读取 Magpie 供应商配置: ${file}`);
  }
  return data;
}

export function writeProviders(data) {
  atomicWriteText(providersPath(), JSON.stringify(data, null, 2) + '\n');
}

export function accountKey(user) {
  return String(user || '').trim().toLowerCase();
}

function sleepSyncMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* short backoff for concurrent file writes */ }
}

function isPluginManagedProxyUrl(val) {
  if (typeof val !== 'string' || !val) return false;
  try {
    const u = new URL(val);
    const uname = decodeURIComponent(u.username || '');
    return (
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
      (uname.startsWith('u-') || uname.startsWith('a-'))
    );
  } catch {
    return false;
  }
}

function readLoginsSafe() {
  const file = loginsPath();
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (Array.isArray(parsed)) return { logins: parsed, ok: true };
      return { logins: [], ok: false };
    } catch (err) {
      if (err?.code === 'ENOENT') return { logins: [], ok: true };
      if (attempt < 2) sleepSyncMs(20);
    }
  }
  return { logins: [], ok: false };
}

function isPhantomAccount(providerId, user, providerNames) {
  const u = String(user || '').trim();
  if (!u) return true;
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s_\-.]/g, '');
  const nu = norm(u);
  if (nu === norm(providerId)) return true;
  const display = providerNames[providerId];
  if (display && nu === norm(display)) return true;
  return false;
}

function maskKeyDisplay(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return '';
  if (s.length <= 10) return `${s.slice(0, 2)}***${s.slice(-2)}`;
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/**
 * List Magpie providers (with `codex` sorted first) and their assignable accounts.
 */
export function listProvidersWithAccounts() {
  let data;
  try {
    data = readProviders();
  } catch {
    return { providers: [], hasRestore: false, loginsOk: false };
  }

  const providerNames = {};
  for (const p of data.providers) providerNames[p.id] = p.name || p.id;

  const { logins, ok: loginsOk } = readLoginsSafe();
  const accountsByProvider = new Map();
  const seenByProvider = new Map();

  const addAccount = (providerId, keyRaw, label, kind, extra = {}) => {
    const key = accountKey(keyRaw);
    if (!providerId || !key) return;
    if (isPhantomAccount(providerId, keyRaw, providerNames)) return;
    if (!seenByProvider.has(providerId)) seenByProvider.set(providerId, new Set());
    const seen = seenByProvider.get(providerId);
    if (seen.has(key)) return;
    seen.add(key);
    if (!accountsByProvider.has(providerId)) accountsByProvider.set(providerId, []);
    accountsByProvider.get(providerId).push({
      providerId,
      key,
      label: label || keyRaw,
      kind,
      on: extra.on !== false,
      plan: extra.plan || '',
      proxy: extra.proxy || '',
    });
  };

  if (Array.isArray(logins)) {
    for (const l of logins) {
      const pid = String(l.home || l.agent || '').replace(/^plugin:/, '').split('#')[0];
      const user = l.user || l.email || l.name || '';
      const pObj = data.providers.find((x) => x.id === pid);
      const savedProxy = pObj?.accountProxies?.[accountKey(user)] || '';
      addAccount(pid, user, user, 'account', {
        on: l.on !== false,
        plan: l.plan || '',
        proxy: savedProxy,
      });
    }
  }

  for (const p of data.providers) {
    for (const k of p.keys || []) {
      if (k && typeof k === 'object' && k.id) {
        const key = accountKey(k.id);
        addAccount(p.id, k.id, k.name || k.id, 'key', {
          proxy: p.accountProxies?.[key] || '',
        });
      } else if (typeof k === 'string') {
        const key = accountKey(k);
        addAccount(p.id, k, maskKeyDisplay(k), 'key', {
          proxy: p.accountProxies?.[key] || '',
        });
      }
    }
  }

  const providers = data.providers.map((p) => {
    const accounts = accountsByProvider.get(p.id) || [];
    for (const a of accounts) {
      if (!a.proxy && p.accountProxies?.[a.key]) a.proxy = p.accountProxies[a.key];
    }
    return {
      id: p.id,
      name: p.name || p.id,
      proxy: p.proxy || '',
      accountProxies: p.accountProxies || {},
      off: !!p.off,
      accounts,
    };
  });

  providers.sort((a, b) => {
    const aCodex = a.id.toLowerCase().includes('codex') ? 0 : 1;
    const bCodex = b.id.toLowerCase().includes('codex') ? 0 : 1;
    if (aCodex !== bCodex) return aCodex - bCodex;
    if (a.off !== b.off) return a.off ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  const snap = readJsonSafe(restoreSnapshotPath(), { before: {}, globalBefore: null });
  const hasRestore =
    (!!snap?.before && Object.keys(snap.before).length > 0) ||
    !!snap?.globalBefore;
  return { providers, hasRestore, loginsOk };
}

/**
 * Remove stale plugin-managed entries in `providers.json -> accountProxies`
 * for accounts that no longer exist in Magpie. Non-plugin proxies are left untouched.
 */
export function pruneRemovedAccountProxies(validKeysByProvider) {
  if (!validKeysByProvider || typeof validKeysByProvider.get !== 'function') return 0;
  let data;
  try {
    data = readProviders();
  } catch {
    return 0;
  }

  let pruned = 0;
  for (const p of data.providers) {
    if (!p || !p.id || !p.accountProxies || typeof p.accountProxies !== 'object') continue;
    if (!validKeysByProvider.has(p.id)) continue;
    const valid = validKeysByProvider.get(p.id);
    for (const [k, v] of Object.entries(p.accountProxies)) {
      if (!valid.has(accountKey(k)) && isPluginManagedProxyUrl(v)) {
        delete p.accountProxies[k];
        pruned++;
      }
    }
    if (Object.keys(p.accountProxies).length === 0) {
      delete p.accountProxies;
    }
  }

  if (pruned > 0) writeProviders(data);
  return pruned;
}

/**
 * Apply provider-level or per-account proxy URLs into Magpie's providers.json,
 * keeping a pre-edit snapshot for one-click restore. Re-reads providers.json
 * right before writing to minimize any race with Magpie writes.
 */
export function applyProviderBindings(providerId, { perAccount, proxyUrl, accountUrls = {} }) {
  const snap = readJsonSafe(restoreSnapshotPath(), { before: {}, appliedAt: null });
  const before = { ...(snap.before || {}) };
  const needSnapshot = !(providerId in before);

  // Minimize read-modify-write window against concurrent Magpie edits to providers.json
  const data = readProviders();
  const p = data.providers.find((x) => x.id === providerId);
  if (!p) throw new Error(`Magpie 中找不到供应商: ${providerId}`);

  if (needSnapshot) {
    before[providerId] = {
      proxy: p.proxy,
      accountProxies: p.accountProxies ? { ...p.accountProxies } : undefined,
      hadProxy: Object.prototype.hasOwnProperty.call(p, 'proxy'),
      hadAccountProxies: Object.prototype.hasOwnProperty.call(p, 'accountProxies'),
    };
  }

  if (proxyUrl !== undefined) {
    p.proxy = proxyUrl === '' ? '' : proxyUrl;
  }

  if (perAccount) {
    const merged = { ...(p.accountProxies || {}) };
    for (const [k, v] of Object.entries(accountUrls || {})) {
      const key = accountKey(k);
      if (!key) continue;
      if (!v) delete merged[key];
      else merged[key] = v;
    }
    if (Object.keys(merged).length > 0) p.accountProxies = merged;
    else delete p.accountProxies;
  } else {
    delete p.accountProxies;
  }

  const out = { id: p.id, proxy: p.proxy || '', accountProxies: p.accountProxies || {} };
  writeProviders(data);

  atomicWriteText(
    restoreSnapshotPath(),
    JSON.stringify({ ...snap, before, appliedAt: new Date().toISOString() }, null, 2) + '\n',
  );
  return out;
}

function findMagpieCli() {
  if (process.env.MAGPIE_NO_CLI === '1') return null;
  const candidates = [];
  if (process.env.MAGPIE_CLI) candidates.push(process.env.MAGPIE_CLI);
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || '';
    const localApp = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf, 'magpie', 'magpie.com'),
      ...(pf86 ? [path.join(pf86, 'magpie', 'magpie.com')] : []),
      ...(localApp ? [path.join(localApp, 'Programs', 'magpie', 'magpie.com')] : []),
    );
  }
  for (const p of candidates) {
    if (!p) continue;
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch { /* ignore */ }
  }
  return process.platform === 'win32' ? 'magpie.com' : 'magpie';
}

function setMagpieSetting(key, value, { reset = false } = {}) {
  const cli = findMagpieCli();
  if (cli) {
    try {
      const args = reset ? ['settings', 'reset', key] : ['settings', 'set', key, String(value)];
      execFileSync(cli, args, { stdio: 'pipe', timeout: 5000, windowsHide: true });
      return;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }

  // Strict fallback if magpie CLI is unavailable: fail closed on unreadable/invalid settings.json
  const file = settingsPath();
  let s = {};
  try {
    s = readJsonStrict(file);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (reset) delete s[key];
  else s[key] = value;
  atomicWriteText(file, JSON.stringify(s, null, 2) + '\n');
}

/** Read Magpie's global proxy fields from settings.json. */
export function readMagpieGlobalProxy() {
  const s = readJsonSafe(settingsPath(), null);
  return {
    proxy: typeof s?.proxy === 'string' ? s.proxy : '',
    pluginProxy: typeof s?.pluginProxy === 'string' ? s.pluginProxy : '',
    updateProxy: typeof s?.updateProxy === 'string' ? s.updateProxy : '',
  };
}

/** Read the pre-plugin snapshot of Magpie's global proxy fields, if any. */
export function readGlobalProxySnapshot() {
  const snap = readJsonSafe(restoreSnapshotPath(), null);
  return snap?.globalBefore || null;
}

/** Update Magpie's global proxy fields via `magpie settings`, preserving snapshot for restore. */
export function applyMagpieGlobalProxy({ proxy, pluginProxy, updateProxy }) {
  const file = settingsPath();
  let s = {};
  try {
    s = readJsonStrict(file);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const snap = readJsonSafe(restoreSnapshotPath(), { before: {}, globalBefore: null });
  const needSnapshot = !snap.globalBefore;
  const candidateGlobalBefore = needSnapshot
    ? {
        proxy: s.proxy,
        pluginProxy: s.pluginProxy,
        updateProxy: s.updateProxy,
        hadProxy: Object.prototype.hasOwnProperty.call(s, 'proxy'),
        hadPluginProxy: Object.prototype.hasOwnProperty.call(s, 'pluginProxy'),
        hadUpdateProxy: Object.prototype.hasOwnProperty.call(s, 'updateProxy'),
      }
    : null;

  let anyApplied = false;
  if (proxy !== undefined) {
    setMagpieSetting('proxy', proxy, { reset: proxy === '' });
    anyApplied = true;
  }
  if (pluginProxy !== undefined) {
    setMagpieSetting('pluginProxy', pluginProxy, { reset: pluginProxy === '' });
    anyApplied = true;
  }
  if (updateProxy !== undefined) {
    setMagpieSetting('updateProxy', updateProxy, { reset: updateProxy === '' });
    anyApplied = true;
  }

  if (needSnapshot && anyApplied) {
    snap.globalBefore = candidateGlobalBefore;
    atomicWriteText(
      restoreSnapshotPath(),
      JSON.stringify({ ...snap, appliedAt: new Date().toISOString() }, null, 2) + '\n',
    );
  }

  return readMagpieGlobalProxy();
}

/**
 * Rewrite any plugin-managed proxy URLs in providers.json when the local gateway
 * port shifts (e.g. 18280 -> 18281), leaving non-plugin proxies untouched.
 */
export function syncProviderBindingsPort(oldPort, newPort) {
  if (!oldPort || !newPort || oldPort === newPort) return 0;
  let data;
  try {
    data = readProviders();
  } catch {
    return 0;
  }

  const rewriteUrl = (val) => {
    if (typeof val !== 'string' || !val) return { changed: false, val };
    try {
      const u = new URL(val);
      const uname = decodeURIComponent(u.username || '');
      if (
        (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
        Number(u.port) === oldPort &&
        (uname.startsWith('u-') || uname.startsWith('a-'))
      ) {
        u.port = String(newPort);
        return { changed: true, val: u.toString().replace(/\/$/, '') };
      }
    } catch { /* ignore non-URL values */ }
    return { changed: false, val };
  };

  let updates = 0;
  for (const p of data.providers) {
    const r = rewriteUrl(p.proxy);
    if (r.changed) {
      p.proxy = r.val;
      updates++;
    }
    if (p.accountProxies && typeof p.accountProxies === 'object') {
      for (const [k, v] of Object.entries(p.accountProxies)) {
        const ra = rewriteUrl(v);
        if (ra.changed) {
          p.accountProxies[k] = ra.val;
          updates++;
        }
      }
    }
  }
  if (updates > 0) writeProviders(data);
  return updates;
}

/**
 * Restore Magpie's global proxy settings back to their pre-plugin snapshot (or
 * reset any leftover `u-global:` URLs if snapshot is absent).
 */
export function restoreGlobalProxy() {
  const snap = readJsonSafe(restoreSnapshotPath(), { before: {}, globalBefore: null });
  let changed = false;

  if (snap?.globalBefore) {
    const g = snap.globalBefore;
    if (g.hadProxy && g.proxy) setMagpieSetting('proxy', g.proxy);
    else setMagpieSetting('proxy', '', { reset: true });

    if (g.hadPluginProxy && g.pluginProxy) setMagpieSetting('pluginProxy', g.pluginProxy);
    else setMagpieSetting('pluginProxy', '', { reset: true });

    if (g.hadUpdateProxy && g.updateProxy) setMagpieSetting('updateProxy', g.updateProxy);
    else setMagpieSetting('updateProxy', '', { reset: true });

    atomicWriteText(
      restoreSnapshotPath(),
      JSON.stringify({ ...snap, globalBefore: null, appliedAt: new Date().toISOString() }, null, 2) + '\n',
    );
    changed = true;
  } else {
    const cur = readMagpieGlobalProxy();
    if (cur.proxy.includes('u-global:')) {
      setMagpieSetting('proxy', '', { reset: true });
      changed = true;
    }
    if (cur.pluginProxy.includes('u-global:')) {
      setMagpieSetting('pluginProxy', '', { reset: true });
      changed = true;
    }
    if (cur.updateProxy.includes('u-global:')) {
      setMagpieSetting('updateProxy', '', { reset: true });
      changed = true;
    }
  }
  return changed;
}

/** Restore every modified provider in providers.json and global settings.json back to pre-plugin state. */
export function restoreAllBindings() {
  const snap = readJsonSafe(restoreSnapshotPath(), { before: {}, globalBefore: null });
  const before = snap?.before || {};
  const ids = Object.keys(before);
  const restored = [];

  if (ids.length > 0) {
    const data = readProviders();
    for (const p of data.providers) {
      const b = before[p.id];
      if (!b) continue;
      if (b.hadProxy) p.proxy = b.proxy;
      else delete p.proxy;
      if (b.hadAccountProxies) p.accountProxies = b.accountProxies;
      else delete p.accountProxies;
      restored.push(p.id);
    }
    writeProviders(data);
  }

  if (restoreGlobalProxy()) {
    restored.push('settings.json');
  }

  atomicWriteText(
    restoreSnapshotPath(),
    JSON.stringify({ before: {}, globalBefore: null, appliedAt: null }, null, 2) + '\n',
  );
  return { restored };
}

/**
 * Read Magpie's quotas.json & limit-notices.json to spot accounts whose quota
 * refresh is lagging behind peers (e.g. "couldn't reach chatgpt.com: EOF") or
 * currently rate-limited.
 */
export function readMagpieAccountHealth(staleThresholdMs = 90000) {
  const quotas = readJsonSafe(quotasPath(), {});
  const notices = readJsonSafe(limitNoticesPath(), {});

  const entries = [];
  const maxAtByProvider = new Map();
  const countByProvider = new Map();

  for (const [rawKey, val] of Object.entries(quotas || {})) {
    const slash = rawKey.indexOf('/');
    if (slash <= 0 || !val || typeof val !== 'object') continue;
    const providerId = rawKey.slice(0, slash).trim();
    const accKey = accountKey(rawKey.slice(slash + 1));
    const atIso = val.at || val.quota?.readAt || '';
    const atMs = Date.parse(atIso);
    if (!Number.isFinite(atMs)) continue;

    countByProvider.set(providerId, (countByProvider.get(providerId) || 0) + 1);
    const prevMax = maxAtByProvider.get(providerId) || 0;
    if (atMs > prevMax) maxAtByProvider.set(providerId, atMs);

    const wins = Array.isArray(val.quota?.windows) ? val.quota.windows : [];
    const w0 = wins[0];
    let remainingPct = null;
    if (w0 && typeof w0.used === 'number') {
      remainingPct = Math.max(0, Math.min(100, Math.round(100 - w0.used)));
    }

    entries.push({ providerId, accKey, atIso, atMs, remainingPct });
  }

  const byAccountKey = {};
  for (const e of entries) {
    const peerCount = countByProvider.get(e.providerId) || 0;
    const maxAt = maxAtByProvider.get(e.providerId) || 0;
    const lagMs = maxAt - e.atMs;
    const quotaStale = peerCount >= 2 && lagMs > staleThresholdMs;
    const uid = `${e.providerId}:${e.accKey}`;
    byAccountKey[uid] = {
      quotaStale,
      staleMinutes: quotaStale ? Math.max(1, Math.round(lagMs / 60000)) : 0,
      asOf: e.atIso,
      remainingPct: e.remainingPct,
      rateLimited: false,
      limitError: '',
    };
  }

  const nowMs = Date.now();
  for (const n of Object.values(notices || {})) {
    if (!n || typeof n !== 'object') continue;
    const untilMs = n.until ? Date.parse(n.until) : 0;
    if (untilMs && untilMs < nowMs) continue;
    const rawKey = String(n.key || '');
    const atIdx = rawKey.indexOf('@');
    if (atIdx <= 0) continue;
    const providerId = rawKey.slice(0, atIdx).trim();
    const accPart = rawKey.slice(atIdx + 1).split('/')[0];
    const accKey = accountKey(accPart);
    const uid = `${providerId}:${accKey}`;
    if (!byAccountKey[uid]) {
      byAccountKey[uid] = {
        quotaStale: false,
        staleMinutes: 0,
        asOf: '',
        remainingPct: null,
        rateLimited: true,
        limitError: String(n.error || ''),
      };
    } else {
      byAccountKey[uid].rateLimited = true;
      byAccountKey[uid].limitError = String(n.error || '');
    }
  }

  return { byAccountKey };
}
