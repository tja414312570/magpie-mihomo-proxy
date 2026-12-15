import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  buildLogicalTargets,
  DEFAULT_RISK_EXCLUDE_RULES,
  getDisabledSourceIds,
  matchNodeRisk,
  runtimeDir,
} from './store.mjs';
import { rewriteProxyBlockName } from './parser.mjs';

const DEFAULT_TEST_URL = 'http://www.gstatic.com/generate_204';
const TUN_IF_RE = /(mihomo|clash|meta|sing|tun|tap|wintun|wireguard|loopback|虚拟|回环|vmware|virtualbox|hyper-v|vethernet|bluestacks|vpn|radmin|zerotier|tailscale|openvpn|hamachi|vgate|utun)/i;
const MAX_PROBE_RESPONSE_BYTES = 256 * 1024;

let cachedPhysNic = { at: 0, name: '' };
let cachedIfaceList = { at: 0, list: [] };

export function coreStatePath() {
  return path.join(runtimeDir(), 'core.json');
}

export function coreConfigPath() {
  return path.join(runtimeDir(), 'config.yaml');
}

export function coreLogPath() {
  return path.join(runtimeDir(), 'core.log');
}

export function corePidPath() {
  return path.join(runtimeDir(), 'core.pid');
}

export function userMapPath() {
  return path.join(runtimeDir(), 'user-map.json');
}

export function readUserMap() {
  try {
    return JSON.parse(fs.readFileSync(userMapPath(), 'utf8'));
  } catch {
    return {};
  }
}

export function mihomoProxyName(nodeId) {
  return `p_${nodeId}`;
}

export function mihomoGroupName(targetId) {
  return `g_${targetId}`;
}

export const GLOBAL_GROUP_NAME = 'g_global';
export const GLOBAL_USERNAME = 'u-global';

export function gatewayUsername(targetId) {
  return `u-${targetId}`;
}

export function rawNodeUsername(nodeId) {
  return `r-${nodeId}`;
}

export function accountUsername(providerId, accountKey) {
  const hash = crypto
    .createHash('sha256')
    .update(`${String(providerId)}\0${String(accountKey).trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 10);
  return `a-${hash}`;
}

/** Build the global auto-selecting proxy URL for Magpie's settings.json. */
export function globalGatewayUrl(store) {
  const port = store.gateway.port;
  const pass = store.gateway.password;
  return `http://${encodeURIComponent(GLOBAL_USERNAME)}:${encodeURIComponent(pass)}@127.0.0.1:${port}`;
}

/** Build the proxy URL for a given logical target through the shared gateway port. */
export function proxyUrlForNode(store, targetId) {
  if (!targetId) return '';
  const port = store.gateway.port;
  const pass = store.gateway.password;
  return `http://${encodeURIComponent(gatewayUsername(targetId))}:${encodeURIComponent(pass)}@127.0.0.1:${port}`;
}

/** Build the proxy URL bound directly to a raw node (`p_<nodeId>`) for independent exit IP probing. */
export function proxyUrlForRawNode(store, nodeId) {
  if (!nodeId) return '';
  const port = store.gateway.port;
  const pass = store.gateway.password;
  return `http://${encodeURIComponent(rawNodeUsername(nodeId))}:${encodeURIComponent(pass)}@127.0.0.1:${port}`;
}

/** Build the per-account proxy URL so traffic can be attributed to each account. */
export function proxyUrlForAccount(store, providerId, accountKey) {
  if (!providerId || !accountKey) return '';
  const port = store.gateway.port;
  const pass = store.gateway.password;
  return `http://${encodeURIComponent(accountUsername(providerId, accountKey))}:${encodeURIComponent(pass)}@127.0.0.1:${port}`;
}

/** Parse gateway proxy URL to identify either a generic target (`u-`) or account (`a-`). */
export function parseGatewayProxyUrl(proxyUrl, userMap = {}) {
  if (!proxyUrl) return null;
  try {
    const u = new URL(proxyUrl);
    const user = decodeURIComponent(u.username || '');
    if (user.startsWith('u-')) {
      return { kind: 'target', username: user, targetId: user.slice(2) };
    }
    if (user.startsWith('a-')) {
      const entry = userMap?.[user];
      return { kind: 'account', username: user, targetId: entry?.targetId || '' };
    }
  } catch { /* not a URL */ }
  return null;
}

/** Extract targetId back from a shared-gateway proxy URL. */
export function nodeIdFromProxyUrl(proxyUrl, userMap = {}) {
  return parseGatewayProxyUrl(proxyUrl, userMap)?.targetId || '';
}

function readCoreRecord() {
  try {
    return JSON.parse(fs.readFileSync(coreStatePath(), 'utf8'));
  } catch {
    return null;
  }
}

function writeCoreRecord(rec) {
  const file = coreStatePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(rec, null, 2) + '\n', 'utf8');
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function canListenPort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, '127.0.0.1');
  });
}

/** Pick preferred port on 127.0.0.1, incrementing if already occupied. */
export async function pickAvailablePort(preferred, avoidPort = 0) {
  for (let offset = 0; offset < 40; offset++) {
    const candidate = preferred + offset;
    if (candidate === avoidPort) continue;
    if (await canListenPort(candidate)) return candidate;
  }
  throw new Error(`找不到可用本地端口（起始端口 ${preferred}）`);
}

