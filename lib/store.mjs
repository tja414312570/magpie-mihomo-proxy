import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

/** Resolve Magpie's config root directory. */
export function magpieDir() {
  return process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), '.config', 'magpie');
}

/** Plugin persistent data directory under ~/.config/magpie/mihomo-proxy. */
export function dataDir() {
  return path.join(magpieDir(), 'mihomo-proxy');
}

/** Directory where generated mihomo runtime configs, logs, and pid files live. */
export function runtimeDir() {
  return path.join(dataDir(), 'runtime');
}

/** Directory where auto-downloaded or manually placed mihomo binary is stored. */
export function binDir() {
  return path.join(dataDir(), 'bin');
}

export function storePath() {
  return path.join(dataDir(), 'store.json');
}

function randomHex(bytes = 12) {
  return crypto.randomBytes(bytes).toString('hex');
}

export const DEFAULT_PROBE_TARGETS = [
  {
    id: 'chatgpt',
    name: 'ChatGPT / Codex',
    url: 'https://chatgpt.com/cdn-cgi/trace',
    enabled: true,
    providers: ['codex', 'openai'],
  },
  {
    id: 'claude',
    name: 'Claude',
    url: 'https://api.anthropic.com/',
    enabled: true,
    providers: ['claude', 'anthropic'],
  },
  {
    id: 'antigravity',
    name: 'Antigravity / Gemini',
    url: 'https://generativelanguage.googleapis.com/',
    enabled: true,
    providers: ['gemini', 'agy', 'antigravity'],
  },
];

function cloneDefaultProbeTargets() {
  return DEFAULT_PROBE_TARGETS.map((t) => ({ ...t, providers: [...t.providers] }));
}

export const DEFAULT_RISK_EXCLUDE_RULES = [
  '香港', 'HK', 'Hong Kong',
  '0.01倍', '0.1倍', '0.2倍', '0.5倍',
  'FDC', 'Aiyun', '1GSERVERS', 'Black Mesa',
  '印度', 'India',
  '土耳其', 'Turkey',
  '韩国', 'Korea',
];

/** Normalize user-defined node risk exclusion rules (array or delimiter-separated text). */
export function normalizeRiskRules(input) {
  if (input == null) return [...DEFAULT_RISK_EXCLUDE_RULES];
  const rawList = Array.isArray(input)
    ? input
    : String(input).split(/[\r\n,，]+/);
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const s = String(item || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/** Resolve auto-failover mode ('off' | 'same-region' | 'any') with legacy boolean fallback. */
export function normalizeAutoFailoverMode(rawSettings) {
  const mode = rawSettings?.autoFailoverMode;
  if (mode === 'off' || mode === 'same-region' || mode === 'any') return mode;
  if (rawSettings?.autoFailover === false) return 'off';
  return 'same-region';
}

/** Check whether a target or raw node matches any risk exclusion rule. */
export function matchNodeRisk(targetOrNode, exitCheck, rules = DEFAULT_RISK_EXCLUDE_RULES) {
  const activeRules = Array.isArray(rules) ? rules : DEFAULT_RISK_EXCLUDE_RULES;
  if (activeRules.length === 0 || !targetOrNode) return { risky: false, reason: '' };
  const exit = exitCheck || targetOrNode.exitIp || null;
  const fields = [
    targetOrNode.name,
    ...(Array.isArray(targetOrNode.members) ? targetOrNode.members.map((m) => m?.name) : []),
    exit?.country,
    exit?.countryCode,
    exit?.region,
    exit?.city,
    exit?.org,
    exit?.isp,
    exit?.asn,
    exit?.ip,
  ]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    .map((v) => String(v).toLowerCase());
  if (fields.length === 0) return { risky: false, reason: '' };
  for (const rule of activeRules) {
    const token = String(rule || '').trim();
    if (!token) continue;
    const needle = token.toLowerCase();
    if (fields.some((f) => f.includes(needle))) {
      return { risky: true, reason: token };
    }
  }
  return { risky: false, reason: '' };
}

function normalizeProbeTargets(list) {
  if (!Array.isArray(list) || list.length === 0) return cloneDefaultProbeTargets();
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const url = String(item.url || '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const id = String(item.id || '').trim() || ('p_' + crypto.createHash('sha256').update(url).digest('hex').slice(0, 8));
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: String(item.name || '').trim() || new URL(url).hostname,
      url,
      enabled: item.enabled !== false,
      providers: Array.isArray(item.providers) ? item.providers.map((x) => String(x).toLowerCase()) : [],
    });
  }
  return out.length ? out : cloneDefaultProbeTargets();
}

