import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { atomicWriteText, dataDir } from './store.mjs';

const seenConnBytes = new Map();
const LIVE_THROTTLE_MS = 500;
const DISK_THROTTLE_MS = 15000;
const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000];

let memTraffic = null;
let prevActiveIds = new Set();

let streamActive = false;
let wsClient = null;
let wsTargetKey = '';
let wsConnected = false;
let lastWsMessageAt = 0;
let reconnectTimer = null;
let reconnectAttempt = 0;

let liveFlushTimer = null;
let livePending = false;
let lastLiveEmitAt = 0;
let diskDirty = false;
let lastDiskSaveAt = 0;

let streamCtxGetter = null;
let streamOnUpdate = null;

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
  if (memTraffic) return memTraffic;
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(trafficPath(), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    raw = null;
  }
  const def = defaultTraffic();
  if (!raw || typeof raw !== 'object') {
    memTraffic = def;
    return memTraffic;
  }
  memTraffic = {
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
  return memTraffic;
}

export function saveTraffic(data) {
  memTraffic = data;
  diskDirty = false;
  lastDiskSaveAt = Date.now();
  atomicWriteText(trafficPath(), JSON.stringify(data, null, 2) + '\n');
}

export function resetTraffic() {
  seenConnBytes.clear();
  prevActiveIds.clear();
  livePending = false;
  if (liveFlushTimer) {
    clearTimeout(liveFlushTimer);
    liveFlushTimer = null;
  }
  const empty = defaultTraffic();
  empty.updatedAt = new Date().toISOString();
  saveTraffic(empty);
  return empty;
}