function controllerRequest(port, secret, method, urlPath, body = null, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? '' : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
          ...(body == null
            ? {}
            : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
          Accept: 'application/json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode || 0, text, json });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('请求私有控制器超时'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function isControllerAlive(port, secret) {
  if (!port) return false;
  try {
    const r = await controllerRequest(port, secret, 'GET', '/version', null, 1800);
    return r.status === 200 && !!r.json;
  } catch {
    return false;
  }
}

/** List active network adapters (Windows physical + virtual/TUN adapters, or POSIX interfaces). */
export function listNetworkInterfaces(maxAgeMs = 60000) {
  const now = Date.now();
  if (cachedIfaceList.at && now - cachedIfaceList.at < maxAgeMs && cachedIfaceList.list.length > 0) {
    return cachedIfaceList.list;
  }

  if (process.platform === 'win32') {
    const ps =
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
      'Get-NetAdapter | Where-Object { $_.Status -eq \'Up\' } | ForEach-Object { ' +
      '$ip = (Get-NetIPAddress -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty IPAddress); ' +
      '[PSCustomObject]@{ name=$_.Name; desc=$_.InterfaceDescription; physical=[bool]$_.HardwareInterface; ip=$ip } ' +
      '} | ConvertTo-Json -Compress';
    try {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
      });
      const raw = (r.stdout || '').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        const list = arr
          .filter((x) => x && x.name)
          .map((x) => ({
            name: String(x.name),
            desc: String(x.desc || ''),
            physical: !!x.physical && !TUN_IF_RE.test(String(x.name) + ' ' + String(x.desc || '')),
            ip: String(x.ip || ''),
            isTun: !x.physical || TUN_IF_RE.test(String(x.name) + ' ' + String(x.desc || '')),
          }))
          .sort((a, b) => Number(b.physical) - Number(a.physical) || a.name.localeCompare(b.name));
        cachedIfaceList = { at: now, list };
        return list;
      }
    } catch {}
    return cachedIfaceList.list.length > 0 ? cachedIfaceList.list : [];
  }

  const ifaces = os.networkInterfaces();
  const out = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue;
    const v4 = addrs.find((a) => a.family === 'IPv4' && !a.internal);
    if (!v4) continue;
    out.push({
      name,
      desc: name,
      physical: !TUN_IF_RE.test(name),
      ip: v4.address,
      isTun: TUN_IF_RE.test(name),
    });
  }
  const sorted = out.sort((a, b) => Number(b.physical) - Number(a.physical));
  cachedIfaceList = { at: now, list: sorted };
  return sorted;
}

/** Detect the default physical outbound NIC on Windows to avoid TUN loopback. */
export function detectPhysicalInterface(maxAgeMs = 300000) {
  if (process.platform !== 'win32') return '';
  const now = Date.now();
  if (cachedPhysNic.at && now - cachedPhysNic.at < maxAgeMs) return cachedPhysNic.name;

  const psScript =
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
    '$p=@{}; Get-NetAdapter -Physical -ErrorAction SilentlyContinue | ForEach-Object { $p[[int]$_.ifIndex] = $_.Name }; ' +
    "Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 -ErrorAction SilentlyContinue | " +
    'Sort-Object { $_.RouteMetric + $_.InterfaceMetric } | ' +
    'ForEach-Object { if ($p.ContainsKey([int]$_.InterfaceIndex)) { $p[[int]$_.InterfaceIndex]; break } }';

  let name = '';
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    name = (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || '';
  } catch {}

  if (name && TUN_IF_RE.test(name)) name = '';
  cachedPhysNic = { at: now, name };
  return name;
}

/** Resolve which outbound NIC name mihomo should bind to based on store.settings. */
export function resolveOutboundInterface(store) {
  const mode = store?.settings?.interfaceMode || 'auto';
  const manual = String(store?.settings?.interfaceName || '').trim();
  if (mode === 'none') {
    return { name: '', mode: 'none', label: '不绑定网卡（跟随系统默认路由）' };
  }
  if (mode === 'manual' && manual) {
    return { name: manual, mode: 'manual', label: manual };
  }
  const autoName = detectPhysicalInterface();
  return {
    name: autoName,
    mode: 'auto',
    label: autoName ? `${autoName}（自动物理网卡）` : '自动检测（未找到物理网卡）',
  };
}

/**
 * Build mihomo Shared Gateway config (`proxies`, `url-test` `proxy-groups` for
 * merged multi-protocol IPs, single `mixed` listener, and per-account + per-target
 * `IN-USER` rules with `MATCH,REJECT`).
 */