function defaultStore() {
  return {
    version: 1,
    kernel: {
      customPath: '',
      autoDownloadedPath: '',
    },
    gateway: {
      port: 18280,
      controllerPort: 19290,
      secret: randomHex(12),
      password: randomHex(10),
    },
    settings: {
      mergeByIp: true,
      interfaceMode: 'auto',
      interfaceName: '',
      globalProxyMode: 'off',
      globalProxyTargetId: '',
      syncPluginProxy: false,
      syncUpdateProxy: false,
      autoFailover: true,
      autoFailoverMode: 'same-region',
      excludeRiskyNodes: true,
      riskExcludeRules: [...DEFAULT_RISK_EXCLUDE_RULES],
      autoBindNewAccounts: true,
      autoBindProviders: [],
      probeTargets: cloneDefaultProbeTargets(),
    },
    sources: [],
    nodes: [],
    delays: {},
    bindings: {},
  };
}

let atomicSeq = 0;

function sleepSyncMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* short backoff for Windows file lock contention */ }
}

export function atomicWriteText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const seq = ++atomicSeq;
  const rnd = crypto.randomBytes(4).toString('hex');
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${seq}-${rnd}`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    const maxAttempts = process.platform === 'win32' ? 4 : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (!retryable || attempt >= maxAttempts) throw err;
        sleepSyncMs(15 * attempt);
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch { /* ignore cleanup errors */ }
  }
}

function isFakeIp(ip) {
  return typeof ip === 'string' && /^198\.1[89]\./.test(ip.trim());
}

/** Load store.json, cleaning any legacy 198.18.x.x fake-ip pollution. */
export function loadStore() {
  const file = storePath();
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    raw = null;
  }
  const def = defaultStore();
  if (!raw || typeof raw !== 'object') return def;

  const ifaceMode = raw.settings?.interfaceMode;
  const gpMode = raw.settings?.globalProxyMode;
  const autoFailoverMode = normalizeAutoFailoverMode(raw.settings);
  const excludeRiskyNodes = raw.settings?.excludeRiskyNodes !== false;
  const riskExcludeRules = raw.settings?.riskExcludeRules === undefined
    ? [...DEFAULT_RISK_EXCLUDE_RULES]
    : normalizeRiskRules(raw.settings.riskExcludeRules);
  const nodes = Array.isArray(raw.nodes)
    ? raw.nodes.map((n) => (n && isFakeIp(n.resolvedIp) ? { ...n, resolvedIp: '' } : n))
    : [];

  return {
    version: 1,
    kernel: {
      customPath: typeof raw.kernel?.customPath === 'string' ? raw.kernel.customPath : '',
      autoDownloadedPath: typeof raw.kernel?.autoDownloadedPath === 'string' ? raw.kernel.autoDownloadedPath : '',
    },
    gateway: {
      port: Number.isInteger(raw.gateway?.port) && raw.gateway.port > 0 ? raw.gateway.port : def.gateway.port,
      controllerPort:
        Number.isInteger(raw.gateway?.controllerPort) && raw.gateway.controllerPort > 0
          ? raw.gateway.controllerPort
          : def.gateway.controllerPort,
      secret: typeof raw.gateway?.secret === 'string' && raw.gateway.secret ? raw.gateway.secret : def.gateway.secret,
      password:
        typeof raw.gateway?.password === 'string' && raw.gateway.password ? raw.gateway.password : def.gateway.password,
    },
    settings: {
      mergeByIp: raw.settings?.mergeByIp !== false,
      interfaceMode: ifaceMode === 'manual' || ifaceMode === 'none' ? ifaceMode : 'auto',
      interfaceName: typeof raw.settings?.interfaceName === 'string' ? raw.settings.interfaceName : '',
      globalProxyMode: gpMode === 'auto' || gpMode === 'manual' ? gpMode : 'off',
      globalProxyTargetId:
        typeof raw.settings?.globalProxyTargetId === 'string' ? raw.settings.globalProxyTargetId : '',
      syncPluginProxy: raw.settings?.syncPluginProxy === true,
      syncUpdateProxy: raw.settings?.syncUpdateProxy === true,
      autoFailover: autoFailoverMode !== 'off',
      autoFailoverMode,
      excludeRiskyNodes,
      riskExcludeRules,
      autoBindNewAccounts: raw.settings?.autoBindNewAccounts !== false,
      autoBindProviders: Array.isArray(raw.settings?.autoBindProviders)
        ? Array.from(new Set(raw.settings.autoBindProviders.map((x) => String(x || '').trim()).filter(Boolean)))
        : [],
      probeTargets: normalizeProbeTargets(raw.settings?.probeTargets),
    },
    sources: Array.isArray(raw.sources)
      ? raw.sources.map((s) => (s && typeof s === 'object' ? { ...s, enabled: s.enabled !== false } : s))
      : [],
    nodes,
    delays: raw.delays && typeof raw.delays === 'object' ? raw.delays : {},
    bindings: raw.bindings && typeof raw.bindings === 'object' ? raw.bindings : {},
  };
}

export function saveStore(store) {
  atomicWriteText(storePath(), JSON.stringify(store, null, 2) + '\n');
}

/** Return whether a subscription source is enabled. */
export function isSourceEnabled(src) {
  return !src || src.enabled !== false;
}

/** Collect source IDs explicitly disabled by the user. */
export function getDisabledSourceIds(store) {
  const out = new Set();
  for (const s of store?.sources || []) {
    if (s && s.id && s.enabled === false) out.add(s.id);
  }
  return out;
}

/** Collect raw nodes belonging to enabled sources. */
export function getEnabledNodes(store) {
  const disabled = getDisabledSourceIds(store);
  return (store?.nodes || []).filter((n) => n && !disabled.has(n.sourceId));
}

/** Enable or disable a subscription source by ID. */
export function setSourceEnabled(store, sourceId, enabled) {
  const src = (store?.sources || []).find((s) => s && s.id === sourceId);
  if (!src) throw new Error('找不到该订阅');
  src.enabled = enabled !== false;
  const nodeCount = (store?.nodes || []).filter((n) => n && n.sourceId === sourceId).length;
  return { source: src, enabled: src.enabled, nodeCount };
}

/** Collect every targetId (nodeId or grp_xxx) currently referenced by provider or account bindings. */
export function collectBoundNodeIds(store) {
  const used = new Set();
  for (const b of Object.values(store.bindings || {})) {
    if (!b || typeof b !== 'object') continue;
    if (typeof b.proxyNodeId === 'string' && b.proxyNodeId) used.add(b.proxyNodeId);
    if (b.accountNodes && typeof b.accountNodes === 'object') {
      for (const nid of Object.values(b.accountNodes)) {
        if (typeof nid === 'string' && nid) used.add(nid);
      }
    }
  }
  return used;
}

export function realGroupId(sourceId, realExitIp) {
  return 'grp_' + crypto.createHash('sha256').update(`${sourceId}\0${realExitIp}`).digest('hex').slice(0, 10);
}

function stripProtocolSuffix(name) {
  const stripped = String(name || '')
    .replace(/\s*[-_|·/]?\s*(hysteria2|hy2|vless|vmess|trojan|shadowsocks|ss|anytls|tuic|wireguard)\s*$/i, '')
    .trim();
  return stripped || String(name || '');
}

function toMemberInfo(n, delays, exitChecks) {
  const hasTested = delays != null && Object.prototype.hasOwnProperty.call(delays, n.id);
  const d = delays?.[n.id];
  const ex = exitChecks?.[n.id] || null;
  return {
    id: n.id,
    name: n.name,
    type: n.type,
    server: n.server || '',
    exitIp: ex && ex.ip ? ex : null,
    retired: !!n.retired,
    delay: typeof d === 'number' ? d : (hasTested ? null : undefined),
  };
}

function pickBestMember(members) {
  let best = null;
  for (const m of members) {
    if (typeof m.delay !== 'number') continue;
    if (!best || m.delay < best.delay) best = m;
  }
  return best;
}

/**
 * Build logical targets from raw nodes.
 * IMPORTANT: Only nodes with a verified real public exit IP (`exitChecks[n.id].ip`)
 * are merged when `mergeByIp` is enabled. Nodes sharing an ingress relay domain
 * without verified exit IPs remain separate so distinct landing nodes are never collapsed.
 */
export function buildLogicalTargets(store, exitChecks = {}) {
  const nodes = Array.isArray(store.nodes) ? store.nodes : [];
  const delays = store.delays || {};
  const mergeByIp = store.settings?.mergeByIp !== false;
  const disabledSources = getDisabledSourceIds(store);
  const boundIds = collectBoundNodeIds(store);

  const singleTarget = (n, retired = !!n.retired, sourceDisabled = false) => {
    const m = toMemberInfo(n, delays, exitChecks);
    return {
      id: n.id,
      isGroup: false,
      sourceId: n.sourceId,
      ip: m.exitIp?.ip || '',
      exitIp: m.exitIp,
      name: n.name,
      type: n.type,
      retired,
      sourceDisabled: Boolean(sourceDisabled),
      members: [m],
      bestMember: m.delay != null ? m : null,
      bestDelay: m.delay,
    };
  };

  if (!mergeByIp) {
    const out = [];
    for (const n of nodes) {
      const srcDis = disabledSources.has(n.sourceId);
      if (srcDis && !boundIds.has(n.id)) continue;
      out.push(singleTarget(n, !!n.retired || srcDis, srcDis));
    }
    return out;
  }

  const ipGroups = new Map();
  const unverifiedActive = [];
  const retiredNodes = [];

  for (const n of nodes) {
    const realIp = exitChecks?.[n.id]?.ip || '';
    const gid = realIp ? realGroupId(n.sourceId, realIp) : '';
    const srcDis = disabledSources.has(n.sourceId);
    if (srcDis) {
      if (boundIds.has(n.id) || (gid && boundIds.has(gid))) {
        retiredNodes.push({ ...n, retired: true, _sourceDisabled: true });
      }
      continue;
    }
    if (n.retired) {
      retiredNodes.push(n);
      continue;
    }
    if (!realIp) {
      unverifiedActive.push(n);
      continue;
    }
    const key = `${n.sourceId}\0${realIp}`;
    if (!ipGroups.has(key)) ipGroups.set(key, []);
    ipGroups.get(key).push(n);
  }

  const targets = [];

  for (const [key, list] of ipGroups.entries()) {
    const members = list.map((n) => toMemberInfo(n, delays, exitChecks));
    const best = pickBestMember(members);
    const first = list[0];
    const [sourceId, realIp] = key.split('\0');
    const exitObj = members.find((m) => m.exitIp)?.exitIp || null;

    if (list.length >= 2) {
      const anyTested = members.some((m) => m.delay !== undefined);
      targets.push({
        id: realGroupId(sourceId, realIp),
        isGroup: true,
        sourceId,
        ip: realIp,
        exitIp: exitObj,
        name: stripProtocolSuffix((best || first).name),
        type: best ? best.type : members.map((m) => m.type).join('/'),
        retired: false,
        sourceDisabled: false,
        members,
        bestMember: best,
        bestDelay: best ? best.delay : (anyTested ? null : undefined),
      });
    } else {
      targets.push(singleTarget(first, false, false));
    }
  }

  for (const n of unverifiedActive) {
    targets.push(singleTarget(n, false, false));
  }

  const retiredGroups = new Map();
  for (const n of retiredNodes) {
    const realIp = exitChecks?.[n.id]?.ip || '';
    const gid = realIp ? realGroupId(n.sourceId, realIp) : '';
    const activeHasSameIp = realIp && ipGroups.has(`${n.sourceId}\0${realIp}`);
    if (gid && boundIds.has(gid) && !activeHasSameIp) {
      if (!retiredGroups.has(gid)) retiredGroups.set(gid, []);
      retiredGroups.get(gid).push(n);
    } else {
      targets.push(singleTarget(n, true, Boolean(n._sourceDisabled)));
    }
  }

  for (const [gid, list] of retiredGroups.entries()) {
    const members = list.map((n) => toMemberInfo(n, delays, exitChecks));
    const best = pickBestMember(members);
    const first = list[0];
    const exitObj = members.find((m) => m.exitIp)?.exitIp || null;
    const anyTested = members.some((m) => m.delay !== undefined);
    targets.push({
      id: gid,
      isGroup: list.length >= 2,
      sourceId: first.sourceId,
      ip: exitObj?.ip || '',
      exitIp: exitObj,
      name: stripProtocolSuffix((best || first).name),
      type: best ? best.type : members.map((m) => m.type).join('/'),
      retired: true,
      sourceDisabled: Boolean(first._sourceDisabled),
      members,
      bestMember: best,
      bestDelay: best ? best.delay : (anyTested ? null : undefined),
    });
  }

  return targets;
}

/**
 * Insert or refresh a subscription/import source and its nodes.
 * Preserves retired nodes that are still bound by any provider/account.
 */
export function upsertSourceNodes(store, sourceMeta, parsedNodes, exitChecks = {}) {
  const idx = store.sources.findIndex((s) => s.id === sourceMeta.id);
  const preservedEnabled =
    sourceMeta.enabled !== undefined
      ? sourceMeta.enabled !== false
      : (idx >= 0 ? store.sources[idx]?.enabled !== false : true);
  const nextSource = {
    id: sourceMeta.id,
    name: sourceMeta.name,
    kind: sourceMeta.kind || 'url',
    url: sourceMeta.url || '',
    enabled: preservedEnabled,
    updatedAt: sourceMeta.updatedAt || new Date().toISOString(),
    userinfo: sourceMeta.userinfo || '',
    nodeCount: parsedNodes.length,
    error: sourceMeta.error || '',
  };
  if (idx >= 0) store.sources[idx] = { ...store.sources[idx], ...nextSource };
  else store.sources.push(nextSource);

  const boundIds = collectBoundNodeIds(store);
  const incomingIds = new Set(parsedNodes.map((n) => n.id));
  const otherNodes = store.nodes.filter((n) => n.sourceId !== sourceMeta.id);
  const oldSameSource = store.nodes.filter((n) => n.sourceId === sourceMeta.id);

  const retiredKept = [];
  for (const old of oldSameSource) {
    const realIp = exitChecks?.[old.id]?.ip || '';
    const gid = realIp ? realGroupId(old.sourceId, realIp) : '';
    if (!incomingIds.has(old.id) && (boundIds.has(old.id) || (gid && boundIds.has(gid)))) {
      retiredKept.push({ ...old, retired: true });
    }
  }

  const freshNodes = parsedNodes.map((n) => ({ ...n, retired: false }));
  store.nodes = [...otherNodes, ...freshNodes, ...retiredKept];
  return { source: nextSource, addedCount: freshNodes.length, retiredCount: retiredKept.length };
}

/** Remove a source and its nodes (deleting delays for removed nodes). */
export function removeSource(store, sourceId) {
  store.sources = store.sources.filter((s) => s.id !== sourceId);
  const removedIds = new Set(store.nodes.filter((n) => n.sourceId === sourceId).map((n) => n.id));
  store.nodes = store.nodes.filter((n) => n.sourceId !== sourceId);
  for (const id of removedIds) delete store.delays[id];
  return removedIds.size;
}

/** Build a lookup map of raw nodeId -> node object. */
export function getActiveNodeMap(store) {
  const map = new Map();
  for (const n of store.nodes || []) {
    if (n && n.id) map.set(n.id, n);
  }
  return map;
}

/** Build a lookup map of logical targetId (nodeId or grp_...) -> target object. */
export function getTargetMap(store, exitChecks = {}) {
  const map = new Map();
  for (const t of buildLogicalTargets(store, exitChecks)) {
    map.set(t.id, t);
  }
  return map;
}