export function isTrafficStreamFresh(maxAgeMs = 3000) {
  return wsConnected && lastWsMessageAt > 0 && Date.now() - lastWsMessageAt <= maxAgeMs;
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
      upSpeed: 0,
      downSpeed: 0,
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
 * Apply one `/connections` snapshot into `traffic` in memory, returning `{ traffic, changed, activeCount }`.
 * Used by both the WebSocket event stream and fallback REST polling.
 */
export function ingestConnectionsSnapshot(traffic, payload, store, userMap = {}, targetNameMap = {}, memberNameMap = {}) {
  const targetToAccounts = buildTargetToAccountsMap(store);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const conns = Array.isArray(payload?.connections) ? payload.connections : [];
  const activeIds = new Set();
  const activeCountByAccount = {};
  const recent = [];
  const prevTotalUpSpeed = Number(traffic.upSpeed) || 0;
  const prevTotalDownSpeed = Number(traffic.downSpeed) || 0;
  let totalUpSpeed = 0;
  let totalDownSpeed = 0;
  let frameDeltaUp = 0;
  let frameDeltaDown = 0;

  for (const acc of Object.values(traffic.byAccount)) {
    if (acc && typeof acc === 'object') {
      acc.activeConns = 0;
      acc.upSpeed = 0;
      acc.downSpeed = 0;
    }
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
    frameDeltaUp += dUp;
    frameDeltaDown += dDown;

    let upSpeed = prev?.upSpeed || 0;
    let downSpeed = prev?.downSpeed || 0;
    let speedTs = prev?.ts || nowMs;

    if (!prev) {
      upSpeed = 0;
      downSpeed = 0;
      speedTs = nowMs;
    } else if (dUp > 0 || dDown > 0) {
      const dtSec = Math.max(0.5, (nowMs - prev.ts) / 1000);
      upSpeed = Math.round(dUp / dtSec);
      downSpeed = Math.round(dDown / dtSec);
      speedTs = nowMs;
    } else if (nowMs - prev.ts >= 900) {
      upSpeed = 0;
      downSpeed = 0;
      speedTs = nowMs;
    }

    totalUpSpeed += upSpeed;
    totalDownSpeed += downSpeed;

    seenConnBytes.set(cid, { upload: up, download: down, ts: speedTs, upSpeed, downSpeed });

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
      if (dUp > 0 || dDown > 0 || !prev) nRec.lastSeenAt = nowIso;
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
          upSpeed: 0,
          downSpeed: 0,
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
      aRec.upSpeed = (Number(aRec.upSpeed) || 0) + upSpeed;
      aRec.downSpeed = (Number(aRec.downSpeed) || 0) + downSpeed;
      if (chainInfo.text) aRec.lastChain = chainInfo.text;
      if (chainInfo.protocol) aRec.lastProtocol = chainInfo.protocol;
      if (host) aRec.lastHost = host;
      if (dUp > 0 || dDown > 0 || !prev) aRec.lastSeenAt = nowIso;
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

  const backfilled = backfillByAccountFromByNode(traffic, targetToAccounts);

  let connsChanged = activeIds.size !== prevActiveIds.size;
  if (!connsChanged) {
    for (const id of activeIds) {
      if (!prevActiveIds.has(id)) {
        connsChanged = true;
        break;
      }
    }
  }
  prevActiveIds = activeIds;

  const speedDroppedToZero =
    (prevTotalUpSpeed > 0 || prevTotalDownSpeed > 0) && totalUpSpeed === 0 && totalDownSpeed === 0;
  const changed = frameDeltaUp > 0 || frameDeltaDown > 0 || connsChanged || speedDroppedToZero || backfilled;

  traffic.upSpeed = totalUpSpeed;
  traffic.downSpeed = totalDownSpeed;

  if (changed || !traffic.updatedAt) {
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

    traffic.recentConnections = recent.slice(0, 15);
    traffic.connectionHistory = mergedHistory.slice(0, 100);
    traffic.updatedAt = nowIso;
  }

  return { traffic, changed, activeCount: activeIds.size };
}

function emitLiveThrottled(traffic) {
  if (!streamOnUpdate) return;
  const elapsed = Date.now() - lastLiveEmitAt;
  if (elapsed >= LIVE_THROTTLE_MS) {
    livePending = false;
    if (liveFlushTimer) {
      clearTimeout(liveFlushTimer);
      liveFlushTimer = null;
    }
    lastLiveEmitAt = Date.now();
    try { streamOnUpdate(traffic); } catch { /* ignore listener errors */ }
    return;
  }

  livePending = true;
  if (!liveFlushTimer) {
    const waitMs = Math.max(20, LIVE_THROTTLE_MS - elapsed);
    liveFlushTimer = setTimeout(() => {
      liveFlushTimer = null;
      if (!livePending || !streamOnUpdate) return;
      livePending = false;
      lastLiveEmitAt = Date.now();
      try { streamOnUpdate(loadTraffic()); } catch { /* ignore listener errors */ }
    }, waitMs);
    if (typeof liveFlushTimer.unref === 'function') liveFlushTimer.unref();
  }
}

function flushDiskIfDue(traffic, force = false) {
  if (!diskDirty && !force) return;
  const elapsed = Date.now() - lastDiskSaveAt;
  if (force || elapsed >= DISK_THROTTLE_MS) {
    saveTraffic(traffic);
  }
}

function scheduleReconnect() {
  if (!streamActive || reconnectTimer) return;
  const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
  reconnectAttempt++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!streamActive || !streamCtxGetter) return;
    const ctx = streamCtxGetter();
    const port = ctx?.store?.gateway?.controllerPort;
    const secret = ctx?.store?.gateway?.secret || '';
    if (port) connectTrafficWebSocket(port, secret);
  }, delay);
  if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
}

function closeSocketOnly() {
  wsConnected = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (wsClient) {
    const sock = wsClient;
    wsClient = null;
    try {
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      sock.close();
    } catch { /* ignore */ }
  }
}

function connectTrafficWebSocket(port, secret) {
  closeSocketOnly();
  wsTargetKey = `${port}:${secret}`;
  const url = `ws://127.0.0.1:${port}/connections${secret ? `?token=${encodeURIComponent(secret)}` : ''}`;
  let sock;
  try {
    sock = new WebSocket(url);
  } catch {
    scheduleReconnect();
    return;
  }
  wsClient = sock;

  sock.onopen = () => {
    if (wsClient !== sock) return;
    wsConnected = true;
    reconnectAttempt = 0;
  };

  sock.onmessage = (ev) => {
    if (wsClient !== sock || !streamActive) return;
    lastWsMessageAt = Date.now();
    reconnectAttempt = 0;
    let payload;
    try {
      payload = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
    } catch {
      return;
    }
    const ctx = streamCtxGetter ? streamCtxGetter() : null;
    if (!ctx?.store) return;

    const traffic = loadTraffic();
    const { changed } = ingestConnectionsSnapshot(
      traffic,
      payload,
      ctx.store,
      ctx.userMap || {},
      ctx.targetNameMap || {},
      ctx.memberNameMap || {},
    );

    if (!changed) {
      flushDiskIfDue(traffic, false);
      return;
    }
    diskDirty = true;
    emitLiveThrottled(traffic);
    flushDiskIfDue(traffic, false);
  };

  sock.onerror = () => {
    if (wsClient !== sock) return;
    wsConnected = false;
  };

  sock.onclose = () => {
    if (wsClient !== sock) return;
    wsClient = null;
    wsConnected = false;
    if (streamActive) scheduleReconnect();
  };
}