export function buildGatewayState(store, opts = {}) {
  const allNodes = Array.isArray(store.nodes) ? store.nodes : [];
  if (allNodes.length === 0) {
    throw new Error('节点列表为空，请先导入订阅或节点');
  }
  const gatewayPort = opts.gatewayPort ?? store.gateway.port;
  const controllerPort = opts.controllerPort ?? store.gateway.controllerPort;
  const secret = store.gateway.secret;
  const password = store.gateway.password;
  const nic = opts.interfaceName !== undefined ? opts.interfaceName : resolveOutboundInterface(store).name;
  const exitChecks = opts.exitChecks || {};
  const serviceChecks = opts.serviceChecks || {};

  const targets = buildLogicalTargets(store, exitChecks);
  const disabledSources = getDisabledSourceIds(store);
  const keptIds = new Set();
  for (const t of targets) {
    for (const m of t.members || []) {
      if (m?.id) keptIds.add(m.id);
    }
  }
  const nodes = allNodes.filter((n) => n && (!disabledSources.has(n.sourceId) || keptIds.has(n.id)));
  if (nodes.length === 0) {
    throw new Error('当前没有已启用的可用节点，请先启用或导入订阅');
  }
  const targetMap = new Map(targets.map((t) => [t.id, t]));
  const targetOutbound = (t) => (t.isGroup ? mihomoGroupName(t.id) : mihomoProxyName(t.id));

  const lines = [
    '# generated by magpie-mihomo-proxy (shared gateway + url-test multi-protocol mode)',
    'mixed-port: 0',
    'port: 0',
    'socks-port: 0',
    'redir-port: 0',
    'tproxy-port: 0',
    'allow-lan: false',
    'bind-address: "127.0.0.1"',
    'mode: rule',
    'log-level: warning',
    'ipv6: false',
    `external-controller: 127.0.0.1:${controllerPort}`,
    `secret: ${JSON.stringify(secret)}`,
    'dns:',
    '  enable: true',
    '  ipv6: false',
    '  enhanced-mode: redir-host',
    '  nameserver:',
    '    - 223.5.5.5',
    '    - 119.29.29.29',
    '    - 8.8.8.8',
    ...(nic ? [`interface-name: ${JSON.stringify(nic)}`] : []),
    'tun:',
    '  enable: false',
    'profile:',
    '  store-selected: false',
    'proxies:',
  ];

  for (const n of nodes) {
    lines.push(rewriteProxyBlockName(n.yamlBlock, mihomoProxyName(n.id)));
  }

  const groupTargets = targets.filter((t) => t.isGroup && t.members.length >= 2);
  const activeNodes = nodes.filter((n) => !n.retired && !disabledSources.has(n.sourceId));
  const baseNodes = activeNodes.length ? activeNodes : nodes;
  const delays = store.delays || {};
  const isNodeServiceHealthy = (nid) => {
    const sc = serviceChecks[nid];
    if (!sc || typeof sc !== 'object') return true;
    const vals = Object.values(sc);
    if (vals.length === 0) return true;
    return vals.some((v) => v && v.ok);
  };
  const healthyGlobal = baseNodes
    .filter((n) => typeof delays[n.id] === 'number' && isNodeServiceHealthy(n.id))
    .sort((a, b) => delays[a.id] - delays[b.id]);
  const delayedGlobal = baseNodes
    .filter((n) => typeof delays[n.id] === 'number')
    .sort((a, b) => delays[a.id] - delays[b.id]);
  const excludeRisky = store.settings?.excludeRiskyNodes !== false;
  const riskRules = Array.isArray(store.settings?.riskExcludeRules)
    ? store.settings.riskExcludeRules
    : DEFAULT_RISK_EXCLUDE_RULES;
  const isCleanNode = (n) => !excludeRisky || !matchNodeRisk(n, exitChecks[n.id], riskRules).risky;
  const cleanHealthyGlobal = healthyGlobal.filter(isCleanNode);
  const cleanDelayedGlobal = delayedGlobal.filter(isCleanNode);
  const globalMembers = (
    cleanHealthyGlobal.length ? cleanHealthyGlobal
      : healthyGlobal.length ? healthyGlobal
        : cleanDelayedGlobal.length ? cleanDelayedGlobal
          : delayedGlobal.length ? delayedGlobal
            : baseNodes
  ).slice(0, 40);

  if (groupTargets.length > 0 || globalMembers.length > 0) {
    lines.push('proxy-groups:');
    for (const gt of groupTargets) {
      lines.push(
        `  - name: ${JSON.stringify(mihomoGroupName(gt.id))}`,
        '    type: url-test',
        `    url: ${JSON.stringify(DEFAULT_TEST_URL)}`,
        '    interval: 300',
        '    tolerance: 50',
        '    proxies:',
      );
      for (const m of gt.members) {
        lines.push(`      - ${JSON.stringify(mihomoProxyName(m.id))}`);
      }
    }
    if (globalMembers.length > 0) {
      lines.push(
        `  - name: ${JSON.stringify(GLOBAL_GROUP_NAME)}`,
        '    type: url-test',
        `    url: ${JSON.stringify(DEFAULT_TEST_URL)}`,
        '    interval: 300',
        '    tolerance: 50',
        '    proxies:',
      );
      for (const gm of globalMembers) {
        lines.push(`      - ${JSON.stringify(mihomoProxyName(gm.id))}`);
      }
    }
  }

  const userMap = {};
  const userRules = [];

  lines.push(
    'listeners:',
    '  - name: magpie-gateway',
    '    type: mixed',
    `    port: ${gatewayPort}`,
    '    listen: 127.0.0.1',
    '    users:',
  );

  // 0) Global proxy credential (`u-global`) for Magpie settings.json
  const gpManualId = store.settings?.globalProxyMode === 'manual' ? store.settings.globalProxyTargetId : '';
  const gpTarget = gpManualId ? targetMap.get(gpManualId) : null;
  const globalOutbound = gpTarget ? targetOutbound(gpTarget) : (globalMembers.length ? GLOBAL_GROUP_NAME : mihomoProxyName(nodes[0].id));
  userMap[GLOBAL_USERNAME] = {
    kind: 'global',
    targetId: gpTarget ? gpTarget.id : '',
  };
  lines.push(
    `      - username: ${JSON.stringify(GLOBAL_USERNAME)}`,
    `        password: ${JSON.stringify(password)}`,
  );
  userRules.push(`  - IN-USER,${GLOBAL_USERNAME},${globalOutbound}`);

  // 1) Per-account credentials from store.bindings for precise traffic attribution
  for (const [providerId, b] of Object.entries(store.bindings || {})) {
    if (!b || typeof b !== 'object' || !b.perAccount || !b.accountNodes) continue;
    for (const [accKey, targetId] of Object.entries(b.accountNodes)) {
      const target = targetMap.get(targetId);
      if (!target) continue;
      const uname = accountUsername(providerId, accKey);
      if (userMap[uname]) continue;
      userMap[uname] = {
        kind: 'account',
        providerId,
        accountKey: accKey,
        accountLabel: accKey,
        targetId: target.id,
      };
      lines.push(
        `      - username: ${JSON.stringify(uname)}`,
        `        password: ${JSON.stringify(password)}`,
      );
      userRules.push(`  - IN-USER,${uname},${targetOutbound(target)}`);
    }
  }

  // 2) Generic per-target credentials (`u-<targetId>`)
  for (const t of targets) {
    const uname = gatewayUsername(t.id);
    if (userMap[uname]) continue;
    userMap[uname] = {
      kind: 'target',
      targetId: t.id,
    };
    lines.push(
      `      - username: ${JSON.stringify(uname)}`,
      `        password: ${JSON.stringify(password)}`,
    );
    userRules.push(`  - IN-USER,${uname},${targetOutbound(t)}`);
  }

  // 3) Per-raw-node credentials (`r-<nodeId>`) for independent exit IP verification
  const addedRaw = new Set();
  for (const n of nodes) {
    if (!n?.id || addedRaw.has(n.id)) continue;
    addedRaw.add(n.id);
    const uname = rawNodeUsername(n.id);
    lines.push(
      `      - username: ${JSON.stringify(uname)}`,
      `        password: ${JSON.stringify(password)}`,
    );
    userRules.push(`  - IN-USER,${uname},${mihomoProxyName(n.id)}`);
  }

  lines.push('rules:', ...userRules, '  - MATCH,REJECT', '');
  return { yamlText: lines.join('\n'), userMap, interfaceName: nic };
}

