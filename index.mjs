import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PROBE_TARGETS,
  DEFAULT_RISK_EXCLUDE_RULES,
  atomicWriteText,
  buildLogicalTargets,
  dataDir,
  getDisabledSourceIds,
  getEnabledNodes,
  getTargetMap,
  loadStore,
  matchNodeRisk,
  normalizeAutoFailoverMode,
  normalizeRiskRules,
  removeSource,
  saveStore,
  setSourceEnabled,
  upsertSourceNodes,
} from './lib/store.mjs';
import { detectKernel, downloadKernel, setCustomKernel } from './lib/kernel.mjs';
import { fetchSubscription, parseSubscriptionContent } from './lib/parser.mjs';
import {
  checkExitIpViaGateway,
  coreStatus,
  ensureCore,
  globalGatewayUrl,
  listNetworkInterfaces,
  nodeIdFromProxyUrl,
  probeUrlViaGateway,
  proxyUrlForAccount,
  proxyUrlForNode,
  proxyUrlForRawNode,
  readUserMap,
  resolveOutboundInterface,
  stopCore,
  testDelays,
} from './lib/core.mjs';
import {
  applyMagpieGlobalProxy,
  applyProviderBindings,
  listProvidersWithAccounts,
  loginsPath,
  providersPath,
  pruneRemovedAccountProxies,
  readGlobalProxySnapshot,
  readMagpieAccountHealth,
  readMagpieGlobalProxy,
  restoreAllBindings,
  restoreGlobalProxy,
  settingsPath,
  syncProviderBindingsPort,
} from './lib/magpie.mjs';
import { loadTraffic, pollTraffic, resetTraffic, startTrafficStream, stopTrafficStream } from './lib/traffic.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_JSON = path.join(dataDir(), 'plugin-state.json');
const LAST_CMD_JSON = path.join(dataDir(), 'plugin-last-cmd.json');
const EXIT_CHECKS_JSON = path.join(dataDir(), 'exit-checks.json');
const SERVICE_CHECKS_JSON = path.join(dataDir(), 'service-checks.json');
const FAILOVER_LOG_JSON = path.join(dataDir(), 'failover-log.json');
const PROBE_JOB_JSON = path.join(dataDir(), 'probe-job.json');
const PROBE_PARTIAL_JSON = path.join(dataDir(), 'probe-partial.json');
const PROBE_WORKER_SCRIPT = path.join(HERE, 'lib', 'probe-worker.mjs');
const PROBE_WORKER_LOG = path.join(dataDir(), 'probe-worker.log');
const PAGE_STATE_JS = path.join(HERE, 'page', 'state.js');
const PAGE_LIVE_JS = path.join(HERE, 'page', 'live.js');

const now = () => new Date().toISOString();

let currentProgress = null;
let currentPartial = null;
let testTaskRunning = false;
let autoBindInFlight = false;
let cmdInFlight = false;
let lastCompletedAt = 0;
let lastStateWrittenAt = 0;
let lastTrafficLiveAt = 0;
let lastMagpieConfigSig = '';
let cachedProbePartial = { mtimeMs: 0, data: null };
const watchdogFailStreaks = new Map(); // "<providerId>:<accountKey>" -> consecutive failure count

function magpieConfigSignature() {
  return [loginsPath(), providersPath(), settingsPath()]
    .map((f) => {
      try {
        return String(Math.trunc(fs.statSync(f).mtimeMs));
      } catch {
        return '0';
      }
    })
    .join('|');
}

function readJson(file, fallback = {}) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  atomicWriteText(file, JSON.stringify(data, null, 2) + '\n');
}

function maskProxyCredentials(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return '';
  try {
    const u = new URL(urlStr);
    if (u.password) u.password = '******';
    return u.toString().replace(/\/$/, '');
  } catch {
    return urlStr;
  }
}

function maskSubscriptionUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return '';
  try {
    const u = new URL(urlStr);
    const params = Array.from(u.searchParams.keys());
    if (params.length > 0) {
      return `${u.origin}${u.pathname}?***`;
    }
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs.length > 1) {
      return `${u.origin}/${segs.slice(0, -1).join('/')}/***`;
    }
    return `${u.origin}${u.pathname}`;
  } catch {
    return '';
  }
}