/**
 * Start (or maintain) the event-driven WebSocket `/connections` traffic stream.
 * Coalesces bursts in memory, emits live updates throttled to 500ms with trailing flush,
 * and does zero disk/live writes when traffic and active connections are idle.
 */
export function startTrafficStream({ port, secret = '', getContext, onUpdate }) {
  if (!port || typeof WebSocket !== 'function') return false;
  streamCtxGetter = getContext || streamCtxGetter;
  streamOnUpdate = onUpdate || streamOnUpdate;
  streamActive = true;

  const targetKey = `${port}:${secret}`;
  if (
    wsClient &&
    wsTargetKey === targetKey &&
    (wsClient.readyState === WebSocket.OPEN || wsClient.readyState === WebSocket.CONNECTING)
  ) {
    return true;
  }
  connectTrafficWebSocket(port, secret);
  return true;
}

/**
 * Stop the WebSocket traffic stream and flush any buffered traffic metrics to disk.
 */
export function stopTrafficStream() {
  streamActive = false;
  wsTargetKey = '';
  reconnectAttempt = 0;
  closeSocketOnly();
  if (liveFlushTimer) {
    clearTimeout(liveFlushTimer);
    liveFlushTimer = null;
  }
  livePending = false;

  const traffic = loadTraffic();
  const hasAccActive = Object.values(traffic.byAccount || {}).some(
    (acc) => acc && ((Number(acc.activeConns) || 0) > 0 || (Number(acc.upSpeed) || 0) > 0 || (Number(acc.downSpeed) || 0) > 0),
  );
  const hasRecentActive = (traffic.recentConnections || []).some((c) => c && c.active);
  const hasHistoryActive = (traffic.connectionHistory || []).some((c) => c && c.active);
  const hadActive = traffic.upSpeed > 0 || traffic.downSpeed > 0 || hasAccActive || hasRecentActive || hasHistoryActive;

  if (hadActive) {
    traffic.upSpeed = 0;
    traffic.downSpeed = 0;
    for (const acc of Object.values(traffic.byAccount)) {
      if (acc && typeof acc === 'object') {
        acc.activeConns = 0;
        acc.upSpeed = 0;
        acc.downSpeed = 0;
      }
    }
    const clearConnActive = (list) => {
      for (const c of list || []) {
        if (c && typeof c === 'object') {
          c.upSpeed = 0;
          c.downSpeed = 0;
          c.active = false;
        }
      }
    };
    clearConnActive(traffic.recentConnections);
    clearConnActive(traffic.connectionHistory);
    diskDirty = true;
  }
  flushDiskIfDue(traffic, diskDirty);
  if (hadActive && streamOnUpdate) {
    try { streamOnUpdate(traffic); } catch { /* ignore */ }
  }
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

  if (isTrafficStreamFresh()) {
    if (backfillByAccountFromByNode(traffic, targetToAccounts)) {
      saveTraffic(traffic);
    }
    return traffic;
  }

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
      if (acc && typeof acc === 'object') {
        acc.activeConns = 0;
        acc.upSpeed = 0;
        acc.downSpeed = 0;
      }
    }
    if (backfillByAccountFromByNode(traffic, targetToAccounts)) saveTraffic(traffic);
    return traffic;
  }

  const { changed } = ingestConnectionsSnapshot(traffic, payload, store, userMap, targetNameMap, memberNameMap);
  if (changed) saveTraffic(traffic);
  return traffic;
}