export function buildGatewayConfig(store, opts = {}) {
  return buildGatewayState(store, opts).yamlText;
}

function psSingleQuote(s) {
  return `'${String(s || '').replace(/'/g, "''")}'`;
}

function assertSafePathArg(s, label) {
  const val = String(s || '');
  if (!val || /[\r\n\0"]/.test(val)) {
    throw new Error(`启动参数包含非法控制字符: ${label}`);
  }
  return val;
}

/**
 * Spawn a detached background Windows process via WMI `Win32_Process.Create`
 * (spawning under WmiPrvSE.exe outside the host's Windows Job Object), falling
 * back to PowerShell `Start-Process` if WMI is unavailable.
 */
function launchDetachedWindowsCore(exe, args, logFile, pidFile) {
  const safeExe = assertSafePathArg(exe, 'exe');
  const safeLog = assertSafePathArg(logFile, 'logFile');
  const safePid = assertSafePathArg(pidFile, 'pidFile');
  const safeArgs = args.map((a, idx) => assertSafePathArg(a, `arg${idx}`));
  const quoteArg = (a) => (a.includes(' ') || a.includes('\t') || a.includes('\\') ? `"${a}"` : a);
  const cmdLine = [`"${safeExe}"`, ...safeArgs.map(quoteArg)].join(' ');
  const workDir = path.dirname(safeLog);
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '$launchedPid = 0',
    'try {',
    '  $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
    `  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psSingleQuote(cmdLine)}; CurrentDirectory = ${psSingleQuote(workDir)}; ProcessStartupInformation = $startup }`,
    '  if ($r.ReturnValue -eq 0 -and $r.ProcessId -gt 0) { $launchedPid = [int]$r.ProcessId }',
    '} catch {}',
    'if ($launchedPid -le 0) {',
    `  $argList = @(${safeArgs.map(psSingleQuote).join(', ')})`,
    `  $p = Start-Process -FilePath ${psSingleQuote(safeExe)} -ArgumentList $argList -WorkingDirectory ${psSingleQuote(workDir)} -WindowStyle Hidden -RedirectStandardOutput ${psSingleQuote(safeLog)} -RedirectStandardError ${psSingleQuote(safeLog + '.err')} -PassThru`,
    '  $launchedPid = [int]$p.Id',
    '}',
    `Set-Content -LiteralPath ${psSingleQuote(safePid)} -Value ([string]$launchedPid) -NoNewline -Encoding ASCII`,
    'Write-Output $launchedPid',
  ].join('; ');
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 },
  );
  if (res.error) throw new Error(`启动内核失败: ${res.error.message}`);
  if (res.status !== 0) {
    const detail = `${res.stderr || ''}\n${res.stdout || ''}`.trim();
    throw new Error(`启动内核失败: ${detail.slice(0, 300) || `exit ${res.status}`}`);
  }
  return Number(String(res.stdout || '').trim()) || 0;
}

function getManagedWindowsProcessId(expectedExe, expectedCfgPath) {
  if (process.platform !== 'win32') return 0;
  const exeName = path.basename(expectedExe || 'mihomo.exe');
  const cfgNeedle = String(expectedCfgPath || '').toLowerCase();
  if (!cfgNeedle) return 0;
  try {
    const ps =
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
      `Get-CimInstance Win32_Process -Filter ${psSingleQuote(`Name='${exeName.replace(/'/g, "''")}'`)} -ErrorAction SilentlyContinue | ` +
      'Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress';
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const raw = (r.stdout || '').trim();
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of list) {
      if (!item || !Number.isInteger(item.ProcessId)) continue;
      if (String(item.CommandLine || '').toLowerCase().includes(cfgNeedle)) {
        return item.ProcessId;
      }
    }
  } catch { /* ignore */ }
  return 0;
}

function isManagedPidAlive(pid, expectedExe, expectedCfgPath) {
  if (!isPidAlive(pid)) return false;
  if (process.platform !== 'win32') return true;
  const exeName = path.basename(expectedExe || 'mihomo.exe');
  const cfgNeedle = String(expectedCfgPath || '').toLowerCase();
  try {
    const ps =
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
      `Get-CimInstance Win32_Process -Filter ${psSingleQuote(`ProcessId=${pid}`)} -ErrorAction SilentlyContinue | ` +
      'Select-Object Name, CommandLine | ConvertTo-Json -Compress';
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const raw = (r.stdout || '').trim();
    if (!raw) return false;
    const info = JSON.parse(raw);
    const nameMatch = String(info?.Name || '').toLowerCase() === exeName.toLowerCase();
    const cmdMatch = !cfgNeedle || String(info?.CommandLine || '').toLowerCase().includes(cfgNeedle);
    return nameMatch && cmdMatch;
  } catch {
    return false;
  }
}