function sanitizeStateForPage(state) {
  if (!state || typeof state !== 'object') return state;
  const gp = state.magpieGlobalProxy || {};
  return {
    ...state,
    magpieGlobalProxy: {
      proxy: maskProxyCredentials(gp.proxy),
      pluginProxy: maskProxyCredentials(gp.pluginProxy),
      updateProxy: maskProxyCredentials(gp.updateProxy),
    },
    sources: (state.sources || []).map((s) => ({
      ...s,
      url: maskSubscriptionUrl(s.url),
    })),
    targets: (state.targets || []).map((t) => ({
      ...t,
      proxyUrl: maskProxyCredentials(t.proxyUrl),
    })),
    nodes: (state.nodes || []).map((n) => ({
      ...n,
      proxyUrl: maskProxyCredentials(n.proxyUrl),
    })),
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readActiveProbeJob() {
  const job = readJson(PROBE_JOB_JSON, null);
  if (!job || typeof job !== 'object') return null;
  if (job.running) {
    const nowMs = Date.now();
    const freshHeartbeat = nowMs - (job.updatedAt || job.startedAt || 0) < 45000;
    const pidOk = job.pid > 0 ? isPidAlive(job.pid) : nowMs - (job.startedAt || 0) < 12000;
    if (!freshHeartbeat || !pidOk) {
      job.running = false;
      job.progress = null;
      try { writeJson(PROBE_JOB_JSON, job); } catch {}
      try { if (fs.existsSync(PROBE_PARTIAL_JSON)) fs.unlinkSync(PROBE_PARTIAL_JSON); } catch {}
    }
  }
  return job;
}

function isProbeJobRunning() {
  if (testTaskRunning) return true;
  const job = readActiveProbeJob();
  return Boolean(job && job.running);
}

function readProbePartialCached() {
  try {
    const st = fs.statSync(PROBE_PARTIAL_JSON);
    if (cachedProbePartial.data && cachedProbePartial.mtimeMs === st.mtimeMs) {
      return cachedProbePartial.data;
    }
    const data = JSON.parse(fs.readFileSync(PROBE_PARTIAL_JSON, 'utf8'));
    cachedProbePartial = { mtimeMs: st.mtimeMs, data };
    return data;
  } catch {
    return null;
  }
}

function assertSafeWorkerArg(val, label) {
  const s = String(val || '');
  if (!s || /[\r\n\0"]/.test(s)) {
    throw new Error(`测速进程参数非法: ${label}`);
  }
  return s;
}

function launchDetachedProbeWorker(jobId) {
  const isBun = typeof Bun !== 'undefined' || /bun/i.test(path.basename(process.execPath));
  const exe = assertSafeWorkerArg(process.execPath, 'execPath');
  const script = assertSafeWorkerArg(PROBE_WORKER_SCRIPT, 'workerScript');
  const safeId = assertSafeWorkerArg(jobId, 'jobId');
  const safeCwd = assertSafeWorkerArg(HERE, 'cwd');
  const args = isBun ? ['run', script, safeId] : [script, safeId];

  if (process.platform === 'win32') {
    const psQ = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const quoteArg = (a) => (a.includes(' ') || a.includes('\t') || a.includes('\\') ? `"${a}"` : a);
    const cmdLine = [`"${exe}"`, ...args.map(quoteArg)].join(' ');
    const psScript = [
      '$ErrorActionPreference = "Stop"',
      'try {',
      '  $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
      `  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQ(cmdLine)}; CurrentDirectory = ${psQ(safeCwd)}; ProcessStartupInformation = $startup }`,
      '  if ($r.ReturnValue -eq 0 -and $r.ProcessId -gt 0) { Write-Output $r.ProcessId; exit 0 }',
      '} catch {}',
      `$argList = @(${args.map(psQ).join(', ')})`,
      `$p = Start-Process -FilePath ${psQ(exe)} -ArgumentList $argList -WorkingDirectory ${psQ(safeCwd)} -WindowStyle Hidden -PassThru`,
      'Write-Output $p.Id',
    ].join('; ');
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 },
    );
    if (res.error) throw new Error(`启动独立测速进程失败: ${res.error.message}`);
    if (res.status !== 0) {
      const detail = `${res.stderr || ''}\n${res.stdout || ''}`.trim();
      throw new Error(`启动独立测速进程失败: ${detail.slice(0, 240) || `exit ${res.status}`}`);
    }
    return Number(String(res.stdout || '').trim()) || 0;
  }

  const child = spawn(exe, args, { cwd: HERE, detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid || 0;
}

/**
 * Compute strictly monotonic overall progress across delay / exit / service phases (0..99).
 */
export function computeOverallProgress({
  phase,
  done = 0,
  total = 0,
  checkExits = true,
  checkServices = true,
  prevPercent = 0,
}) {
  if (phase === 'finalizing') return Math.min(99, Math.max(prevPercent, 99));
  const wDelay = 20;
  const wExit = checkExits ? 40 : 0;
  const wService = checkServices ? 40 : 0;
  const sum = wDelay + wExit + wService;
  const wDelayNorm = (wDelay / sum) * 98;
  const wExitNorm = (wExit / sum) * 98;
  const wServiceNorm = (wService / sum) * 98;
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 1;
  let computed = 0;
  if (phase === 'delay') {
    computed = Math.round(wDelayNorm * ratio);
  } else if (phase === 'exit') {
    computed = Math.round(wDelayNorm + wExitNorm * ratio);
  } else if (phase === 'service') {
    computed = Math.round(wDelayNorm + wExitNorm + wServiceNorm * ratio);
  }
  return Math.min(99, Math.max(prevPercent, computed));
}

function writePageStateJs(state) {
  lastStateWrittenAt = Date.now();
  atomicWriteText(PAGE_STATE_JS, `window.__MIHOMO_PROXY_STATE__ = ${JSON.stringify(sanitizeStateForPage(state))};\n`);
}

function writeLiveJs({ coreRunning, traffic, progress, partial, completedAt, fromWorker = false }) {
  let effProgress = progress !== undefined ? progress : currentProgress;
  let effPartial = partial !== undefined ? partial : currentPartial;
  let effCompletedAt = completedAt !== undefined ? completedAt : lastCompletedAt;

  if (!fromWorker) {
    const job = readActiveProbeJob();
    if (job?.running) {
      effProgress = job.progress || effProgress;
      effPartial = readProbePartialCached() || effPartial;
    } else if (job?.completedAt) {
      effCompletedAt = Math.max(effCompletedAt || 0, job.completedAt || 0);
    }
  }

  const payload = {
    ts: Date.now(),
    stateTs: lastStateWrittenAt,
    coreRunning: !!coreRunning,
    traffic: traffic || loadTraffic(),
    progress: effProgress || null,
    partial: effPartial || null,
    completedAt: effCompletedAt || 0,
  };
  try {
    atomicWriteText(PAGE_LIVE_JS, `window.__MIHOMO_PROXY_LIVE__ = ${JSON.stringify(payload)};\n`);
  } catch { /* ignore transient write contention */ }
}

function appendFailoverLog(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return;
  const prev = readJson(FAILOVER_LOG_JSON, []);
  const list = [...entries, ...(Array.isArray(prev) ? prev : [])].slice(0, 80);
  writeJson(FAILOVER_LOG_JSON, list);
}

function makeSourceId(prefix, seed) {
  return `${prefix}_${crypto.createHash('sha256').update(`${seed}:${Date.now()}`).digest('hex').slice(0, 8)}`;
}

function choiceFromStoredProxy(proxyUrl, targetMap, userMap, targets) {
  if (!proxyUrl) return '__follow__';
  if (proxyUrl === 'direct') return 'direct';
  const tid = nodeIdFromProxyUrl(proxyUrl, userMap);
  if (!tid) return '__external__';
  if (targetMap.has(tid)) return tid;
  const container = targets.find((t) => t.members?.some((m) => m.id === tid));
  return container ? container.id : '__external__';
}

const REGION_ALIASES = [
  ['US', ['united states', 'usa', '美国', '美西', '美东', '洛杉矶', '圣何塞', '西雅图', '硅谷', '纽约', '达拉斯', '芝加哥', '凤凰城', '弗吉尼亚', '🇺🇸']],
  ['JP', ['japan', '日本', '东京', '大阪', '🇯🇵']],
  ['SG', ['singapore', '新加坡', '狮城', '🇸🇬']],
  ['HK', ['hong kong', 'hongkong', '香港', '🇭🇰']],
  ['TW', ['taiwan', '台湾', '台北', '新北', '🇹🇼']],
  ['KR', ['korea', 'south korea', '韩国', '首尔', '🇰🇷']],
  ['GB', ['united kingdom', 'britain', 'england', '英国', '伦敦', '🇬🇧']],
  ['DE', ['germany', '德国', '法兰克福', '🇩🇪']],
  ['FR', ['france', '法国', '巴黎', '🇫🇷']],
  ['NL', ['netherlands', '荷兰', '阿姆斯特丹', '🇳🇱']],
  ['CA', ['canada', '加拿大', '多伦多', '温哥华', '🇨🇦']],
  ['AU', ['australia', '澳大利亚', '澳洲', '悉尼', '墨尔本', '🇦🇺']],
  ['IN', ['india', '印度', '孟买', '新德里', '🇮🇳']],
  ['TR', ['turkey', 'türkiye', '土耳其', '伊斯坦布尔', '🇹🇷']],
  ['MY', ['malaysia', '马来西亚', '吉隆坡', '🇲🇾']],
  ['TH', ['thailand', '泰国', '曼谷', '🇹🇭']],
  ['VN', ['vietnam', '越南', '胡志明', '河内', '🇻🇳']],
  ['ID', ['indonesia', '印度尼西亚', '印尼', '雅加达', '🇮🇩']],
  ['PH', ['philippines', '菲律宾', '马尼拉', '🇵🇭']],
  ['AE', ['united arab emirates', 'dubai', '阿联酋', '迪拜', '🇦🇪']],
  ['CH', ['switzerland', '瑞士', '苏黎世', '🇨🇭']],
  ['RU', ['russia', '俄罗斯', '莫斯科', '🇷🇺']],
  ['BR', ['brazil', '巴西', '圣保罗', '🇧🇷']],
];

/** Extract normalized ISO-2 country/region key from a target's exit IP or name. */
export function targetCountryKey(target) {
  if (!target) return '';
  const cc = String(target.exitIp?.countryCode || '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(cc)) return cc;
  const haystacks = [target.exitIp?.country, target.name]
    .filter(Boolean)
    .map((v) => String(v).toLowerCase());
  for (const [code, aliases] of REGION_ALIASES) {
    if (haystacks.some((h) => aliases.some((a) => h.includes(a)))) return code;
  }
  return cc;
}

const FAILOVER_COOLDOWN_MS = 30 * 60 * 1000;
const FAILOVER_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
const FAILOVER_DAILY_MAX = 2;

/** Return true if an account hit the 30-min cooldown or >=2 failovers within 24h. */
export function isAccountInFailoverCooldown(providerId, accountKey, logEntries, nowMs = Date.now()) {
  const list = Array.isArray(logEntries) ? logEntries : readJson(FAILOVER_LOG_JSON, []);
  if (!Array.isArray(list) || list.length === 0) return false;
  let dailyCount = 0;
  for (const entry of list) {
    if (!entry || entry.providerId !== providerId || entry.accountKey !== accountKey) continue;
    // Skip onboarding auto-bind entries that had no prior target.
    if (!entry.fromTargetId && String(entry.reason || '').includes('新增账号')) continue;
    const ts = typeof entry.at === 'number' ? entry.at : Date.parse(entry.at || '');
    if (!Number.isFinite(ts)) continue;
    const age = nowMs - ts;
    if (age < 0) continue;
    if (age < FAILOVER_COOLDOWN_MS) return true;
    if (age < FAILOVER_DAILY_WINDOW_MS) {
      dailyCount += 1;
      if (dailyCount >= FAILOVER_DAILY_MAX) return true;
    }
  }
  return false;
}

function buildNameMaps(store, targets) {
  const targetNameMap = {};
  for (const t of targets) {
    targetNameMap[t.id] = { name: t.name, isGroup: t.isGroup };
  }
  const memberNameMap = {};
  for (const n of store.nodes || []) {
    memberNameMap[n.id] = { name: n.name, type: n.type };
  }
  return { targetNameMap, memberNameMap };
}

function migrateBindingsToMergedTargets(store, targets) {
  const memberToGroup = new Map();
  for (const t of targets) {
    if (!t.isGroup) continue;
    for (const m of t.members || []) memberToGroup.set(m.id, t.id);
  }
  let changed = false;
  for (const b of Object.values(store.bindings || {})) {
    if (!b || typeof b !== 'object') continue;
    if (b.proxyNodeId && memberToGroup.has(b.proxyNodeId)) {
      b.proxyNodeId = memberToGroup.get(b.proxyNodeId);
      changed = true;
    }
    if (b.accountNodes) {
      for (const [k, tid] of Object.entries(b.accountNodes)) {
        if (memberToGroup.has(tid)) {
          b.accountNodes[k] = memberToGroup.get(tid);
          changed = true;
        }
      }
    }
  }
  return changed;
}

function matchProbesForProvider(probeTargets, providerId) {
  const enabled = (probeTargets || DEFAULT_PROBE_TARGETS).filter((p) => p.enabled !== false);
  if (enabled.length === 0) return [];
  const pid = String(providerId || '').toLowerCase();
  const specific = enabled.filter(
    (p) => Array.isArray(p.providers) && p.providers.some((tag) => pid.includes(String(tag).toLowerCase())),
  );
  return specific.length > 0 ? specific : enabled;
}

function aggregateTargetServiceStatus(target, serviceChecks) {
  const status = {};
  for (const m of target.members || []) {
    const sc = serviceChecks?.[m.id];
    if (!sc || typeof sc !== 'object') continue;
    for (const [probeId, res] of Object.entries(sc)) {
      if (!res || typeof res !== 'object') continue;
      const cur = status[probeId];
      if (!cur) {
        status[probeId] = { ...res };
      } else if (!cur.ok && res.ok) {
        status[probeId] = { ...res };
      } else if (cur.ok && res.ok && typeof res.ms === 'number' && (cur.ms == null || res.ms < cur.ms)) {
        status[probeId] = { ...res };
      }
    }
  }
  return status;
}

function syncGlobalProxyIfEnabled(store) {
  const mode = store.settings?.globalProxyMode || 'off';
  if (mode === 'off') {
    restoreGlobalProxy();
    return;
  }
  const url = globalGatewayUrl(store);
  const cur = readMagpieGlobalProxy();
  const snap = readGlobalProxySnapshot();
  const prevPlugin = snap?.hadPluginProxy && snap.pluginProxy ? snap.pluginProxy : '';
  const prevUpdate = snap?.hadUpdateProxy && snap.updateProxy ? snap.updateProxy : '';
  const wantPlugin = store.settings.syncPluginProxy
    ? url
    : (cur.pluginProxy.includes('u-global:') ? prevPlugin : undefined);
  const wantUpdate = store.settings.syncUpdateProxy
    ? url
    : (cur.updateProxy.includes('u-global:') ? prevUpdate : undefined);
  if (
    cur.proxy === url &&
    (wantPlugin === undefined || cur.pluginProxy === wantPlugin) &&
    (wantUpdate === undefined || cur.updateProxy === wantUpdate)
  ) {
    return;
  }
  applyMagpieGlobalProxy({
    proxy: url,
    pluginProxy: wantPlugin,
    updateProxy: wantUpdate,
  });
}

async function ensureCoreAndSyncPort(store, kernel, opts = {}) {
  const prevPort = store.gateway.port;
  const st = await ensureCore(store, kernel, opts);
  saveStore(store);
  if (prevPort && store.gateway.port && prevPort !== store.gateway.port) {
    syncProviderBindingsPort(prevPort, store.gateway.port);
  }
  return st;
}

async function probeTargetForProbes(store, target, probes, serviceChecks) {
  const probeUrl = proxyUrlForNode(store, target.id);
  let allOk = true;
  let lastErr = '';
  for (const pt of probes) {
    const res = await probeUrlViaGateway(store, probeUrl, pt.url, 6000);
    const repMember = target.bestMember || target.members?.[0];
    if (repMember?.id) {
      if (!serviceChecks[repMember.id]) serviceChecks[repMember.id] = {};
      serviceChecks[repMember.id][pt.id] = res;
    }
    if (!res.ok) {
      allOk = false;
      lastErr = `${pt.name}: ${res.err || '不可达'}`;
      break;
    }
  }
  return { ok: allOk, err: lastErr };
}

/**
 * Diagnose accounts of a provider (lagging quotas or failed service probes) and
 * optionally replace broken proxies with verified healthy, distinct-exit-IP targets.
 */
async function healProviderAccounts(store, providerId, opts = {}) {
  const isAuto = !!opts.isAuto;
  const failoverMode = normalizeAutoFailoverMode(store.settings);
  if (isAuto && failoverMode === 'off') {
    return { tested: 0, failed: 0, replaced: [], message: '自动故障转移已关闭' };
  }

  const exitChecks = opts.exitChecks || readJson(EXIT_CHECKS_JSON, {});
  const serviceChecks = opts.serviceChecks || readJson(SERVICE_CHECKS_JSON, {});
  const targets = buildLogicalTargets(store, exitChecks);
  const targetMap = new Map(targets.map((t) => [t.id, t]));
  const probes = matchProbesForProvider(store.settings?.probeTargets, providerId);
  if (probes.length === 0) {
    throw new Error('没有启用的业务连通性测试地址，请先在设置中启用至少一项');
  }

  const kernel = detectKernel(store);
  await ensureCoreAndSyncPort(store, kernel, { exitChecks, serviceChecks });

  const { providers } = listProvidersWithAccounts();
  const provider = providers.find((p) => p.id === providerId);
  if (!provider) throw new Error(`找不到供应商: ${providerId}`);

  const healthMap = readMagpieAccountHealth().byAccountKey;
  const userMap = readUserMap();

  const boundAccounts = provider.accounts.map((a) => {
    const tid = choiceFromStoredProxy(a.proxy, targetMap, userMap, targets);
    const uid = `${providerId}:${a.key}`;
    const h = healthMap[uid] || {};
    const target = targetMap.get(tid) || null;
    const svcStatus = target ? aggregateTargetServiceStatus(target, serviceChecks) : {};
    const cachedFailed = probes.some((pt) => svcStatus[pt.id]?.ok === false);
    return {
      account: a,
      uid,
      targetId: tid,
      target,
      quotaStale: !!h.quotaStale,
      staleMinutes: h.staleMinutes || 0,
      cachedFailed,
    };
  });

  const failoverLogs = isAuto ? readJson(FAILOVER_LOG_JSON, []) : [];
  const suspects = boundAccounts.filter((x) => {
    if (!x.target) return false;
    if (isAuto && isAccountInFailoverCooldown(providerId, x.account.key, failoverLogs)) return false;
    return x.quotaStale || x.cachedFailed || opts.checkAll;
  });

  if (suspects.length === 0) {
    return { tested: 0, failed: 0, replaced: [], message: '所有已绑定账号当前均健康，无需替换' };
  }

  const confirmedFailed = [];
  for (const s of suspects) {
    const res = await probeTargetForProbes(store, s.target, probes, serviceChecks);
    if (!res.ok) {
      confirmedFailed.push({ ...s, failReason: res.err });
    }
  }
  writeJson(SERVICE_CHECKS_JSON, serviceChecks);

  if (!opts.autoReplace) {
    return {
      tested: suspects.length,
      failed: confirmedFailed.length,
      replaced: [],
      message:
        confirmedFailed.length > 0
          ? `复测 ${suspects.length} 个可疑账号：${confirmedFailed.length} 个业务连通失败（可点「一键替换异常代理」）`
          : `复测 ${suspects.length} 个可疑账号：节点目前均已连通`,
    };
  }

  if (confirmedFailed.length === 0) {
    return {
      tested: suspects.length,
      failed: 0,
      replaced: [],
      message: `复测 ${suspects.length} 个账号均已恢复连通，无需替换`,
    };
  }

  // Build healthy candidate pool avoiding IPs and targets already used by healthy accounts
  const failedAccountKeys = new Set(confirmedFailed.map((x) => x.account.key));
  const usedIpsByHealthy = new Set();
  const usedTargetCounts = new Map();
  const failedTargetIds = new Set(confirmedFailed.map((x) => x.targetId));

  for (const x of boundAccounts) {
    if (failedAccountKeys.has(x.account.key)) continue;
    if (x.targetId && x.targetId !== '__follow__' && x.targetId !== 'direct' && x.targetId !== '__external__') {
      usedTargetCounts.set(x.targetId, (usedTargetCounts.get(x.targetId) || 0) + 1);
    }
    if (x.target?.exitIp?.ip) usedIpsByHealthy.add(x.target.exitIp.ip);
  }

  const excludeRisky = store.settings?.excludeRiskyNodes !== false;
  const riskRules = Array.isArray(store.settings?.riskExcludeRules)
    ? store.settings.riskExcludeRules
    : DEFAULT_RISK_EXCLUDE_RULES;
  const isRiskyTarget = (t) => matchNodeRisk(t, t.exitIp, riskRules).risky;

  const sortedCandidates = targets
    .filter((t) => {
      if (t.retired || failedTargetIds.has(t.id) || typeof t.bestDelay !== 'number') return false;
      if (excludeRisky && isRiskyTarget(t)) return false;
      // Never auto-failover onto nodes without verified exit IP
      if (isAuto && !t.exitIp?.ip) return false;
      return true;
    })
    .sort((a, b) => a.bestDelay - b.bestDelay);

  const verifiedHealthyCache = new Map();
  const isCandidateHealthy = async (t) => {
    if (verifiedHealthyCache.has(t.id)) return verifiedHealthyCache.get(t.id);
    const svc = aggregateTargetServiceStatus(t, serviceChecks);
    if (probes.some((pt) => svc[pt.id]?.ok === false)) {
      verifiedHealthyCache.set(t.id, false);
      return false;
    }
    const probeRes = await probeTargetForProbes(store, t, probes, serviceChecks);
    verifiedHealthyCache.set(t.id, probeRes.ok);
    return probeRes.ok;
  };

  if (!store.bindings[providerId]) {
    store.bindings[providerId] = { perAccount: true, proxyNodeId: '', accountNodes: {} };
  }
  const binding = store.bindings[providerId];
  binding.perAccount = true;
  if (!binding.accountNodes) binding.accountNodes = {};

  const replaced = [];
  const logEntries = [];
  const accountUrlsToApply = {};

  for (const f of confirmedFailed) {
    if (isAuto && isAccountInFailoverCooldown(providerId, f.account.key, failoverLogs)) continue;
    const fromCountry = targetCountryKey(f.target);
    const regionPool = isAuto && failoverMode === 'same-region' && fromCountry
      ? sortedCandidates.filter((cand) => targetCountryKey(cand) === fromCountry)
      : sortedCandidates;

    let chosen = null;
    // Pass 1: unused target AND unused verified exit IP (prevents piling)
    for (const cand of regionPool) {
      if ((usedTargetCounts.get(cand.id) || 0) > 0) continue;
      const ip = cand.exitIp?.ip || '';
      if (isAuto && !ip) continue;
      if (ip && usedIpsByHealthy.has(ip)) continue;
      if (await isCandidateHealthy(cand)) {
        chosen = cand;
        break;
      }
    }
    // Pass 2 (manual only): pick least-loaded healthy candidate; auto mode prefers skipping over piling
    if (!chosen && !isAuto) {
      const byLoad = regionPool.slice().sort((a, b) => {
        const ca = usedTargetCounts.get(a.id) || 0;
        const cb = usedTargetCounts.get(b.id) || 0;
        if (ca !== cb) return ca - cb;
        return a.bestDelay - b.bestDelay;
      });
      for (const cand of byLoad) {
        if (await isCandidateHealthy(cand)) {
          chosen = cand;
          break;
        }
      }
    }
    if (!chosen) continue;

    usedTargetCounts.set(chosen.id, (usedTargetCounts.get(chosen.id) || 0) + 1);
    if (chosen.exitIp?.ip) usedIpsByHealthy.add(chosen.exitIp.ip);
    binding.accountNodes[f.account.key] = chosen.id;
    accountUrlsToApply[f.account.key] = proxyUrlForAccount(store, providerId, f.account.key);

    const entry = {
      at: now(),
      providerId,
      accountKey: f.account.key,
      fromTargetId: f.targetId,
      fromName: f.target?.name || f.targetId,
      toTargetId: chosen.id,
      toName: chosen.name,
      reason: opts.triggerReason || f.failReason || '业务连通失败',
    };
    replaced.push(entry);
    logEntries.push(entry);
  }

  writeJson(SERVICE_CHECKS_JSON, serviceChecks);

  if (replaced.length > 0) {
    saveStore(store);
    await ensureCoreAndSyncPort(store, kernel, { exitChecks, serviceChecks });
    applyProviderBindings(providerId, { perAccount: true, accountUrls: accountUrlsToApply });
    appendFailoverLog(logEntries);
  }

  return {
    tested: suspects.length,
    failed: confirmedFailed.length,
    replaced,
    message:
      replaced.length > 0
        ? `已为 ${replaced.length} 个异常账号自动替换健康代理（${replaced.map((r) => `${r.accountKey.split(' · ')[0]} → ${r.toName.split(' | ')[0]}`).slice(0, 2).join('；')}${replaced.length > 2 ? ' 等' : ''}）`
        : `检测到 ${confirmedFailed.length} 个异常账号，但未找到可连通 ${probes[0].name} 的健康替代节点`,
  };
}

/**
 * Execute the detached delay / exit-IP / service probe job described in `probe-job.json`.
 */
export async function executeProbeJobFromDisk(jobId) {
  const job = readJson(PROBE_JOB_JSON, null);
  if (!job || job.jobId !== jobId) return;

  job.running = true;
  job.pid = process.pid;
  job.updatedAt = Date.now();
  writeJson(PROBE_JOB_JSON, job);

  const store = loadStore();
  const cmd = job.cmd || {};
  const kernel = detectKernel(store);
  const exitChecks = readJson(EXIT_CHECKS_JSON, {});
  const serviceChecks = readJson(SERVICE_CHECKS_JSON, {});

  const enabledNodes = getEnabledNodes(store);
  const disabledSources = getDisabledSourceIds(store);
  if (enabledNodes.length === 0) {
    const completedAt = Date.now();
    const errMsg = '当前没有已启用的节点，请先启用或导入订阅';
    writeJson(PROBE_JOB_JSON, {
      ...job,
      running: false,
      completedAt,
      updatedAt: completedAt,
      progress: null,
      finalOk: false,
      finalMessage: errMsg,
    });
    try { if (fs.existsSync(PROBE_PARTIAL_JSON)) fs.unlinkSync(PROBE_PARTIAL_JSON); } catch {}
    const stEmpty = await collectState(store, { ok: false, message: errMsg, at: now() }, errMsg);
    writeJson(STATE_JSON, stEmpty);
    writePageStateJs(stEmpty);
    writeLiveJs({ coreRunning: stEmpty.core?.running, traffic: stEmpty.traffic, progress: null, partial: null, completedAt, fromWorker: true });
    return;
  }

  const nodePriority = (n) => {
    if (!Object.prototype.hasOwnProperty.call(store.delays || {}, n.id)) return 0; // untested first
    if (store.delays[n.id] === null) return 1;
    return 2;
  };
  const orderedNodes = enabledNodes
    .slice()
    .sort((a, b) => nodePriority(a) - nodePriority(b));
  const ids = orderedNodes.map((n) => n.id);
  const orderRank = new Map(ids.map((id, idx) => [id, idx]));
  const nodeNameById = new Map(enabledNodes.map((n) => [n.id, n.name]));
  const shortName = (nid) => String(nodeNameById.get(nid) || nid).split(' | ')[0];
  const probeShortName = (pt) => String(pt?.name || pt?.id || '').split('/')[0].trim() || pt?.id || '';

  const doExit = cmd.checkExits !== false;
  const enabledProbes = (store.settings?.probeTargets || DEFAULT_PROBE_TARGETS).filter((p) => p.enabled !== false);
  const doService = cmd.checkServices !== false && enabledProbes.length > 0;
  const totalSteps = 1 + (doExit ? 1 : 0) + (doService ? 1 : 0);

  const liveDelays = { ...(store.delays || {}) };
  const liveExits = { ...exitChecks };
  const liveExitFailed = {};
  const liveServices = { ...serviceChecks };
  const activeMap = new Map();

  let okCount = 0;
  let deadCount = 0;
  let exitOkCount = 0;
  let prevPercent = 0;
  let lastProgressWrite = 0;

  const reportProgress = (phase, step, done, total, force = false) => {
    const percent = computeOverallProgress({
      phase,
      done,
      total,
      checkExits: doExit,
      checkServices: doService,
      prevPercent,
    });
    prevPercent = percent;

    let text = `正在处理 (${done}/${total})…`;
    if (phase === 'delay') {
      text = `步骤 1/${totalSteps} · 延迟测速 (${done}/${total}) · 可用 ${okCount} / 不通 ${deadCount}`;
    } else if (phase === 'exit') {
      text = `步骤 2/${totalSteps} · 核验出口 IP (${done}/${total}) · 已验 ${exitOkCount}`;
    } else if (phase === 'service') {
      text = `步骤 ${step}/${totalSteps} · 业务连通检测 (${done}/${total})`;
    } else if (phase === 'finalizing') {
      text = '正在整理节点分组并热重载网关…';
    }

    const activeIds = Array.from(activeMap.keys());
    const activeDetail = Object.fromEntries([...activeMap.entries()].map(([id, v]) => [id, v.label]));
    const activeNames = [...activeMap.values()].map((v) => v.name).slice(0, 4);

    const t = Date.now();
    if (force || t - lastProgressWrite >= 250 || (total > 0 && done === total)) {
      lastProgressWrite = t;
      const progressObj = {
        running: true,
        phase,
        step,
        totalSteps,
        done,
        total,
        percent,
        activeIds,
        activeDetail,
        activeNames,
        currentNode: activeNames[0] || '',
        text,
      };
      const partialObj = {
        delays: liveDelays,
        exitChecks: liveExits,
        exitFailed: liveExitFailed,
        serviceChecks: liveServices,
      };
      writeJson(PROBE_JOB_JSON, {
        ...job,
        running: true,
        pid: process.pid,
        updatedAt: t,
        progress: progressObj,
      });
      writeJson(PROBE_PARTIAL_JSON, partialObj);
      writeLiveJs({
        coreRunning: true,
        traffic: loadTraffic(),
        progress: progressObj,
        partial: partialObj,
        fromWorker: true,
      });
    }
  };

  try {
    // Stage 1: Latency test (untested nodes first, flushed incrementally every ~3s)
    let doneDelay = 0;
    let lastDelayFlush = Date.now();
    const pendingDelayFlush = {};
    reportProgress('delay', 1, 0, ids.length, true);
    const ds = await testDelays(store, ids, {
      concurrency: 10,
      onStart: (nid) => {
        activeMap.set(nid, { label: '测速中', name: shortName(nid) });
        reportProgress('delay', 1, doneDelay, ids.length);
      },
      onProgress: (done, total, nid, ms) => {
        activeMap.delete(nid);
        doneDelay = done;
        const val = typeof ms === 'number' ? ms : null;
        liveDelays[nid] = val;
        pendingDelayFlush[nid] = val;
        if (val !== null) okCount++;
        else deadCount++;

        const nowFlush = Date.now();
        if (nowFlush - lastDelayFlush >= 3000) {
          lastDelayFlush = nowFlush;
          try {
            const curStore = loadStore();
            const curIds = new Set(curStore.nodes.map((n) => n.id));
            for (const [k, v] of Object.entries(pendingDelayFlush)) {
              if (curIds.has(k)) curStore.delays[k] = v;
              delete pendingDelayFlush[k];
            }
            saveStore(curStore);
          } catch { /* retry next flush */ }
        }
        reportProgress('delay', 1, done, total);
      },
    });
    activeMap.clear();
    reportProgress('delay', 1, ids.length, ids.length, true);

    const latestStore = loadStore();
    const existingIds = new Set(latestStore.nodes.map((n) => n.id));
    for (const [nid, val] of Object.entries(ds)) {
      if (existingIds.has(nid)) latestStore.delays[nid] = val;
    }
    saveStore(latestStore);

    const okNodes = latestStore.nodes
      .filter((n) => !disabledSources.has(n.sourceId) && typeof ds[n.id] === 'number')
      .sort((a, b) => (orderRank.get(a.id) ?? 999999) - (orderRank.get(b.id) ?? 999999));

    // Stage 2: Exit IP probe
    if (doExit && okNodes.length > 0) {
      let cursor = 0;
      let doneExit = 0;
      let lastExitFlush = 0;
      reportProgress('exit', 2, 0, okNodes.length, true);
      const probeWorker = async () => {
        for (;;) {
          const idx = cursor++;
          if (idx >= okNodes.length) return;
          const n = okNodes[idx];
          activeMap.set(n.id, { label: '验 IP 中', name: shortName(n.id) });
          reportProgress('exit', 2, doneExit, okNodes.length);
          try {
            const res = await checkExitIpViaGateway(latestStore, proxyUrlForRawNode(latestStore, n.id));
            liveExits[n.id] = res;
            delete liveExitFailed[n.id];
            exitOkCount++;
          } catch {
            liveExitFailed[n.id] = true;
          } finally {
            activeMap.delete(n.id);
            doneExit++;
          }
          const flushNow = Date.now();
          if (flushNow - lastExitFlush >= 3000) {
            lastExitFlush = flushNow;
            writeJson(EXIT_CHECKS_JSON, liveExits);
          }
          reportProgress('exit', 2, doneExit, okNodes.length);
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, okNodes.length) }, () => probeWorker()));
      activeMap.clear();
      writeJson(EXIT_CHECKS_JSON, liveExits);
      reportProgress('exit', 2, okNodes.length, okNodes.length, true);
    }

    // Stage 3: Service reachability probe
    if (doService && okNodes.length > 0) {
      const serviceStep = doExit ? 3 : 2;
      const tasks = [];
      for (const n of okNodes) {
        for (const pt of enabledProbes) tasks.push({ node: n, probe: pt });
      }
      const activeSvcCount = new Map();
      let cursor = 0;
      let doneSvc = 0;
      let lastSvcFlush = 0;
      reportProgress('service', serviceStep, 0, tasks.length, true);
      const svcWorker = async () => {
        for (;;) {
          const idx = cursor++;
          if (idx >= tasks.length) return;
          const { node, probe } = tasks[idx];
          activeSvcCount.set(node.id, (activeSvcCount.get(node.id) || 0) + 1);
          activeMap.set(node.id, { label: probeShortName(probe), name: shortName(node.id) });
          reportProgress('service', serviceStep, doneSvc, tasks.length);

          try {
            const res = await probeUrlViaGateway(latestStore, proxyUrlForRawNode(latestStore, node.id), probe.url, 5500);
            if (!liveServices[node.id]) liveServices[node.id] = {};
            liveServices[node.id][probe.id] = res;
          } finally {
            const left = (activeSvcCount.get(node.id) || 1) - 1;
            if (left <= 0) {
              activeSvcCount.delete(node.id);
              activeMap.delete(node.id);
            } else {
              activeSvcCount.set(node.id, left);
            }
            doneSvc++;
          }
          const flushNow = Date.now();
          if (flushNow - lastSvcFlush >= 3000) {
            lastSvcFlush = flushNow;
            writeJson(SERVICE_CHECKS_JSON, liveServices);
          }
          reportProgress('service', serviceStep, doneSvc, tasks.length);
        }
      };
      await Promise.all(Array.from({ length: Math.min(10, tasks.length) }, () => svcWorker()));
      activeMap.clear();
      writeJson(SERVICE_CHECKS_JSON, liveServices);
      reportProgress('service', serviceStep, tasks.length, tasks.length, true);
    }

    // Finalizing
    activeMap.clear();
    reportProgress('finalizing', totalSteps, 1, 1, true);

    const freshStore = loadStore();
    const freshIds = new Set(freshStore.nodes.map((n) => n.id));
    for (const [nid, val] of Object.entries(ds)) {
      if (freshIds.has(nid)) freshStore.delays[nid] = val;
    }
    const targetsAfter = buildLogicalTargets(freshStore, liveExits);
    migrateBindingsToMergedTargets(freshStore, targetsAfter);
    saveStore(freshStore);
    if (freshStore.nodes.length > 0) {
      await ensureCoreAndSyncPort(freshStore, kernel, { exitChecks: liveExits, serviceChecks: liveServices });
      syncGlobalProxyIfEnabled(freshStore);
    }

    const groupCount = targetsAfter.filter((t) => t.isGroup).length;
    const msg =
      `测速完成：${okCount}/${ids.length} 可用` +
      (doExit ? `，核验 ${exitOkCount} 出口 IP，整合成 ${targetsAfter.length} 组（${groupCount} 多协议组）` : '') +
      (doService ? `，完成 ${enabledProbes.map((p) => p.name).join('/')} 校验` : '');

    const completedAt = Date.now();
    writeJson(PROBE_JOB_JSON, {
      ...job,
      running: false,
      completedAt,
      updatedAt: completedAt,
      progress: null,
      finalOk: true,
      finalMessage: msg,
    });
    try { if (fs.existsSync(PROBE_PARTIAL_JSON)) fs.unlinkSync(PROBE_PARTIAL_JSON); } catch {}

    const finalState = await collectState(freshStore, { ok: true, message: msg, at: now() }, null);
    writeJson(STATE_JSON, finalState);
    writePageStateJs(finalState);
    writeLiveJs({
      coreRunning: true,
      traffic: finalState.traffic,
      progress: null,
      partial: null,
      completedAt,
      fromWorker: true,
    });
  } catch (err) {
    const errMsg = `测速出错：${err?.message || err}`;
    try {
      fs.mkdirSync(path.dirname(PROBE_WORKER_LOG), { recursive: true });
      fs.appendFileSync(PROBE_WORKER_LOG, `[${now()}] ${err?.stack || errMsg}\n`, 'utf8');
    } catch {}
    const completedAt = Date.now();
    writeJson(PROBE_JOB_JSON, {
      ...job,
      running: false,
      completedAt,
      updatedAt: completedAt,
      progress: null,
      finalOk: false,
      finalMessage: errMsg,
    });
    try { if (fs.existsSync(PROBE_PARTIAL_JSON)) fs.unlinkSync(PROBE_PARTIAL_JSON); } catch {}

    const errStore = loadStore();
    const errState = await collectState(errStore, { ok: false, message: errMsg, at: now() }, errMsg);
    writeJson(STATE_JSON, errState);
    writePageStateJs(errState);
    writeLiveJs({
      coreRunning: errState.core?.running,
      traffic: errState.traffic,
      progress: null,
      partial: null,
      completedAt,
      fromWorker: true,
    });
  }
}

async function executeCommand(cmd, store) {
  const action = String(cmd?.action || '');
  const exitChecks = readJson(EXIT_CHECKS_JSON, {});
  const serviceChecks = readJson(SERVICE_CHECKS_JSON, {});

  if (action === 'silent_refresh') {
    return null;
  }

  if (!action || action === 'refresh' || action === 'traffic_refresh') {
    return { ok: true, message: action === 'traffic_refresh' ? '已刷新实时监控' : '已刷新状态', at: now() };
  }

  if (action === 'kernel_set') {
    const res = setCustomKernel(store, cmd.path || '');
    saveStore(store);
    if (res.cleared) return { ok: true, message: '已清除自定义内核路径，恢复自动探测', at: now() };
    return { ok: true, message: `内核已验证并保存：${res.path} (${res.version})`, at: now() };
  }

  if (action === 'kernel_download') {
    const res = await downloadKernel(store, {
      beforeReplace: async (destPath) => {
        const status = await coreStatus(store);
        if (status.running && status.exe && status.exe.toLowerCase() === destPath.toLowerCase()) {
          await stopCore(store);
        }
      },
    });
    const downloaded = store.kernel.autoDownloadedPath;
    Object.assign(store, loadStore());
    store.kernel.autoDownloadedPath = downloaded;
    saveStore(store);
    return { ok: true, message: `已下载内核 ${res.version} 到 ${res.path}`, at: now() };
  }

  if (action === 'network_save') {
    const mode = cmd.interfaceMode === 'manual' || cmd.interfaceMode === 'none' ? cmd.interfaceMode : 'auto';
    const ifaceName = mode === 'manual' ? String(cmd.interfaceName || '').trim() : '';
    const mergeByIp = cmd.mergeByIp !== false;
    const autoBindNewAccounts =
      cmd.autoBindNewAccounts === undefined ? store.settings?.autoBindNewAccounts !== false : cmd.autoBindNewAccounts !== false;
    const autoBindProviders = Array.isArray(cmd.autoBindProviders)
      ? Array.from(new Set(cmd.autoBindProviders.map((x) => String(x || '').trim()).filter(Boolean)))
      : (Array.isArray(store.settings?.autoBindProviders) ? store.settings.autoBindProviders : []);
    const excludeRiskyNodes =
      cmd.excludeRiskyNodes === undefined ? store.settings?.excludeRiskyNodes !== false : cmd.excludeRiskyNodes !== false;
    const riskExcludeRules =
      cmd.riskExcludeRules === undefined
        ? (Array.isArray(store.settings?.riskExcludeRules) ? store.settings.riskExcludeRules : [...DEFAULT_RISK_EXCLUDE_RULES])
        : normalizeRiskRules(cmd.riskExcludeRules);
    store.settings = {
      ...store.settings,
      mergeByIp,
      autoBindNewAccounts,
      autoBindProviders,
      excludeRiskyNodes,
      riskExcludeRules,
      interfaceMode: mode,
      interfaceName: ifaceName,
    };
    if (autoBindProviders.length > 0) {
      const curProviders = listProvidersWithAccounts().providers;
      for (const pid of autoBindProviders) {
        if (!store.bindings[pid]) {
          const prov = curProviders.find((x) => x.id === pid);
          store.bindings[pid] = {
            perAccount: false,
            proxyNodeId: '',
            accountNodes: {},
            knownAccountKeys: (prov?.accounts || []).map((a) => a.key),
          };
        }
      }
    }
    saveStore(store);

    const status = await coreStatus(store);
    if (status.running && store.nodes.length > 0) {
      await ensureCoreAndSyncPort(store, detectKernel(store), { exitChecks, serviceChecks });
      syncGlobalProxyIfEnabled(store);
    }
    const eff = resolveOutboundInterface(store);
    const bindScope = !autoBindNewAccounts
      ? '关闭'
      : (autoBindProviders.length > 0 ? `开启（仅 ${autoBindProviders.join('、')}）` : '开启（全部按账号供应商）');
    return {
      ok: true,
      message: `已保存设置：出站=${eff.label}，同 IP 整合=${mergeByIp ? '开启' : '关闭'}，新增账号自动绑定=${bindScope}`,
      at: now(),
    };
  }

  if (action === 'global_proxy_save') {
    const gpMode = cmd.globalProxyMode === 'auto' || cmd.globalProxyMode === 'manual' ? cmd.globalProxyMode : 'off';
    if (gpMode !== 'off' && store.nodes.length === 0) {
      throw new Error('当前没有可用节点，请先导入订阅后再开启 Magpie 全局代理接管');
    }
    store.settings = {
      ...store.settings,
      globalProxyMode: gpMode,
      globalProxyTargetId: gpMode === 'manual' ? String(cmd.globalProxyTargetId || '') : '',
      syncPluginProxy: gpMode === 'off' ? false : cmd.syncPluginProxy === true,
      syncUpdateProxy: gpMode === 'off' ? false : cmd.syncUpdateProxy === true,
    };
    saveStore(store);

    if (gpMode !== 'off') {
      const kernel = detectKernel(store);
      await ensureCoreAndSyncPort(store, kernel, { exitChecks, serviceChecks });
    }
    syncGlobalProxyIfEnabled(store);

    return {
      ok: true,
      message:
        gpMode === 'off'
          ? '已关闭 Magpie 全局代理接管'
          : `已将 Magpie 全局代理同步为共享网关（127.0.0.1:${store.gateway.port}）`,
      at: now(),
    };
  }

  if (action === 'probes_save') {
    const rawList = Array.isArray(cmd.probeTargets) ? cmd.probeTargets : [];
    const cleaned = [];
    const seen = new Set();
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const url = String(item.url || '').trim();
      let u;
      try { u = new URL(url); } catch { continue; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      const id = String(item.id || '').trim() || ('p_' + crypto.createHash('sha256').update(url).digest('hex').slice(0, 8));
      if (seen.has(id)) continue;
      seen.add(id);
      cleaned.push({
        id,
        name: String(item.name || '').trim() || u.hostname,
        url,
        enabled: item.enabled !== false,
        providers: Array.isArray(item.providers) ? item.providers.map((x) => String(x).toLowerCase()) : [],
      });
    }
    if (cleaned.length === 0) throw new Error('请至少保留一个有效的 http(s):// 测试地址');
    const autoFailoverMode = cmd.autoFailoverMode !== undefined
      ? normalizeAutoFailoverMode({ autoFailoverMode: cmd.autoFailoverMode })
      : (cmd.autoFailover === false ? 'off' : normalizeAutoFailoverMode(store.settings));
    const autoFailover = autoFailoverMode !== 'off';
    store.settings = {
      ...store.settings,
      autoFailover,
      autoFailoverMode,
      probeTargets: cleaned,
    };
    saveStore(store);
    const modeLabel = autoFailoverMode === 'off' ? '关闭' : autoFailoverMode === 'any' ? '允许跨区' : '仅同区域';
    return {
      ok: true,
      message: `已保存 ${cleaned.length} 项连通性测试地址（自动故障转移=${modeLabel}）`,
      at: now(),
    };
  }

  if (action === 'source_add') {
    const url = String(cmd.url || '').trim();
    const { text, userinfo, filename } = await fetchSubscription(url);
    const sourceId = makeSourceId('sub', url);
    const parsed = parseSubscriptionContent(text, sourceId);
    const name = String(cmd.name || '').trim() || filename || new URL(url).hostname;
    Object.assign(store, loadStore());
    const result = upsertSourceNodes(
      store,
      { id: sourceId, name, kind: 'url', url, userinfo, updatedAt: now(), error: '' },
      parsed.nodes,
      exitChecks,
    );
    saveStore(store);
    const status = await coreStatus(store);
    if (status.running) {
      await ensureCoreAndSyncPort(store, detectKernel(store), { exitChecks, serviceChecks });
      syncGlobalProxyIfEnabled(store);
    }
    return {
      ok: true,
      message:
        `已导入订阅「${result.source.name}」：${result.addedCount} 个节点` +
        (parsed.filteredAds ? `（已过滤 ${parsed.filteredAds} 个广告节点）` : ''),
      at: now(),
    };
  }

  if (action === 'source_import') {
    const content = String(cmd.content || '');
    const name = String(cmd.name || '').trim() || `手动导入 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    const sourceId = makeSourceId('imp', `${name}:${content.slice(0, 64)}`);
    const parsed = parseSubscriptionContent(content, sourceId);
    const result = upsertSourceNodes(
      store,
      { id: sourceId, name, kind: 'paste', url: '', userinfo: '', updatedAt: now(), error: '' },
      parsed.nodes,
      exitChecks,
    );
    saveStore(store);
    const status = await coreStatus(store);
    if (status.running) {
      await ensureCoreAndSyncPort(store, detectKernel(store), { exitChecks, serviceChecks });
      syncGlobalProxyIfEnabled(store);
    }
    return {
      ok: true,
      message: `已导入「${result.source.name}」：${result.addedCount} 个节点`,
      at: now(),
    };
  }

  if (action === 'source_refresh') {
    const sourceId = String(cmd.sourceId || '');
    const src = store.sources.find((s) => s.id === sourceId);
    if (!src) throw new Error('找不到该订阅');
    if (src.kind !== 'url' || !src.url) throw new Error('手动粘贴导入的来源不支持远程刷新');
    try {
      const { text, userinfo } = await fetchSubscription(src.url);
      const parsed = parseSubscriptionContent(text, src.id);
      Object.assign(store, loadStore());
      const curSrc = store.sources.find((s) => s.id === sourceId) || src;
      const res = upsertSourceNodes(
        store,
        {
          id: curSrc.id,
          name: curSrc.name,
          kind: 'url',
          url: curSrc.url,
          enabled: curSrc.enabled !== false,
          userinfo,
          updatedAt: now(),
          error: '',
        },
        parsed.nodes,
        exitChecks,
      );
      saveStore(store);
      const status = await coreStatus(store);
      if (status.running && curSrc.enabled !== false) {
        await ensureCoreAndSyncPort(store, detectKernel(store), { exitChecks, serviceChecks });
        syncGlobalProxyIfEnabled(store);
      }
      return {
        ok: true,
        message: `订阅「${curSrc.name}」已更新：${res.addedCount} 个节点` +
          (res.retiredCount ? `（保留 ${res.retiredCount} 个已绑定旧节点）` : ''),
        at: now(),
      };
    } catch (err) {
      Object.assign(store, loadStore());
      const curSrc = store.sources.find((s) => s.id === sourceId);
      if (curSrc) {
        curSrc.error = err?.message || String(err);
        saveStore(store);
      }
      throw err;
    }
  }

  if (action === 'source_toggle') {
    const sourceId = String(cmd.sourceId || '');
    const enabled = cmd.enabled !== false;
    const res = setSourceEnabled(store, sourceId, enabled);
    saveStore(store);

    const targets = buildLogicalTargets(store, exitChecks);
    const status = await coreStatus(store);
    if (targets.length === 0) {
      if (status.running) await stopCore(store);
      restoreGlobalProxy();
      return {
        ok: true,
        message: `已禁用「${res.source.name}」（当前无已启用节点，已暂停私有核心）`,
        at: now(),
      };
    }
    if (status.running || (enabled && Object.keys(store.bindings || {}).length > 0)) {
      await ensureCoreAndSyncPort(store, detectKernel(store), { exitChecks, serviceChecks });
      syncGlobalProxyIfEnabled(store);
    }
    const keptBoundCount = !enabled
      ? targets.filter((t) => t.sourceId === sourceId && t.sourceDisabled).length
      : 0;
    const note = keptBoundCount > 0
      ? `（已屏蔽未绑定节点，保留 ${keptBoundCount} 组当前账号正在使用的节点以免断连）`
      : '';
    return {
      ok: true,
      message: `${enabled ? '已启用' : '已禁用'}订阅「${res.source.name}」（${res.nodeCount} 个节点）${note}`,
      at: now(),
    };
  }

  if (action === 'source_delete') {
    const sourceId = String(cmd.sourceId || '');
    const src = store.sources.find((s) => s.id === sourceId);
    const removed = removeSource(store, sourceId);
    saveStore(store);
    const status = await coreStatus(store);
    if (store.nodes.length === 0) {
      if (status.running) await stopCore(store);
      restoreGlobalProxy();
      store.settings = {
        ...store.settings,
        globalProxyMode: 'off',
        globalProxyTargetId: '',
        syncPluginProxy: false,
        syncUpdateProxy: false,
      };
      saveStore(store);
    } else if (status.running) {
      await ensureCoreAndSyncPort(store, detectKernel(store), { exitChecks, serviceChecks });
      syncGlobalProxyIfEnabled(store);
    }
    return { ok: true, message: `已删除「${src?.name || sourceId}」（移除 ${removed} 个节点）`, at: now() };
  }

  if (action === 'core_start' || action === 'core_restart') {
    const kernel = detectKernel(store);
    const st = await ensureCoreAndSyncPort(store, kernel, {
      forceRestart: action === 'core_restart',
      exitChecks,
      serviceChecks,
    });
    syncGlobalProxyIfEnabled(store);
    return {
      ok: true,
      message: `私有 mihomo 核心已启动，网关 127.0.0.1:${st.gatewayPort}（网卡 ${st.interfaceName || '系统默认'}）`,
      at: now(),
    };
  }

  if (action === 'core_stop') {
    await stopCore(store);
    restoreGlobalProxy();
    return { ok: true, message: '私有 mihomo 核心已停止（已自动还原 Magpie 全局代理）', at: now() };
  }

  if (action === 'test_delays') {
    const activeJob = readActiveProbeJob();
    if (activeJob?.running) {
      return {
        ok: true,
        pending: true,
        jobId: activeJob.jobId,
        message: '测速任务已在后台进行中…',
        at: now(),
      };
    }
    const ids = getEnabledNodes(store).map((n) => n.id);
    if (ids.length === 0) throw new Error('当前没有已启用的节点，请先启用或导入订阅');

    const kernel = detectKernel(store);
    await ensureCoreAndSyncPort(store, kernel, { exitChecks, serviceChecks });

    const jobId = `pj_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = Date.now();
    const doExit = cmd.checkExits !== false;
    const enabledProbes = (store.settings?.probeTargets || DEFAULT_PROBE_TARGETS).filter((p) => p.enabled !== false);
    const doService = cmd.checkServices !== false && enabledProbes.length > 0;
    const totalSteps = 1 + (doExit ? 1 : 0) + (doService ? 1 : 0);

    const initProgress = {
      running: true,
      phase: 'delay',
      step: 1,
      totalSteps,
      done: 0,
      total: ids.length,
      percent: 0,
      activeIds: [],
      activeDetail: {},
      activeNames: [],
      currentNode: '',
      text: `正在启动独立测速进程（共 ${ids.length} 个节点）…`,
    };
    const initPartial = {
      delays: { ...(store.delays || {}) },
      exitChecks: { ...exitChecks },
      exitFailed: {},
      serviceChecks: { ...serviceChecks },
    };

    writeJson(PROBE_JOB_JSON, {
      jobId,
      pid: 0,
      running: true,
      startedAt,
      updatedAt: startedAt,
      cmd: {
        checkExits: cmd.checkExits !== false,
        checkServices: cmd.checkServices !== false,
      },
      progress: initProgress,
    });
    writeJson(PROBE_PARTIAL_JSON, initPartial);
    writeLiveJs({
      coreRunning: true,
      traffic: loadTraffic(),
      progress: initProgress,
      partial: initPartial,
      fromWorker: true,
    });

    try {
      const workerPid = launchDetachedProbeWorker(jobId);
      if (workerPid > 0) {
        const curJob = readJson(PROBE_JOB_JSON, null);
        if (curJob && curJob.jobId === jobId && curJob.running && !curJob.pid) {
          curJob.pid = workerPid;
          writeJson(PROBE_JOB_JSON, curJob);
        }
      }
    } catch (err) {
      writeJson(PROBE_JOB_JSON, {
        jobId,
        running: false,
        startedAt,
        updatedAt: Date.now(),
        completedAt: Date.now(),
        progress: null,
        finalOk: false,
        finalMessage: err?.message || String(err),
      });
      throw err;
    }

    return {
      ok: true,
      pending: true,
      jobId,
      message: `已启动后台测速与出口 IP 核验（共 ${ids.length} 个节点）…`,
      at: now(),
    };
  }

  if (action === 'diagnose_and_heal') {
    const providerId = String(cmd.providerId || 'codex').trim();
    const res = await healProviderAccounts(store, providerId, {
      autoReplace: !!cmd.autoReplace,
      checkAll: !!cmd.checkAll,
      exitChecks,
      serviceChecks,
      triggerReason: cmd.autoReplace ? '手动一键替换异常代理' : '手动复测',
    });
    return { ok: true, message: res.message, at: now() };
  }

  if (action === 'apply_bindings') {
    const providerId = String(cmd.providerId || '').trim();
    if (!providerId) throw new Error('未选择供应商');
    const perAccount = !!cmd.perAccount;
    const proxyNodeId = String(cmd.proxyNodeId || '__follow__');
    const accountNodes = cmd.accountNodes && typeof cmd.accountNodes === 'object' ? cmd.accountNodes : {};

    const targetMap = getTargetMap(store, exitChecks);
    const validateChoice = (v) => {
      if (!v || v === '__follow__' || v === 'direct') return v || '__follow__';
      if (v === '__external__') return '__external__';
      if (!targetMap.has(v)) throw new Error(`所选节点/整合组不存在或已删除: ${v}`);
      return v;
    };

    const cleanProxyChoice = validateChoice(proxyNodeId);
    const cleanAccountChoices = {};
    if (perAccount) {
      for (const [k, rawVal] of Object.entries(accountNodes)) {
        const c = validateChoice(String(rawVal || '__follow__'));
        if (c === '__external__') continue;
        cleanAccountChoices[k] = c;
      }
    }

    const usesGatewayNode =
      (cleanProxyChoice !== '__follow__' && cleanProxyChoice !== 'direct' && cleanProxyChoice !== '__external__') ||
      (perAccount &&
        Object.values(cleanAccountChoices).some(
          (v) => v && v !== '__follow__' && v !== 'direct' && v !== '__external__',
        ));

    const curProv = listProvidersWithAccounts().providers.find((x) => x.id === providerId);
    const knownSet = new Set([
      ...(curProv?.accounts || []).map((a) => a.key),
      ...Object.keys(cleanAccountChoices),
    ]);

    store.bindings[providerId] = {
      perAccount,
      proxyNodeId: cleanProxyChoice === '__external__' || cleanProxyChoice === '__follow__' ? '' : cleanProxyChoice,
      accountNodes: Object.fromEntries(
        Object.entries(cleanAccountChoices).filter(([, v]) => v && v !== '__follow__' && v !== 'direct'),
      ),
      ...(perAccount ? { knownAccountKeys: Array.from(knownSet) } : {}),
    };
    saveStore(store);

    if (usesGatewayNode) {
      const kernel = detectKernel(store);
      await ensureCoreAndSyncPort(store, kernel, { exitChecks, serviceChecks });
      syncGlobalProxyIfEnabled(store);
    }

    let proxyUrl;
    if (cleanProxyChoice === '__follow__') proxyUrl = '';
    else if (cleanProxyChoice === 'direct') proxyUrl = 'direct';
    else if (cleanProxyChoice !== '__external__') proxyUrl = proxyUrlForNode(store, cleanProxyChoice);

    const accountUrls = {};
    if (perAccount) {
      for (const [k, c] of Object.entries(cleanAccountChoices)) {
        if (c === '__follow__') accountUrls[k] = '';
        else if (c === 'direct') accountUrls[k] = 'direct';
        else accountUrls[k] = proxyUrlForAccount(store, providerId, k);
      }
    }

    applyProviderBindings(providerId, { perAccount, proxyUrl, accountUrls });
    const count = perAccount ? Object.values(cleanAccountChoices).filter((v) => v !== '__follow__').length : 0;
    return {
      ok: true,
      message: perAccount
        ? `已将「${providerId}」的按账号独立代理写入 providers.json（已配置 ${count} 个账号，下个请求生效）`
        : `已将「${providerId}」的代理写入 providers.json（下个请求生效）`,
      at: now(),
    };
  }

  if (action === 'restore_bindings') {
    const res = restoreAllBindings();
    store.bindings = {};
    store.settings = {
      ...store.settings,
      globalProxyMode: 'off',
      globalProxyTargetId: '',
      syncPluginProxy: false,
      syncUpdateProxy: false,
    };
    saveStore(store);
    const status = await coreStatus(store);
    if (status.running && store.nodes.length > 0) {
      await ensureCoreAndSyncPort(store, detectKernel(store), { exitChecks, serviceChecks });
    }
    return {
      ok: true,
      message: res.restored.length
        ? `已还原 ${res.restored.join('、')} 的原始代理设置（并关闭全局代理同步）`
        : '已关闭全局代理同步（无其他需要还原的记录）',
      at: now(),
    };
  }

  if (action === 'traffic_reset') {
    const empty = resetTraffic();
    writeLiveJs({ coreRunning: (await coreStatus(store)).running, traffic: empty, progress: currentProgress });
    return { ok: true, message: '已清零流量统计记录', at: now() };
  }

  throw new Error(`未知命令: ${action}`);
}

async function collectState(store, last, error) {
  const kernel = detectKernel(store);
  const core = await coreStatus(store);
  const exitChecks = readJson(EXIT_CHECKS_JSON, {});
  const serviceChecks = readJson(SERVICE_CHECKS_JSON, {});
  const targets = buildLogicalTargets(store, exitChecks);
  const targetMap = new Map(targets.map((t) => [t.id, t]));
  const userMap = readUserMap();
  const { providers, hasRestore } = listProvidersWithAccounts();
  const healthMap = readMagpieAccountHealth().byAccountKey;
  const magpieGlobalProxy = readMagpieGlobalProxy();
  const failoverLog = readJson(FAILOVER_LOG_JSON, []);
  const lastCmdRec = readJson(LAST_CMD_JSON, {});

  const riskRules = Array.isArray(store.settings?.riskExcludeRules)
    ? store.settings.riskExcludeRules
    : DEFAULT_RISK_EXCLUDE_RULES;
  const enrichedTargets = targets.map((t) => {
    const risk = matchNodeRisk(t, t.exitIp, riskRules);
    return {
      ...t,
      proxyUrl: proxyUrlForNode(store, t.id),
      serviceStatus: aggregateTargetServiceStatus(t, serviceChecks),
      riskReason: risk.risky ? risk.reason : '',
    };
  });
  const enrichedTargetMap = new Map(enrichedTargets.map((t) => [t.id, t]));

  const enrichedProviders = providers.map((p) => {
    const currentChoice = choiceFromStoredProxy(p.proxy, targetMap, userMap, targets);
    const relevantProbes = matchProbesForProvider(store.settings?.probeTargets, p.id);
    const accounts = p.accounts.map((a) => {
      const choice = choiceFromStoredProxy(a.proxy, targetMap, userMap, targets);
      const t = enrichedTargetMap.get(choice);
      const mh = healthMap[`${p.id}:${a.key}`] || {};
      let probeFailed = false;
      let probeError = '';
      if (t && t.serviceStatus) {
        for (const pt of relevantProbes) {
          const st = t.serviceStatus[pt.id];
          if (st && st.ok === false) {
            probeFailed = true;
            probeError = `${pt.name}: ${st.err || '不可达'}`;
            break;
          }
        }
      }
      const issues = [];
      if (mh.quotaStale) issues.push(`额度滞后 ${mh.staleMinutes}m`);
      if (probeFailed) issues.push(probeError);
      return {
        ...a,
        currentChoice: choice,
        health: {
          quotaStale: !!mh.quotaStale,
          staleMinutes: mh.staleMinutes || 0,
          asOf: mh.asOf || '',
          remainingPct: mh.remainingPct ?? null,
          rateLimited: !!mh.rateLimited,
          limitError: mh.limitError || '',
          probeFailed,
          probeError,
          issueText: issues.join(' · '),
        },
      };
    });
    const hasPerAccount = accounts.some((a) => !!a.proxy);
    return {
      ...p,
      currentChoice,
      hasPerAccount,
      accounts,
    };
  });

  const disabledSources = getDisabledSourceIds(store);
  const keptMemberIds = new Set();
  for (const t of targets) {
    for (const m of t.members || []) {
      if (m?.id) keptMemberIds.add(m.id);
    }
  }
  const nodes = (store.nodes || [])
    .filter((n) => n && (!disabledSources.has(n.sourceId) || keptMemberIds.has(n.id)))
    .map((n) => {
      const hasTested = store.delays != null && Object.prototype.hasOwnProperty.call(store.delays, n.id);
      const d = store.delays?.[n.id];
      return {
        id: n.id,
        sourceId: n.sourceId,
        name: n.name,
        type: n.type,
        server: n.server || '',
        retired: !!n.retired,
        sourceDisabled: disabledSources.has(n.sourceId),
        delay: typeof d === 'number' ? d : (hasTested ? null : undefined),
        exitIp: exitChecks?.[n.id] || null,
        serviceStatus: serviceChecks?.[n.id] || {},
        proxyUrl: proxyUrlForNode(store, n.id),
      };
    });

  const { targetNameMap, memberNameMap } = buildNameMaps(store, targets);
  const traffic = core.running
    ? await pollTraffic(store, userMap, targetNameMap, memberNameMap)
    : loadTraffic();

  const interfaces = listNetworkInterfaces();
  const effectiveInterface = resolveOutboundInterface(store);

  const primaryProvider = enrichedProviders[0] || null;
  const totalAccounts = primaryProvider ? primaryProvider.accounts.length : 0;
  const activeBindings = primaryProvider
    ? primaryProvider.accounts.filter((a) => a.currentChoice && a.currentChoice !== '__follow__').length
    : 0;
  const validDelays = enrichedTargets.map((t) => t.bestDelay).filter((d) => typeof d === 'number');
  const fastestDelay = validDelays.length ? Math.min(...validDelays) : null;
  const uniqueExitIps = new Set(enrichedTargets.map((t) => t.exitIp?.ip).filter(Boolean)).size;

  lastMagpieConfigSig = magpieConfigSignature();
  writeLiveJs({ coreRunning: core.running, traffic, progress: currentProgress });
  invalidateStreamContext();
  syncTrafficStream(store, core.running);

  return {
    generatedAt: now(),
    lastCmdId: typeof lastCmdRec?.id === 'string' ? lastCmdRec.id : '',
    kernel,
    core,
    gateway: {
      port: store.gateway.port,
      controllerPort: store.gateway.controllerPort,
    },
    settings: store.settings,
    magpieGlobalProxy,
    network: {
      interfaces,
      effectiveInterface,
    },
    summary: {
      providerName: primaryProvider ? primaryProvider.name : '-',
      activeBindings,
      totalAccounts,
      targetCount: enrichedTargets.length,
      uniqueExitIps,
      fastestDelay,
      effectiveNic: effectiveInterface.name || (effectiveInterface.mode === 'none' ? '系统默认' : '自动'),
    },
    sources: store.sources || [],
    targets: enrichedTargets,
    nodes,
    providers: enrichedProviders,
    hasRestore,
    traffic,
    failoverLog: Array.isArray(failoverLog) ? failoverLog.slice(0, 30) : [],
    last: last || null,
    error: error || null,
  };
}

export async function runHost(options = {}) {
  const store = loadStore();
  let last = null;
  let error = null;

  const cmdTs = Number(String(options.cmdId || '').split('-')[0]);
  const fresh = !Number.isFinite(cmdTs) || cmdTs < 1e12 ? true : Date.now() - cmdTs < 120000;

  try {
    const cmd = options.cmd;
    const done = readJson(LAST_CMD_JSON, {});
    if (cmd && options.cmdId && done.id !== options.cmdId && fresh) {
      cmdInFlight = true;
      try {
        try {
          last = await executeCommand(cmd, store);
        } catch (err) {
          error = err?.message || String(err);
          last = { ok: false, message: error, at: now() };
        }
        writeJson(LAST_CMD_JSON, { id: options.cmdId, at: Date.now() });
      } finally {
        cmdInFlight = false;
      }
    }
  } catch (err) {
    error = err?.message || String(err);
  }

  Object.assign(store, loadStore());

  const cmdAction = String(options?.cmd?.action || '');
  if (!error && cmdAction !== 'restore_bindings') {
    try {
      await pruneRemovedAccountsIfNeeded(store);
    } catch { /* best effort prune */ }
    if (cmdAction !== 'core_stop') {
      try {
        await autoBindNewAccountsIfEnabled(store);
      } catch { /* best effort auto-bind */ }
    }
  }

  const state = await collectState(store, last, error);
  writeJson(STATE_JSON, state);
  writePageStateJs(state);
  return state;
}

/**
 * Prune stale per-account bindings and plugin-managed accountProxies when
 * accounts are removed from Magpie. Skips safely if logins.json is unreadable.
 */
export async function pruneRemovedAccountsIfNeeded(store, opts = {}) {
  const listed = opts.listed || listProvidersWithAccounts();
  if (!listed?.loginsOk) return 0;

  const validKeysByProvider = new Map(
    (listed.providers || []).map((p) => [p.id, new Set((p.accounts || []).map((a) => a.key))]),
  );

  let prunedBindings = 0;
  let storeChanged = false;

  for (const [pid, b] of Object.entries(store.bindings || {})) {
    if (!b || typeof b !== 'object' || !validKeysByProvider.has(pid)) continue;
    const valid = validKeysByProvider.get(pid);

    if (b.accountNodes && typeof b.accountNodes === 'object') {
      for (const k of Object.keys(b.accountNodes)) {
        if (!valid.has(k)) {
          delete b.accountNodes[k];
          prunedBindings++;
          storeChanged = true;
        }
      }
    }

    if (Array.isArray(b.knownAccountKeys)) {
      const nextKnown = b.knownAccountKeys.filter((k) => valid.has(k));
      if (nextKnown.length !== b.knownAccountKeys.length) {
        prunedBindings += b.knownAccountKeys.length - nextKnown.length;
        b.knownAccountKeys = nextKnown;
        storeChanged = true;
      }
    }
  }

  const prunedProxies = opts.skipProviderPrune ? 0 : pruneRemovedAccountProxies(validKeysByProvider);
  if (storeChanged) saveStore(store);

  if ((storeChanged || prunedProxies > 0) && !opts.skipCoreReload) {
    const st = await coreStatus(store);
    if (st.running && getEnabledNodes(store).length > 0) {
      const exitChecks = readJson(EXIT_CHECKS_JSON, {});
      const serviceChecks = readJson(SERVICE_CHECKS_JSON, {});
      await ensureCoreAndSyncPort(store, detectKernel(store), { exitChecks, serviceChecks });
      invalidateStreamContext();
    }
  }

  return prunedBindings + prunedProxies;
}

async function autoBindNewAccountsIfEnabled(store) {
  if (autoBindInFlight || isProbeJobRunning()) return [];
  if (store.settings?.autoBindNewAccounts === false) return [];
  if (!Array.isArray(store.nodes) || store.nodes.length === 0) return [];
  const kernel = detectKernel(store);
  if (!kernel.found) return [];

  autoBindInFlight = true;
  try {
    const exitChecks = readJson(EXIT_CHECKS_JSON, {});
    const serviceChecks = readJson(SERVICE_CHECKS_JSON, {});
    const targets = buildLogicalTargets(store, exitChecks);
    const activeTargets = targets.filter((t) => !t.retired);
    if (activeTargets.length === 0) return [];

    const targetMap = new Map(targets.map((t) => [t.id, t]));
    const userMap = readUserMap();
    const { providers } = listProvidersWithAccounts();
    const selectedProviders = Array.isArray(store.settings?.autoBindProviders)
      ? store.settings.autoBindProviders.filter(Boolean)
      : [];
    const hasProviderFilter = selectedProviders.length > 0;
    const selectedSet = new Set(selectedProviders);

    const allBoundEntries = [];
    const pendingProviderApplies = [];
    let storeDirty = false;

    for (const provider of providers) {
      let binding = store.bindings?.[provider.id];
      if (hasProviderFilter) {
        if (!selectedSet.has(provider.id)) continue;
        if (!binding) {
          binding = { perAccount: true, proxyNodeId: '', accountNodes: {}, knownAccountKeys: [] };
          store.bindings[provider.id] = binding;
        }
        if (!binding.accountNodes) binding.accountNodes = {};
      } else {
        if (!binding || !binding.perAccount || !binding.accountNodes || Object.keys(binding.accountNodes).length === 0) {
          continue;
        }
      }

      const knownSet = new Set(
        Array.isArray(binding.knownAccountKeys) ? binding.knownAccountKeys : Object.keys(binding.accountNodes),
      );
      const curKeys = (provider.accounts || []).map((a) => a.key);
      const newAccs = (provider.accounts || []).filter(
        (a) => !knownSet.has(a.key) && !a.proxy && !binding.accountNodes[a.key],
      );

      if (newAccs.length === 0) {
        if (Array.isArray(binding.knownAccountKeys)) {
          const curSet = new Set(curKeys);
          const nextKnown = Array.from(
            new Set([...binding.knownAccountKeys.filter((k) => curSet.has(k) || binding.accountNodes[k]), ...curKeys]),
          );
          if (
            nextKnown.length !== binding.knownAccountKeys.length ||
            nextKnown.some((k, i) => binding.knownAccountKeys[i] !== k)
          ) {
            binding.knownAccountKeys = nextKnown;
            storeDirty = true;
          }
        }
        continue;
      }

      const usedIps = new Set();
      const usedTargetCounts = new Map();
      for (const acc of provider.accounts || []) {
        const storedTid = binding.accountNodes[acc.key] || choiceFromStoredProxy(acc.proxy, targetMap, userMap, targets);
        if (!storedTid || storedTid === '__follow__' || storedTid === 'direct' || storedTid === '__external__') continue;
        usedTargetCounts.set(storedTid, (usedTargetCounts.get(storedTid) || 0) + 1);
        const t = targetMap.get(storedTid);
        if (t?.exitIp?.ip) usedIps.add(t.exitIp.ip);
      }

      const probes = matchProbesForProvider(store.settings?.probeTargets, provider.id);
      const isHealthy = (t) => {
        if (probes.length === 0) return true;
        const svc = aggregateTargetServiceStatus(t, serviceChecks);
        return !probes.some((pt) => svc[pt.id]?.ok === false);
      };
      const excludeRisky = store.settings?.excludeRiskyNodes !== false;
      const riskRules = Array.isArray(store.settings?.riskExcludeRules)
        ? store.settings.riskExcludeRules
        : DEFAULT_RISK_EXCLUDE_RULES;
      const isClean = (t) => !excludeRisky || !matchNodeRisk(t, t.exitIp, riskRules).risky;

      const sortedTargets = activeTargets.slice().sort((a, b) => {
        const ah = isHealthy(a) ? 0 : 1;
        const bh = isHealthy(b) ? 0 : 1;
        if (ah !== bh) return ah - bh;
        const ac = isClean(a) ? 0 : 1;
        const bc = isClean(b) ? 0 : 1;
        if (ac !== bc) return ac - bc;
        const da = typeof a.bestDelay === 'number' ? a.bestDelay : 999999;
        const db = typeof b.bestDelay === 'number' ? b.bestDelay : 999999;
        if (da !== db) return da - db;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });

      const assignedKeys = [];
      for (const acc of newAccs) {
        let chosen =
          sortedTargets.find((t) => isHealthy(t) && isClean(t) && typeof t.bestDelay === 'number' && t.exitIp?.ip && !usedIps.has(t.exitIp.ip)) ||
          sortedTargets.find((t) => isHealthy(t) && isClean(t) && typeof t.bestDelay === 'number' && (usedTargetCounts.get(t.id) || 0) === 0) ||
          sortedTargets.find((t) => isHealthy(t) && typeof t.bestDelay === 'number' && t.exitIp?.ip && !usedIps.has(t.exitIp.ip)) ||
          sortedTargets.find((t) => isHealthy(t) && typeof t.bestDelay === 'number' && (usedTargetCounts.get(t.id) || 0) === 0);

        if (!chosen) {
          const cleanHealthyPool = sortedTargets.filter((t) => isHealthy(t) && isClean(t));
          const healthyPool = sortedTargets.filter((t) => isHealthy(t));
          const pool = cleanHealthyPool.length > 0 ? cleanHealthyPool : healthyPool.length > 0 ? healthyPool : sortedTargets;
          chosen = pool.slice().sort((a, b) => {
            const ca = usedTargetCounts.get(a.id) || 0;
            const cb = usedTargetCounts.get(b.id) || 0;
            if (ca !== cb) return ca - cb;
            const da = typeof a.bestDelay === 'number' ? a.bestDelay : 999999;
            const db = typeof b.bestDelay === 'number' ? b.bestDelay : 999999;
            return da - db;
          })[0];
        }
        if (!chosen) continue;

        binding.accountNodes[acc.key] = chosen.id;
        usedTargetCounts.set(chosen.id, (usedTargetCounts.get(chosen.id) || 0) + 1);
        if (chosen.exitIp?.ip) usedIps.add(chosen.exitIp.ip);
        assignedKeys.push(acc.key);

        allBoundEntries.push({
          at: now(),
          providerId: provider.id,
          accountKey: acc.key,
          fromTargetId: '',
          fromName: '新增账号',
          toTargetId: chosen.id,
          toName: chosen.name,
          reason: '新增账号自动分配独立节点',
        });
      }

      binding.knownAccountKeys = Array.from(new Set([...curKeys, ...Object.keys(binding.accountNodes)]));
      storeDirty = true;
      if (assignedKeys.length > 0) {
        binding.perAccount = true;
        pendingProviderApplies.push({ providerId: provider.id, accountKeys: assignedKeys });
      }
    }

    if (storeDirty) saveStore(store);

    if (pendingProviderApplies.length > 0) {
      await ensureCoreAndSyncPort(store, kernel, { exitChecks, serviceChecks });
      for (const { providerId, accountKeys } of pendingProviderApplies) {
        const accountUrls = {};
        for (const k of accountKeys) {
          accountUrls[k] = proxyUrlForAccount(store, providerId, k);
        }
        applyProviderBindings(providerId, { perAccount: true, accountUrls });
      }
      appendFailoverLog(allBoundEntries);
      invalidateStreamContext();
    }

    return allBoundEntries;
  } finally {
    autoBindInFlight = false;
  }
}

async function runAutoFailoverTick(store) {
  const mode = normalizeAutoFailoverMode(store.settings);
  if (mode === 'off') return false;
  const exitChecks = readJson(EXIT_CHECKS_JSON, {});
  const serviceChecks = readJson(SERVICE_CHECKS_JSON, {});
  const targets = buildLogicalTargets(store, exitChecks);
  const targetMap = new Map(targets.map((t) => [t.id, t]));
  const healthMap = readMagpieAccountHealth(180000).byAccountKey; // >3 min lag
  const failoverLogs = readJson(FAILOVER_LOG_JSON, []);
  let anyReplaced = false;

  for (const [providerId, b] of Object.entries(store.bindings || {})) {
    if (!b?.perAccount || !b.accountNodes) continue;
    const probes = matchProbesForProvider(store.settings?.probeTargets, providerId);
    if (probes.length === 0) continue;

    let anyConsecutiveFail = false;
    for (const [accKey, tid] of Object.entries(b.accountNodes)) {
      const uid = `${providerId}:${accKey}`;
      const mh = healthMap[uid];
      const target = targetMap.get(tid);
      if (!mh?.quotaStale || !target || isAccountInFailoverCooldown(providerId, accKey, failoverLogs)) {
        watchdogFailStreaks.delete(uid);
        continue;
      }
      const res = await probeTargetForProbes(store, target, probes, serviceChecks);
      if (!res.ok) {
        const streak = (watchdogFailStreaks.get(uid) || 0) + 1;
        watchdogFailStreaks.set(uid, streak);
        if (streak >= 3) anyConsecutiveFail = true;
      } else {
        watchdogFailStreaks.delete(uid);
      }
    }
    writeJson(SERVICE_CHECKS_JSON, serviceChecks);

    if (anyConsecutiveFail) {
      const healRes = await healProviderAccounts(store, providerId, {
        autoReplace: true,
        isAuto: true,
        exitChecks,
        serviceChecks,
        triggerReason: `自动故障转移（${mode === 'same-region' ? '仅同国家/地区' : '允许跨区'} · 连续3次探测失败）`,
      });
      if ((healRes.replaced || []).length > 0) anyReplaced = true;
      for (const r of healRes.replaced || []) {
        watchdogFailStreaks.delete(`${providerId}:${r.accountKey}`);
      }
    }
  }
  return anyReplaced;
}

let watchdogTimer = null;
let watchdogBusy = false;
let watchdogTick = 0;
let cachedStreamCtx = null;

function invalidateStreamContext() {
  cachedStreamCtx = null;
}

function getStreamContext() {
  const nowMs = Date.now();
  if (cachedStreamCtx && nowMs - cachedStreamCtx.builtAt < 5000) {
    return cachedStreamCtx;
  }
  const store = loadStore();
  const exitChecks = readJson(EXIT_CHECKS_JSON, {});
  const targets = buildLogicalTargets(store, exitChecks);
  const { targetNameMap, memberNameMap } = buildNameMaps(store, targets);
  cachedStreamCtx = {
    builtAt: nowMs,
    store,
    userMap: readUserMap(),
    targetNameMap,
    memberNameMap,
  };
  return cachedStreamCtx;
}

function syncTrafficStream(store, coreRunning) {
  if (coreRunning && store?.gateway?.controllerPort) {
    startTrafficStream({
      port: store.gateway.controllerPort,
      secret: store.gateway.secret || '',
      getContext: getStreamContext,
      onUpdate: (traffic) => {
        const nowMs = Date.now();
        if (isProbeJobRunning() && nowMs - lastTrafficLiveAt < 1800) return;
        lastTrafficLiveAt = nowMs;
        writeLiveJs({ coreRunning: true, traffic, progress: currentProgress });
      },
    });
  } else {
    stopTrafficStream();
  }
}

function startWatchdog() {
  if (watchdogTimer) return;
  if (!lastMagpieConfigSig) lastMagpieConfigSig = magpieConfigSignature();
  try {
    const bootStore = loadStore();
    coreStatus(bootStore)
      .then((st) => {
        syncTrafficStream(bootStore, st.running);
        if (!st.running) restoreGlobalProxy();
        else syncGlobalProxyIfEnabled(bootStore);
      })
      .catch(() => {});
  } catch { /* best effort */ }

  watchdogTimer = setInterval(async () => {
    if (watchdogBusy || cmdInFlight) return;
    watchdogBusy = true;
    watchdogTick++;
    try {
      const store = loadStore();
      const st = await coreStatus(store);
      let stateChanged = false;
      if (st.running) {
        syncTrafficStream(store, true);
        if (watchdogTick % 4 === 0) {
          stateChanged = await runAutoFailoverTick(store);
        }
      } else {
        syncTrafficStream(store, false);
        if (st.wantRunning && getEnabledNodes(store).length > 0) {
          const kernel = detectKernel(store);
          if (kernel.found) {
            const exitChecks = readJson(EXIT_CHECKS_JSON, {});
            const serviceChecks = readJson(SERVICE_CHECKS_JSON, {});
            await ensureCoreAndSyncPort(store, kernel, { exitChecks, serviceChecks });
            invalidateStreamContext();
            syncTrafficStream(store, true);
            syncGlobalProxyIfEnabled(store);
            stateChanged = true;
          } else {
            restoreGlobalProxy();
          }
        } else {
          restoreGlobalProxy();
        }
      }
      if (!isProbeJobRunning() && !cmdInFlight && (stateChanged || magpieConfigSignature() !== lastMagpieConfigSig)) {
        Object.assign(store, loadStore());
        const prunedCount = await pruneRemovedAccountsIfNeeded(store);
        if (prunedCount > 0) stateChanged = true;
        const autoBound = await autoBindNewAccountsIfEnabled(store);
        if (autoBound.length > 0) stateChanged = true;
        const lastCmdRec = readJson(LAST_CMD_JSON, {});
        const keepRecentResult = Date.now() - (lastCmdRec.at || 0) < 10000;
        const prevState = keepRecentResult ? readJson(STATE_JSON, {}) : {};
        const freshState = await collectState(
          store,
          keepRecentResult ? (prevState.last || null) : null,
          keepRecentResult ? (prevState.error || null) : null,
        );
        writeJson(STATE_JSON, freshState);
        writePageStateJs(freshState);
        writeLiveJs({ coreRunning: freshState.core?.running, traffic: freshState.traffic, progress: currentProgress });
      }
    } catch { /* retry next tick */ }
    finally {
      watchdogBusy = false;
    }
  }, 15000);
  if (typeof watchdogTimer.unref === 'function') watchdogTimer.unref();
}

export const MihomoProxyPlugin = async (_input, options = {}) => {
  try {
    await runHost(options || {});
  } catch { /* never break plugin init */ }
  try {
    startWatchdog();
  } catch { /* best effort */ }
  return {};
};
