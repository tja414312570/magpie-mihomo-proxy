import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { atomicWriteText, dataDir } from './store.mjs';

const seenConnBytes = new Map();

export function trafficPath() {
  return path.join(dataDir(), 'traffic.json');
}

function defaultTraffic() {
  return {
    updatedAt: null,
    totalUpload: 0,
    totalDownload: 0,
    upSpeed: 0,
    downSpeed: 0,
    byAccount: {},
    byNode: {},
    recentConnections: [],
    connectionHistory: [],
  };
}

export function loadTraffic() {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(trafficPath(), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    raw = null;
  }
  const def = defaultTraffic();
  if (!raw || typeof raw !== 'object') return def;
  return {
    updatedAt: raw.updatedAt || null,
    totalUpload: Number(raw.totalUpload) || 0,
    totalDownload: Number(raw.totalDownload) || 0,
    upSpeed: Number(raw.upSpeed) || 0,
    downSpeed: Number(raw.downSpeed) || 0,
    byAccount: raw.byAccount && typeof raw.byAccount === 'object' ? raw.byAccount : {},
    byNode: raw.byNode && typeof raw.byNode === 'object' ? raw.byNode : {},
    recentConnections: Array.isArray(raw.recentConnections) ? raw.recentConnections : [],
    connectionHistory: Array.isArray(raw.connectionHistory) ? raw.connectionHistory : [],
  };
}

export function saveTraffic(data) {
  atomicWriteText(trafficPath(), JSON.stringify(data, null, 2) + '\n');
}

export function resetTraffic() {
  seenConnBytes.clear();
  const empty = defaultTraffic();
  empty.updatedAt = new Date().toISOString();
  saveTraffic(empty);
  return empty;
}

function fetchConnections(controllerPort, secret, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: controllerPort,
        path: '/connections',
        method: 'GET',
        headers: {
          ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
          Accept: 'application/json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`GET /connections -> HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('connections timeout')));
    req.on('error', reject);
    req.end();
  });
}

function describeChain(chains, targetNameMap, memberNameMap) {
  const list = Array.isArray(chains) ? chains : [];
  let leaf = null;
  let group = '';
  for (const ch of list) {
    if (typeof ch !== 'string') continue;
    if (ch.startsWith('p_') && !leaf) {
      const mid = ch.slice(2);
      leaf = memberNameMap[mid] || { name: mid, type: '' };
    } else if (ch.startsWith('g_') && !group) {
      const tid = ch.slice(2);
      group = targetNameMap[tid]?.name || tid;
    }
  }
  if (leaf) {
    return {
      text: leaf.type ? `${leaf.name} (${leaf.type})` : leaf.name,
      protocol: leaf.type || '',
      nodeName: leaf.name || group,
    };
  }
  const raw = list.filter(Boolean).join(' -> ');
  return { text: raw || '-', protocol: '', nodeName: raw || '' };
}

function buildTargetToAccountsMap(store) {
  const map = new Map();
  const push = (tid, entry) => {
    if (!tid) return;
    if (!map.has(tid)) map.set(tid, []);
    map.get(tid).push(entry);
  };
  for (const [providerId, b] of Object.entries(store?.bindings || {})) {
    if (!b || typeof b !== 'object') continue;
    if (b.perAccount && b.accountNodes) {
      for (const [accKey, tid] of Object.entries(b.accountNodes)) {
        push(tid, { providerId, accountKey: accKey, accountLabel: accKey });
      }
    } else if (!b.perAccount && b.proxyNodeId) {
      push(b.proxyNodeId, { providerId, accountKey: providerId, accountLabel: providerId });
    }
  }
  return map;
}

function resolveAccountForConn(uEntry, targetId, targetToAccounts) {
  if (uEntry && uEntry.kind === 'account') {
    return {
      uid: `${uEntry.providerId}:${uEntry.accountKey}`,
      providerId: uEntry.providerId,
      accountKey: uEntry.accountKey,
      accountLabel: uEntry.accountLabel || uEntry.accountKey,
    };
  }
  if (targetId && targetToAccounts.has(targetId)) {
    const list = targetToAccounts.get(targetId);
    if (list.length === 1) {
      const a = list[0];
      return {
        uid: `${a.providerId}:${a.accountKey}`,
        providerId: a.providerId,
        accountKey: a.accountKey,
        accountLabel: a.accountLabel,
      };
    }
    if (list.length > 1) {
      return {
        uid: `shared:${targetId}`,
        providerId: list[0].providerId,
        accountKey: `shared:${targetId}`,
        accountLabel: `${list[0].accountLabel} 等${list.length}号`,
      };
    }
  }
  return null;
}