async function waitForPidFile(pidFile, ms = 12000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const n = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(n) && n > 0) return n;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return 0;
}

function readTailLog(logFile, lines = 8) {
  try {
    const raw = fs.readFileSync(logFile, 'utf8').trim();
    if (!raw) return '';
    return raw.split(/\r?\n/).slice(-lines).join(' | ');
  } catch {
    return '';
  }
}

/** Validate generated config using `exe -t`. */
export function testCoreConfig(exe, dir, cfgPath) {
  const check = spawnSync(exe, ['-t', '-d', dir, '-f', cfgPath], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  if (check.error) {
    throw new Error(`无法调用内核校验配置: ${check.error.message}`);
  }
  if (check.status !== 0) {
    const detail = `${check.stdout || ''}\n${check.stderr || ''}`.trim();
    throw new Error(`mihomo 配置校验失败: ${detail.slice(0, 400)}`);
  }
}

/** Return live status of the managed mihomo core. */
export async function coreStatus(store) {
  const rec = readCoreRecord();
  const ctrlPort = rec?.controllerPort || store.gateway.controllerPort;
  const gwPort = rec?.gatewayPort || store.gateway.port;
  const aliveByApi = await isControllerAlive(ctrlPort, store.gateway.secret);
  let pid = rec?.pid || 0;
  let running = aliveByApi;
  if (!running && pid > 0 && rec?.startedAt) {
    running = isManagedPidAlive(pid, rec?.exe || 'mihomo.exe', coreConfigPath());
  }
  if (running && !pid && process.platform === 'win32') {
    pid = getManagedWindowsProcessId(rec?.exe || 'mihomo.exe', coreConfigPath());
  }
  return {
    running,
    pid: running ? pid : 0,
    gatewayPort: gwPort,
    controllerPort: ctrlPort,
    exe: rec?.exe || '',
    interfaceName: rec?.interfaceName || '',
    startedAt: rec?.startedAt || '',
    wantRunning: !!rec?.wantRunning,
  };
}

/** Stop the managed mihomo core if running. */
export async function stopCore(store) {
  const rec = readCoreRecord() || {};
  let pid = rec.pid || 0;
  const cfgPath = coreConfigPath();
  if (process.platform === 'win32') {
    if (pid && !isManagedPidAlive(pid, rec.exe || 'mihomo.exe', cfgPath)) {
      pid = 0;
    }
    if (!pid) {
      pid = getManagedWindowsProcessId(rec.exe || 'mihomo.exe', cfgPath);
    }
    if (pid) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    }
  } else if (pid && isPidAlive(pid)) {
    try {
      process.kill(pid);
    } catch {}
  }
  writeCoreRecord({ ...rec, pid: 0, wantRunning: false, stoppedAt: new Date().toISOString() });
  return await coreStatus(store);
}

/**
 * Ensure the managed mihomo core is running with the latest store nodes and bindings.
 * Hot-reloads via private controller when already alive (unless interfaceName changed);
 * otherwise picks free ports and spawns an isolated detached mihomo process.
 */
export async function ensureCore(store, kernelInfo, opts = {}) {
  if (!kernelInfo?.found || !kernelInfo.path) {
    throw new Error('未找到可用的 mihomo 内核，请先在内核管理中指定路径或自动下载');
  }
  if (!Array.isArray(store.nodes) || store.nodes.length === 0) {
    throw new Error('当前没有可用节点，请先导入订阅');
  }

  const rDir = runtimeDir();
  fs.mkdirSync(rDir, { recursive: true });
  const cfgPath = coreConfigPath();
  const logFile = coreLogPath();
  const pidFile = corePidPath();

  const status = await coreStatus(store);
  const targetNic = resolveOutboundInterface(store).name;
  const needRestart = !!opts.forceRestart || (status.running && status.interfaceName !== targetNic);

  let gwPort = store.gateway.port;
  let ctrlPort = store.gateway.controllerPort;

  if (!status.running || needRestart) {
    if (status.running && needRestart) {
      await stopCore(store);
    }
    gwPort = await pickAvailablePort(store.gateway.port);
    ctrlPort = await pickAvailablePort(store.gateway.controllerPort, gwPort);
    store.gateway.port = gwPort;
    store.gateway.controllerPort = ctrlPort;
  } else {
    gwPort = status.gatewayPort;
    ctrlPort = status.controllerPort;
  }

  const exitChecks = opts.exitChecks || {};
  const serviceChecks = opts.serviceChecks || {};
  const built = buildGatewayState(store, {
    gatewayPort: gwPort,
    controllerPort: ctrlPort,
    interfaceName: targetNic,
    exitChecks,
    serviceChecks,
  });
  fs.writeFileSync(cfgPath, built.yamlText, 'utf8');
  fs.writeFileSync(userMapPath(), JSON.stringify(built.userMap, null, 2) + '\n', 'utf8');
  testCoreConfig(kernelInfo.path, rDir, cfgPath);

  if (status.running && !needRestart) {
    const r = await controllerRequest(
      ctrlPort,
      store.gateway.secret,
      'PUT',
      '/configs?force=true',
      { path: cfgPath, payload: '' },
      6000,
    );
    if (r.status === 204 || r.status === 200) {
      writeCoreRecord({
        pid: status.pid,
        exe: kernelInfo.path,
        gatewayPort: gwPort,
        controllerPort: ctrlPort,
        interfaceName: targetNic,
        startedAt: status.startedAt || new Date().toISOString(),
        wantRunning: true,
      });
      return { ...(await coreStatus(store)), reloaded: true };
    }
    await stopCore(store);
    gwPort = await pickAvailablePort(store.gateway.port);
    ctrlPort = await pickAvailablePort(store.gateway.controllerPort, gwPort);
    store.gateway.port = gwPort;
    store.gateway.controllerPort = ctrlPort;
    const rebuilt = buildGatewayState(store, {
      gatewayPort: gwPort,
      controllerPort: ctrlPort,
      interfaceName: targetNic,
      exitChecks,
      serviceChecks,
    });
    fs.writeFileSync(cfgPath, rebuilt.yamlText, 'utf8');
    fs.writeFileSync(userMapPath(), JSON.stringify(rebuilt.userMap, null, 2) + '\n', 'utf8');
  }

  try { fs.unlinkSync(pidFile); } catch {}
  try { fs.writeFileSync(logFile, '', 'utf8'); } catch {}

  const args = ['-d', rDir, '-f', cfgPath];
  if (process.platform === 'win32') {
    const launchedPid = launchDetachedWindowsCore(kernelInfo.path, args, logFile, pidFile);
    const pid = launchedPid || (await waitForPidFile(pidFile, 12000));
    const startedAt = new Date().toISOString();
    writeCoreRecord({
      pid,
      exe: kernelInfo.path,
      gatewayPort: gwPort,
      controllerPort: ctrlPort,
      interfaceName: targetNic,
      startedAt,
      wantRunning: true,
    });
    const deadline = Date.now() + 10000;
    let ready = false;
    while (Date.now() < deadline) {
      if (await isControllerAlive(ctrlPort, store.gateway.secret)) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!ready) {
      writeCoreRecord({
        pid: 0,
        exe: kernelInfo.path,
        gatewayPort: gwPort,
        controllerPort: ctrlPort,
        interfaceName: targetNic,
        startedAt,
        wantRunning: false,
      });
      const tail = readTailLog(logFile) || readTailLog(`${logFile}.err`);
      throw new Error(`mihomo 内核启动超时（端口 ${gwPort}/${ctrlPort}）${tail ? `：${tail}` : ''}`);
    }
  } else {
    const outFd = fs.openSync(logFile, 'a');
    const child = spawn(kernelInfo.path, args, {
      cwd: rDir,
      detached: true,
      stdio: ['ignore', outFd, outFd],
    });
    child.unref();
    fs.closeSync(outFd);
    const deadline = Date.now() + 10000;
    let ready = false;
    while (Date.now() < deadline) {
      if (await isControllerAlive(ctrlPort, store.gateway.secret)) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!ready) {
      const tail = readTailLog(logFile);
      throw new Error(`mihomo 内核启动超时${tail ? `：${tail}` : ''}`);
    }
    writeCoreRecord({
      pid: child.pid || 0,
      exe: kernelInfo.path,
      gatewayPort: gwPort,
      controllerPort: ctrlPort,
      interfaceName: targetNic,
      startedAt: new Date().toISOString(),
      wantRunning: true,
    });
  }

  return await coreStatus(store);
}

/** Test latency of raw nodes via the managed core's private controller. */
export async function testDelays(store, nodeIds, opts = {}) {
  const status = await coreStatus(store);
  if (!status.running) throw new Error('私有 mihomo 核心未运行，请先启动核心');

  const url = opts.url || DEFAULT_TEST_URL;
  const timeout = opts.timeout || 5000;
  const concurrency = opts.concurrency || 8;
  const results = {};
  let cursor = 0;
  let doneCount = 0;

  const worker = async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= nodeIds.length) return;
      const nid = nodeIds[idx];
      if (typeof opts.onStart === 'function') {
        try { opts.onStart(nid); } catch {}
      }
      const pname = encodeURIComponent(mihomoProxyName(nid));
      const q = `timeout=${timeout}&url=${encodeURIComponent(url)}`;
      try {
        const r = await controllerRequest(
          status.controllerPort,
          store.gateway.secret,
          'GET',
          `/proxies/${pname}/delay?${q}`,
          null,
          timeout + 2500,
        );
        results[nid] = r.status === 200 && typeof r.json?.delay === 'number' ? r.json.delay : null;
      } catch {
        results[nid] = null;
      }
      doneCount++;
      if (typeof opts.onProgress === 'function') {
        try { opts.onProgress(doneCount, nodeIds.length, nid, results[nid]); } catch {}
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, nodeIds.length) }, () => worker()),
  );
  return results;
}

const EXIT_PROBE_SERVICES = [
  { id: 'icanhazip', name: '主检测服务', endpoint: 'https://ipv4.icanhazip.com/', trace: false },
  { id: 'amazonaws', name: 'AWS 备用服务', endpoint: 'https://checkip.amazonaws.com/', trace: false },
  { id: 'akamai', name: 'Akamai 备用服务', endpoint: 'https://whatismyip.akamai.com/', trace: false },
  { id: 'cftrace', name: 'IP 直连检测服务', endpoint: 'https://1.1.1.1/cdn-cgi/trace', trace: true },
  { id: 'ipify', name: 'ipify 备用服务', endpoint: 'https://api.ipify.org/', trace: false },
  { id: 'geojs', name: 'GeoJS 备用服务', endpoint: 'https://ipv4.geojs.io/v1/ip', trace: false },
];