function backfillByAccountFromByNode(traffic, targetToAccounts) {
  if (Object.keys(traffic.byAccount).length > 0) return false;
  let changed = false;
  for (const [tid, nRec] of Object.entries(traffic.byNode || {})) {
    const acc = resolveAccountForConn(null, tid, targetToAccounts);
    if (!acc) continue;
    traffic.byAccount[acc.uid] = {
      providerId: acc.providerId,
      accountKey: acc.accountKey,
      accountLabel: acc.accountLabel,
      targetId: tid,
      targetName: nRec.targetName || tid,
      lastChain: nRec.lastProtocol ? `${nRec.targetName || tid} (${nRec.lastProtocol})` : (nRec.targetName || ''),
      lastProtocol: nRec.lastProtocol || '',
      lastHost: '',
      lastSeenAt: nRec.lastSeenAt || new Date().toISOString(),
      upload: Number(nRec.upload) || 0,
      download: Number(nRec.download) || 0,
      activeConns: 0,
    };
    changed = true;
  }
  for (const h of traffic.connectionHistory || []) {
    if (typeof h?.account === 'string' && h.account.startsWith('u-')) {
      const tid = h.account.slice(2);
      const acc = resolveAccountForConn(null, tid, targetToAccounts);
      if (acc) {
        h.account = acc.accountLabel;
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Poll mihomo `/connections`, compute incremental bytes & real-time speeds per
 * connection, and attribute traffic to accounts (including legacy `u-<targetId>`
 * connections mapped via `store.bindings`).
 */
export async function pollTraffic(store, userMap = {}, targetNameMap = {}, memberNameMap = {}) {
  const traffic = loadTraffic();
  const targetToAccounts = buildTargetToAccountsMap(store);
  const port = store?.gateway?.controllerPort;
  const secret = store?.gateway?.secret || '';

  if (!port) {
    if (backfillByAccountFromByNode(traffic, targetToAccounts)) saveTraffic(traffic);
    return traffic;
  }

  let payload;
  try {
    payload = await fetchConnections(port, secret);
  } catch {
    traffic.upSpeed = 0;
    traffic.downSpeed = 0;
    for (const acc of Object.values(traffic.byAccount)) {
      if (acc && typeof acc === 'object') acc.activeConns = 0;
    }
    if (backfillByAccountFromByNode(traffic, targetToAccounts)) saveTraffic(traffic);
    return traffic;
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const conns = Array.isArray(payload?.connections) ? payload.connections : [];
  const activeIds = new Set();
  const activeCountByAccount = {};
  const recent = [];
  let totalUpSpeed = 0;
  let totalDownSpeed = 0;

  for (const acc of Object.values(traffic.byAccount)) {
    if (acc && typeof acc === 'object') acc.activeConns = 0;
  }

  for (const c of conns) {
    const cid = String(c?.id || '');
    if (!cid) continue;
    activeIds.add(cid);

    const up = Number(c.upload) || 0;
    const down = Number(c.download) || 0;
    const prev = seenConnBytes.get(cid);
    const dUp = prev ? (up >= prev.upload ? up - prev.upload : up) : up;
    const dDown = prev ? (down >= prev.download ? down - prev.download : down) : down;

    let dtSec = 2;
    if (prev && prev.ts) {
      dtSec = Math.max(0.5, (nowMs - prev.ts) / 1000);
    } else if (c.start) {
      const startMs = Date.parse(c.start);
      if (Number.isFinite(startMs) && nowMs > startMs) {
        dtSec = Math.max(1, Math.min(30, (nowMs - startMs) / 1000));
      }
    }

    const upSpeed = prev ? Math.round(dUp / dtSec) : 0;
    const downSpeed = prev ? Math.round(dDown / dtSec) : 0;
    totalUpSpeed += upSpeed;
    totalDownSpeed += downSpeed;

    seenConnBytes.set(cid, { upload: up, download: down, ts: nowMs });

    traffic.totalUpload += dUp;
    traffic.totalDownload += dDown;

    const meta = c.metadata || {};
    const inboundUser = String(meta.inboundUser || '');
    const host = String(meta.host || meta.destinationIP || meta.remoteDestination || '');
    const chainInfo = describeChain(c.chains, targetNameMap, memberNameMap);
    const uEntry = userMap[inboundUser] || (inboundUser.startsWith('u-') ? { kind: 'target', targetId: inboundUser.slice(2) } : null);
    const targetId = uEntry?.targetId || '';

    if (targetId) {
      if (!traffic.byNode[targetId]) {
        traffic.byNode[targetId] = {
          targetId,
          targetName: targetNameMap[targetId]?.name || targetId,
          upload: 0,
          download: 0,
          lastProtocol: '',
          lastSeenAt: nowIso,
        };
      }
      const nRec = traffic.byNode[targetId];
      nRec.targetName = targetNameMap[targetId]?.name || nRec.targetName;
      nRec.upload += dUp;
      nRec.download += dDown;
      if (chainInfo.protocol) nRec.lastProtocol = chainInfo.protocol;
      nRec.lastSeenAt = nowIso;
    }

    const accResolved = resolveAccountForConn(uEntry, targetId, targetToAccounts);
    if (accResolved) {
      const uid = accResolved.uid;
      if (!traffic.byAccount[uid]) {
        traffic.byAccount[uid] = {
          providerId: accResolved.providerId,
          accountKey: accResolved.accountKey,
          accountLabel: accResolved.accountLabel,
          targetId,
          targetName: targetNameMap[targetId]?.name || targetId,
          lastChain: '',
          lastProtocol: '',
          lastHost: '',
          lastSeenAt: nowIso,
          upload: 0,
          download: 0,
          activeConns: 0,
        };
      }
      const aRec = traffic.byAccount[uid];
      aRec.accountLabel = accResolved.accountLabel;
      if (targetId) {
        aRec.targetId = targetId;
        aRec.targetName = targetNameMap[targetId]?.name || targetId;
      }
      aRec.upload += dUp;
      aRec.download += dDown;
      if (chainInfo.text) aRec.lastChain = chainInfo.text;
      if (chainInfo.protocol) aRec.lastProtocol = chainInfo.protocol;
      if (host) aRec.lastHost = host;
      aRec.lastSeenAt = nowIso;
      activeCountByAccount[uid] = (activeCountByAccount[uid] || 0) + 1;
      aRec.activeConns = activeCountByAccount[uid];
    }

    recent.push({
      id: cid.slice(0, 8),
      fullId: cid,
      account: accResolved ? accResolved.accountLabel : (inboundUser || '未知'),
      target: targetNameMap[targetId]?.name || chainInfo.nodeName || '-',
      chain: chainInfo.text,
      protocol: chainInfo.protocol || '',
      host: host || '-',
      upload: up,
      download: down,
      upSpeed,
      downSpeed,
      active: true,
      time: c.start || nowIso,
    });
  }

  for (const k of seenConnBytes.keys()) {
    if (!activeIds.has(k)) seenConnBytes.delete(k);
  }

  backfillByAccountFromByNode(traffic, targetToAccounts);

  const historyMap = new Map();
  for (const h of traffic.connectionHistory || []) {
    if (!h || !h.id) continue;
    const key = h.fullId || h.id;
    let accLabel = h.account;
    if (typeof accLabel === 'string' && accLabel.startsWith('u-')) {
      const resolved = resolveAccountForConn(null, accLabel.slice(2), targetToAccounts);
      if (resolved) accLabel = resolved.accountLabel;
    }
    historyMap.set(key, {
      ...h,
      account: accLabel,
      upSpeed: 0,
      downSpeed: 0,
      active: false,
    });
  }
  for (const r of recent) {
    historyMap.set(r.fullId || r.id, r);
  }
  const mergedHistory = Array.from(historyMap.values()).sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    return String(b.time || '').localeCompare(String(a.time || ''));
  });

  traffic.upSpeed = totalUpSpeed;
  traffic.downSpeed = totalDownSpeed;
  traffic.recentConnections = recent.slice(0, 15);
  traffic.connectionHistory = mergedHistory.slice(0, 100);
  traffic.updatedAt = nowIso;
  saveTraffic(traffic);
  return traffic;
}