/** Check whether an address is a public IPv4 (rejects private, loopback, and Clash fake-ip 198.18.0.0/15). */
export function isPublicIPv4(ip) {
  const s = String(ip || '').trim();
  if (!net.isIPv4(s)) return false;
  const parts = s.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function decodeChunkedBody(buf) {
  const out = [];
  let rest = buf;
  for (let i = 0; i < 10000; i++) {
    const nl = rest.indexOf('\r\n');
    if (nl < 0) break;
    const size = parseInt(rest.subarray(0, nl).toString('utf8').split(';')[0], 16);
    if (!Number.isFinite(size) || size === 0) break;
    out.push(rest.subarray(nl + 2, nl + 2 + size));
    rest = rest.subarray(nl + 2 + size + 2);
  }
  return Buffer.concat(out);
}

function parseExitProbeBody(body, trace) {
  if (!trace) {
    const ip = String(body || '').trim();
    return { ip, loc: '' };
  }
  let ip = '';
  let loc = '';
  for (const line of String(body || '').split(/\r?\n/)) {
    if (line.startsWith('ip=')) ip = line.slice(3).trim();
    else if (line.startsWith('loc=')) loc = line.slice(4).trim();
  }
  return { ip, loc };
}

function httpsRequestOverConnectTunnel(gatewayPort, authHeader, endpoint, timeoutMs, activeSockets) {
  return new Promise((resolve, reject) => {
    const u = new URL(endpoint);
    const targetPort = Number(u.port) || 443;
    let settled = false;
    let tunnelSock = null;
    let tlsSock = null;

    const cleanup = () => {
      if (tlsSock) {
        activeSockets.delete(tlsSock);
        try { tlsSock.destroy(); } catch {}
      }
      if (tunnelSock) {
        activeSockets.delete(tunnelSock);
        try { tunnelSock.destroy(); } catch {}
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const timer = setTimeout(() => fail(new Error('timeout')), timeoutMs);

    const connectReq = http.request({
      host: '127.0.0.1',
      port: gatewayPort,
      method: 'CONNECT',
      path: `${u.hostname}:${targetPort}`,
      headers: {
        Host: `${u.hostname}:${targetPort}`,
        'Proxy-Authorization': authHeader,
      },
      timeout: timeoutMs,
    });

    connectReq.on('error', (err) => fail(new Error(`proxy connect failed: ${err.message}`)));
    connectReq.on('timeout', () => connectReq.destroy(new Error('proxy connect timeout')));

    connectReq.on('connect', (res, socket) => {
      tunnelSock = socket;
      activeSockets.add(socket);
      if (settled) {
        cleanup();
        return;
      }
      if (res.statusCode !== 200) {
        fail(new Error(`proxy CONNECT HTTP ${res.statusCode}`));
        return;
      }

      const tlsOpts = {
        socket,
        rejectUnauthorized: true,
        ...(net.isIP(u.hostname) ? {} : { servername: u.hostname }),
      };
      tlsSock = tls.connect(tlsOpts);
      activeSockets.add(tlsSock);

      const chunks = [];
      let totalBytes = 0;
      let truncated = false;
      tlsSock.on('secureConnect', () => {
        if (settled) return;
        const reqPath = `${u.pathname || '/'}${u.search || ''}`;
        tlsSock.write(
          `GET ${reqPath} HTTP/1.1\r\n` +
          `Host: ${u.host}\r\n` +
          'User-Agent: curl/8.0\r\n' +
          'Accept: */*\r\n' +
          'Connection: close\r\n\r\n',
        );
      });
      tlsSock.on('data', (d) => {
        if (truncated) return;
        const remain = MAX_PROBE_RESPONSE_BYTES - totalBytes;
        if (remain <= 0) {
          truncated = true;
          try { tlsSock.end(); } catch {}
          return;
        }
        const slice = d.length > remain ? d.subarray(0, remain) : d;
        chunks.push(slice);
        totalBytes += slice.length;
        if (totalBytes >= MAX_PROBE_RESPONSE_BYTES) {
          truncated = true;
          try { tlsSock.end(); } catch {}
        }
      });
      tlsSock.on('error', (err) => fail(new Error(`tls error: ${err.message}`)));
      tlsSock.on('close', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        const raw = Buffer.concat(chunks);
        const split = raw.indexOf('\r\n\r\n');
        if (split < 0) {
          reject(new Error('empty HTTP response'));
          return;
        }
        const head = raw.subarray(0, split).toString('utf8');
        const statusLine = head.split('\r\n')[0] || '';
        const status = Number(statusLine.split(' ')[1]) || 0;
        let bodyBuf = raw.subarray(split + 4);
        if (/transfer-encoding:\s*chunked/i.test(head)) {
          bodyBuf = decodeChunkedBody(bodyBuf);
        }
        resolve({ status, body: bodyBuf.toString('utf8') });
      });
    });

    connectReq.end();
  });
}

async function httpsGetOverConnectTunnel(gatewayPort, authHeader, endpoint, timeoutMs, activeSockets) {
  const res = await httpsRequestOverConnectTunnel(gatewayPort, authHeader, endpoint, timeoutMs, activeSockets);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  return res.body;
}

function summarizeProbeError(err) {
  const msg = String(err?.message || err || '');
  if (/before secure TLS connection|EOF|ECONNRESET|socket hang up/i.test(msg)) return 'TLS EOF';
  if (/timeout/i.test(msg)) return '超时';
  return msg.slice(0, 60);
}

/**
 * Probe a service URL (e.g., ChatGPT, Claude, Antigravity, or custom URL) directly
 * through a specific gateway proxy URL without using system proxy settings.
 */
export async function probeUrlViaGateway(store, proxyUrl, targetUrl, timeoutMs = 6000) {
  const start = Date.now();
  let parsedProxy;
  let parsedTarget;
  try {
    parsedProxy = new URL(proxyUrl);
    parsedTarget = new URL(targetUrl);
  } catch {
    return { ok: false, status: 0, ms: 0, err: '无效地址', checkedAt: new Date().toISOString() };
  }

  const gatewayPort = Number(parsedProxy.port) || store.gateway.port;
  const user = decodeURIComponent(parsedProxy.username || '');
  const pass = decodeURIComponent(parsedProxy.password || '');
  const authHeader = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

  if (parsedTarget.protocol === 'http:') {
    return new Promise((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: gatewayPort,
          path: targetUrl,
          method: 'GET',
          headers: {
            Host: parsedTarget.host,
            'Proxy-Authorization': authHeader,
            'User-Agent': 'curl/8.0',
          },
          timeout: timeoutMs,
        },
        (res) => {
          res.resume();
          res.on('end', () => {
            const ms = Date.now() - start;
            const status = res.statusCode || 0;
            const ok = status > 0 && status < 500;
            resolve({
              ok,
              status,
              ms,
              err: ok ? '' : `HTTP ${status}`,
              checkedAt: new Date().toISOString(),
            });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (err) => {
        resolve({
          ok: false,
          status: 0,
          ms: Date.now() - start,
          err: summarizeProbeError(err),
          checkedAt: new Date().toISOString(),
        });
      });
      req.end();
    });
  }

  const active = new Set();
  try {
    const res = await httpsRequestOverConnectTunnel(gatewayPort, authHeader, targetUrl, timeoutMs, active);
    const ms = Date.now() - start;
    const isTrace = parsedTarget.pathname.includes('/cdn-cgi/trace');
    const ok = isTrace ? (res.status === 200 && /\bip=/.test(res.body)) : (res.status > 0 && res.status < 500);
    return {
      ok,
      status: res.status,
      ms,
      err: ok ? '' : `HTTP ${res.status || 'EOF'}`,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      ms: Date.now() - start,
      err: summarizeProbeError(err),
      checkedAt: new Date().toISOString(),
    };
  }
}

async function lookupGeoOptional(gatewayPort, authHeader, ip) {
  const active = new Set();
  try {
    const raw = await httpsGetOverConnectTunnel(
      gatewayPort,
      authHeader,
      `https://get.geojs.io/v1/ip/geo/${encodeURIComponent(ip)}.json`,
      3000,
      active,
    );
    const j = JSON.parse(raw);
    return {
      country: j.country || j.country_code || '',
      region: j.region || '',
      city: j.city || '',
      isp: j.organization_name || j.organization || '',
    };
  } catch {
    return null;
  }
}

/**
 * Probe the real public IPv4 exit of a gateway proxy URL using Claude-Cage's
 * multi-provider staggered HTTPS CONNECT probe (6 independent operators, no system proxy).
 */
export async function checkExitIpViaGateway(store, proxyUrl) {
  let parsed;
  try {
    parsed = new URL(proxyUrl);
  } catch {
    throw new Error('无效的代理地址');
  }
  const gatewayPort = Number(parsed.port) || store.gateway.port;
  const user = decodeURIComponent(parsed.username || '');
  const pass = decodeURIComponent(parsed.password || '');
  const authHeader = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

  const winner = await new Promise((resolve, reject) => {
    const activeSockets = new Set();
    const failures = [];
    let settled = false;
    let nextIdx = 0;
    let pending = 0;
    let staggerTimer = null;

    const closeAll = () => {
      if (staggerTimer) clearTimeout(staggerTimer);
      clearTimeout(overallTimer);
      for (const s of activeSockets) {
        try { s.destroy(); } catch {}
      }
      activeSockets.clear();
    };

    const overallTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      closeAll();
      reject(new Error(`出口 IP 检测超时（14s）：${failures.slice(0, 3).join('；') || '所有探测源均未应答'}`));
    }, 14000);

    const scheduleNext = () => {
      if (settled || nextIdx >= EXIT_PROBE_SERVICES.length) return;
      if (staggerTimer) clearTimeout(staggerTimer);
      staggerTimer = setTimeout(() => launchOne(), 1000);
    };

    const launchOne = () => {
      if (settled || nextIdx >= EXIT_PROBE_SERVICES.length) return;
      const svc = EXIT_PROBE_SERVICES[nextIdx++];
      pending++;
      if (nextIdx < EXIT_PROBE_SERVICES.length) scheduleNext();

      httpsGetOverConnectTunnel(gatewayPort, authHeader, svc.endpoint, 7000, activeSockets)
        .then((body) => {
          const { ip, loc } = parseExitProbeBody(body, svc.trace);
          if (!isPublicIPv4(ip)) {
            throw new Error(`返回非公网 IPv4: ${ip || '(empty)'}`);
          }
          if (settled) return;
          settled = true;
          closeAll();
          resolve({ ip, loc, source: svc.id });
        })
        .catch((err) => {
          pending--;
          failures.push(`${svc.id}: ${err?.message || err}`);
          if (settled) return;
          if (pending === 0 && nextIdx < EXIT_PROBE_SERVICES.length) {
            launchOne();
          } else if (pending === 0 && nextIdx >= EXIT_PROBE_SERVICES.length) {
            settled = true;
            closeAll();
            reject(new Error(`出口 IP 检测失败（全部 ${EXIT_PROBE_SERVICES.length} 个探测源均未通过）：${failures.slice(0, 3).join('；')}`));
          }
        });
    };

    launchOne();
  });

  const geo = await lookupGeoOptional(gatewayPort, authHeader, winner.ip);
  return {
    ip: winner.ip,
    country: geo?.country || winner.loc || '',
    region: geo?.region || '',
    city: geo?.city || '',
    isp: geo?.isp || '',
    source: winner.source,
    checkedAt: new Date().toISOString(),
  };
}
