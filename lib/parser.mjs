import crypto from 'node:crypto';
import net from 'node:net';

const AD_NODE_RE = /(剩余流量|套餐到期|官网|失联|重置|过期|群组|频道|流量重置|到期时间|建议开启|距离下次|官网地址|最新网址)/i;

function decodeBase64Flexible(str) {
  const cleaned = String(str || '').trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!cleaned) return '';
  const pad = cleaned.length % 4 === 0 ? '' : '='.repeat(4 - (cleaned.length % 4));
  try {
    return Buffer.from(cleaned + pad, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

function isLikelyBase64(text) {
  const compact = String(text || '').trim().replace(/\s+/g, '');
  if (compact.length < 16 || /[:{}]/.test(compact)) return false;
  return /^[A-Za-z0-9+/_=-]+$/.test(compact);
}

function serializeJsonYamlItem(obj) {
  return '  - ' + JSON.stringify(obj).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Extract node YAML blocks from a YAML/JSON flow array starting with `[`.
 * Handles quoted strings, escapes, YAML `''` escapes, `#` comments, and nested brackets.
 */
function extractFlowArrayItems(rawText) {
  const s = String(rawText || '');
  if (!s.startsWith('[')) return [];

  let quote = '';
  let inComment = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  let closeIdx = -1;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inComment) {
      if (ch === '\n' || ch === '\r') inComment = false;
      continue;
    }
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && s[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      inComment = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[') bracketDepth++;
    else if (ch === ']') {
      bracketDepth--;
      if (bracketDepth === 0 && braceDepth === 0) {
        closeIdx = i;
        break;
      }
    } else if (ch === '{') braceDepth++;
    else if (ch === '}') {
      if (braceDepth > 0) braceDepth--;
    }
  }

  const arrText = closeIdx >= 0 ? s.slice(0, closeIdx + 1) : s;
  try {
    const parsed = JSON.parse(arrText);
    if (Array.isArray(parsed)) {
      return parsed.filter(isPlainObject).map(serializeJsonYamlItem);
    }
  } catch { /* fall back to balanced brace extraction for relaxed YAML flow syntax */ }

  const items = [];
  quote = '';
  inComment = false;
  braceDepth = 0;
  bracketDepth = 0;
  let objStart = -1;
  const endLimit = closeIdx >= 0 ? closeIdx : arrText.length;

  for (let i = 1; i < endLimit; i++) {
    const ch = arrText[i];
    if (inComment) {
      if (ch === '\n' || ch === '\r') inComment = false;
      continue;
    }
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && arrText[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '#' && /\s/.test(arrText[i - 1])) {
      inComment = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
      continue;
    }
    if (ch === '{') {
      if (braceDepth === 0 && bracketDepth === 0) objStart = i;
      braceDepth++;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth--;
        if (braceDepth === 0 && bracketDepth === 0 && objStart >= 0) {
          const objText = arrText.slice(objStart, i + 1).replace(/\r?\n/g, ' ').trim();
          if (objText) items.push(`  - ${objText}`);
          objStart = -1;
        }
      }
    }
  }
  return items;
}

/** Extract the raw `proxies:` items from a Clash/mihomo YAML or JSON string. */
export function extractYamlProxies(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const trimmed = clean.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter(isPlainObject).map(serializeJsonYamlItem);
      }
      if (isPlainObject(parsed) && Array.isArray(parsed.proxies)) {
        return parsed.proxies.filter(isPlainObject).map(serializeJsonYamlItem);
      }
    } catch { /* fall through to YAML parsing */ }
  }

  const lines = clean.split(/\r?\n/);
  const start = lines.findIndex((l) => /^proxies\s*:/.test(l));
  if (start < 0) return [];

  const headerLine = lines[start];
  const afterColon = headerLine.replace(/^proxies\s*:/, '').trim();
  if (afterColon.startsWith('[')) {
    const bracketPos = headerLine.indexOf('[');
    const tail = [headerLine.slice(bracketPos), ...lines.slice(start + 1)].join('\n');
    return extractFlowArrayItems(tail);
  }
  if (afterColon && !afterColon.startsWith('#')) {
    return [];
  }

  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trimStart();
    if (!t || t.startsWith('#')) continue;
    if (t.startsWith('[')) {
      const tail = [t, ...lines.slice(i + 1)].join('\n');
      return extractFlowArrayItems(tail);
    }
    break;
  }

  const items = [];
  let cur = null;
  let curIndent = '';
  const push = () => {
    if (cur !== null) {
      items.push(cur);
      cur = null;
    }
  };
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[A-Za-z][A-Za-z0-9_-]*:/.test(line)) break;
    if (!line.trim() || /^\s*#/.test(line)) {
      if (cur !== null && line.trim()) cur += '\n' + line;
      continue;
    }
    const item = line.match(/^(\s*)-\s+/);
    if (item) {
      if (cur === null || item[1].length <= curIndent.length) {
        push();
        curIndent = item[1];
        cur = line;
        continue;
      }
    }
    if (cur !== null) cur += '\n' + line;
  }
  push();
  return items.map((s) => s.replace(/\s+$/, '')).filter((s) => s.trim());
}

/** Normalize indentation so every item sits cleanly at 2 spaces under `proxies:`. */
export function normalizeProxyBlock(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  if (!lines.length || !lines[0].trim()) return '';
  const indentOf = (line) => (line.match(/^\s*/) || [''])[0].length;
  const base = indentOf(lines[0]);
  return lines
    .map((line, i) => {
      if (!line.trim()) return '';
      if (i === 0) return '  ' + line.trimStart();
      const extra = Math.max(0, indentOf(line) - base);
      return '  ' + ' '.repeat(extra) + line.trimStart();
    })
    .join('\n');
}

function unquoteYaml(s) {
  const t = String(s || '').trim();
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try { return JSON.parse(t); } catch { return t.slice(1, -1); }
  }
  return t;
}

function extractYamlField(raw, field) {
  const first = raw.split(/\r?\n/)[0];
  const isFlow = /^\s*-\s*\{/.test(first);
  if (isFlow) {
    const jsonPart = first.replace(/^\s*-\s*/, '').trim();
    if (jsonPart.startsWith('{')) {
      try {
        const obj = JSON.parse(jsonPart);
        if (obj && typeof obj === 'object' && obj[field] != null) return String(obj[field]);
      } catch { /* fall through to regex */ }
    }
    const re = new RegExp(
      `(?:^|[{,\\s])(?:"${field}"|'${field}'|${field})\\s*:\\s*('(?:[^']|'')*'|"(?:\\\\.|[^"])*"|[^,}]+)`,
    );
    const m = first.match(re);
    return m ? unquoteYaml(m[1]) : '';
  }
  const reFirst = new RegExp(`^\\s*-\\s*${field}:\\s*(.+)$`, 'm');
  const reKey = new RegExp(`^\\s+${field}:\\s*(.+)$`, 'm');
  const m = raw.match(reFirst) || raw.match(reKey);
  return m ? unquoteYaml(m[1]) : '';
}

/** Rewrite the `name` field inside a raw proxy YAML block without touching other fields. */
export function rewriteProxyBlockName(raw, newName) {
  const normalized = normalizeProxyBlock(raw);
  const lines = normalized.split('\n');
  const first = lines[0];
  if (/^\s*-\s*\{/.test(first)) {
    const jsonPart = first.replace(/^\s*-\s*/, '').trim();
    if (jsonPart.startsWith('{')) {
      try {
        const obj = JSON.parse(jsonPart);
        if (obj && typeof obj === 'object') {
          obj.name = newName;
          return `  - ${JSON.stringify(obj)}`;
        }
      } catch { /* fallback to regex replacement */ }
    }
    const q = JSON.stringify(String(newName));
    const replaced = first.replace(
      /((?:^|[{,\s])(?:"name"|'name'|name)\s*:\s*)(?:'(?:[^']|'')*'|"(?:\\.|[^"])*"|[^,}]+)/,
      `$1${q}`,
    );
    return [replaced, ...lines.slice(1)].join('\n');
  }

  const q = JSON.stringify(String(newName));
  if (/^\s*-\s*name\s*:/.test(first)) {
    lines[0] = first.replace(/^(\s*-\s*name\s*:\s*).+$/, `$1${q}`);
    return lines.join('\n');
  }
  for (let i = 1; i < lines.length; i++) {
    if (/^\s+name\s*:/.test(lines[i])) {
      lines[i] = lines[i].replace(/^(\s+name\s*:\s*).+$/, `$1${q}`);
      return lines.join('\n');
    }
  }
  return normalized.replace(/^\s*-\s*/, `  - name: ${q}\n    `);
}

function parseBoolParam(v) {
  return v === '1' || v === 'true' || v === 'yes';
}

function parseShareLink(line) {
  const raw = String(line || '').trim();
  if (!raw || raw.startsWith('#')) return null;

  let u;
  const schemeMatch = raw.match(/^([a-z0-9+.-]+):\/\//i);
  if (!schemeMatch) return null;
  const scheme = schemeMatch[1].toLowerCase();

  try {
    if (scheme === 'vmess') {
      const b64 = raw.slice('vmess://'.length).split('#')[0];
      const decoded = decodeBase64Flexible(b64);
      const j = JSON.parse(decoded);
      if (!j || !j.add || !j.port || !j.id) return null;
      const obj = {
        name: String(j.ps || `${j.add}:${j.port}`),
        type: 'vmess',
        server: String(j.add),
        port: Number(j.port),
        uuid: String(j.id),
        alterId: Number(j.aid || 0),
        cipher: String(j.scy || 'auto'),
        udp: true,
      };
      if (j.tls === 'tls' || j.tls === true) {
        obj.tls = true;
        if (j.sni || j.host) obj.servername = String(j.sni || j.host);
      }
      if (j.net && j.net !== 'tcp') {
        obj.network = String(j.net);
        if (j.net === 'ws') {
          obj['ws-opts'] = {
            path: String(j.path || '/'),
            ...(j.host ? { headers: { Host: String(j.host) } } : {}),
          };
        } else if (j.net === 'grpc' && j.path) {
          obj['grpc-opts'] = { 'grpc-service-name': String(j.path) };
        }
      }
      return obj;
    }

    if (scheme === 'ss') {
      const [mainPart, hashPart] = raw.slice('ss://'.length).split('#');
      const name = hashPart ? decodeURIComponent(hashPart) : '';
      let userInfo = '';
      let hostPort = '';
      const cleanMain = mainPart.split('?')[0];
      if (cleanMain.includes('@')) {
        const at = cleanMain.lastIndexOf('@');
        const left = cleanMain.slice(0, at);
        hostPort = cleanMain.slice(at + 1);
        userInfo = left.includes(':') ? left : decodeBase64Flexible(left);
      } else {
        const full = decodeBase64Flexible(cleanMain);
        const at = full.lastIndexOf('@');
        if (at < 0) return null;
        userInfo = full.slice(0, at);
        hostPort = full.slice(at + 1);
      }
      const colon = userInfo.indexOf(':');
      if (colon < 0) return null;
      const cipher = userInfo.slice(0, colon);
      const password = userInfo.slice(colon + 1);
      const hp = new URL(`http://${hostPort}`);
      if (!hp.hostname || !hp.port) return null;
      return {
        name: name || `${hp.hostname}:${hp.port}`,
        type: 'ss',
        server: hp.hostname,
        port: Number(hp.port),
        cipher,
        password,
        udp: true,
      };
    }

    u = new URL(raw);
    const name = u.hash ? decodeURIComponent(u.hash.slice(1)) : `${u.hostname}:${u.port}`;
    const port = Number(u.port);
    if (!u.hostname || !port) return null;
    const q = u.searchParams;

    if (scheme === 'vless') {
      const obj = {
        name,
        type: 'vless',
        server: u.hostname,
        port,
        uuid: decodeURIComponent(u.username),
        udp: true,
      };
      const sec = q.get('security') || '';
      if (sec === 'tls' || sec === 'reality') obj.tls = true;
      if (q.get('sni')) obj.servername = q.get('sni');
      if (q.get('fp')) obj['client-fingerprint'] = q.get('fp');
      if (q.get('flow')) obj.flow = q.get('flow');
      if (parseBoolParam(q.get('allowInsecure'))) obj['skip-cert-verify'] = true;
      if (sec === 'reality' && q.get('pbk')) {
        obj['reality-opts'] = {
          'public-key': q.get('pbk'),
          ...(q.get('sid') ? { 'short-id': q.get('sid') } : {}),
        };
      }
      const netType = q.get('type') || 'tcp';
      if (netType !== 'tcp') {
        obj.network = netType;
        if (netType === 'ws') {
          obj['ws-opts'] = {
            path: q.get('path') || '/',
            ...(q.get('host') ? { headers: { Host: q.get('host') } } : {}),
          };
        } else if (netType === 'grpc' && q.get('serviceName')) {
          obj['grpc-opts'] = { 'grpc-service-name': q.get('serviceName') };
        }
      }
      return obj;
    }

    if (scheme === 'trojan') {
      const obj = {
        name,
        type: 'trojan',
        server: u.hostname,
        port,
        password: decodeURIComponent(u.username),
        udp: true,
      };
      if (q.get('sni')) obj.sni = q.get('sni');
      if (parseBoolParam(q.get('allowInsecure'))) obj['skip-cert-verify'] = true;
      const netType = q.get('type') || 'tcp';
      if (netType === 'ws') {
        obj.network = 'ws';
        obj['ws-opts'] = {
          path: q.get('path') || '/',
          ...(q.get('host') ? { headers: { Host: q.get('host') } } : {}),
        };
      } else if (netType === 'grpc' && q.get('serviceName')) {
        obj.network = 'grpc';
        obj['grpc-opts'] = { 'grpc-service-name': q.get('serviceName') };
      }
      return obj;
    }

    if (scheme === 'hysteria2' || scheme === 'hy2') {
      const obj = {
        name,
        type: 'hysteria2',
        server: u.hostname,
        port,
        password: decodeURIComponent(u.username || q.get('auth') || ''),
      };
      if (q.get('sni')) obj.sni = q.get('sni');
      if (parseBoolParam(q.get('insecure'))) obj['skip-cert-verify'] = true;
      if (q.get('obfs')) {
        obj.obfs = q.get('obfs');
        if (q.get('obfs-password')) obj['obfs-password'] = q.get('obfs-password');
      }
      if (q.get('mport')) obj.ports = q.get('mport');
      return obj;
    }

    if (scheme === 'socks5' || scheme === 'socks') {
      return {
        name,
        type: 'socks5',
        server: u.hostname,
        port,
        ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
        ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
        udp: true,
      };
    }

    if (scheme === 'http' || scheme === 'https') {
      return {
        name,
        type: 'http',
        server: u.hostname,
        port,
        ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
        ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
        ...(scheme === 'https' ? { tls: true } : {}),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function stableNodeId(sourceId, rawName, idx) {
  return crypto
    .createHash('sha256')
    .update(`${sourceId}\0${rawName}\0${idx}`)
    .digest('hex')
    .slice(0, 10);
}

/**
 * Parse Clash YAML, Base64-encoded payloads, or share-link lists into node objects.
 */
export function parseSubscriptionContent(text, sourceId) {
  let content = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!content) throw new Error('订阅内容为空');

  if (
    !/^proxies\s*:/m.test(content) &&
    !/^\s*[\[{]/.test(content) &&
    !/^(vmess|vless|ss|trojan|hysteria2|hy2|socks5|socks|http|https):\/\//im.test(content)
  ) {
    if (isLikelyBase64(content)) {
      const decoded = decodeBase64Flexible(content);
      if (decoded.trim()) content = decoded.trim();
    }
  }

  const rawEntries = [];
  const yamlItems = extractYamlProxies(content);
  if (yamlItems.length > 0) {
    for (const item of yamlItems) {
      const name = extractYamlField(item, 'name');
      const type = extractYamlField(item, 'type');
      const server = extractYamlField(item, 'server');
      if (!name || !type) continue;
      rawEntries.push({
        name,
        type,
        server,
        yamlBlock: normalizeProxyBlock(item),
      });
    }
  } else {
    for (const line of content.split(/\r?\n/)) {
      const parsed = parseShareLink(line);
      if (!parsed || !parsed.name || !parsed.type) continue;
      rawEntries.push({
        name: parsed.name,
        type: parsed.type,
        server: parsed.server || '',
        yamlBlock: `  - ${JSON.stringify(parsed)}`,
      });
    }
  }

  if (rawEntries.length === 0) {
    throw new Error('未解析出任何有效节点（支持 Clash YAML、Base64 订阅或 ss/vmess/vless/trojan/hy2 分享链接）');
  }

  const seenNameOcc = new Map();
  const nodes = [];
  let filteredAds = 0;

  for (const entry of rawEntries) {
    if (AD_NODE_RE.test(entry.name)) {
      filteredAds++;
      continue;
    }
    const occ = seenNameOcc.get(entry.name) || 0;
    seenNameOcc.set(entry.name, occ + 1);
    const id = stableNodeId(sourceId, entry.name, occ);
    nodes.push({
      id,
      sourceId,
      name: occ > 0 ? `${entry.name} #${occ + 1}` : entry.name,
      type: entry.type,
      server: entry.server || '',
      resolvedIp: net.isIPv4(entry.server || '') && !/^198\.1[89]\./.test(entry.server) ? entry.server : '',
      yamlBlock: entry.yamlBlock,
      retired: false,
    });
  }

  if (nodes.length === 0) {
    throw new Error(`过滤广告/提示信息节点（${filteredAds} 条）后没有剩余可用节点`);
  }

  return { nodes, filteredAds };
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 10 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function parseUserInfoHeader(headerVal) {
  if (!headerVal) return '';
  const kv = {};
  for (const part of String(headerVal).split(';')) {
    const [k, v] = part.split('=').map((x) => x.trim());
    if (k && v) kv[k] = Number(v);
  }
  const used = (kv.upload || 0) + (kv.download || 0);
  const total = kv.total || 0;
  const bits = [];
  if (total > 0) bits.push(`已用 ${formatBytes(used)} / ${formatBytes(total)}`);
  if (kv.expire > 0) {
    const d = new Date(kv.expire * 1000);
    if (!Number.isNaN(d.getTime())) bits.push(`到期 ${d.toISOString().slice(0, 10)}`);
  }
  return bits.join(' · ');
}

/** Extract clean subscription display name from Content-Disposition header. */
export function parseContentDispositionFilename(headerVal) {
  if (!headerVal) return '';
  const str = String(headerVal);
  let raw = '';

  const extMatch = str.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i);
  if (extMatch) {
    try {
      raw = decodeURIComponent(extMatch[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      raw = extMatch[1].trim();
    }
  } else {
    const quotedMatch = str.match(/filename\s*=\s*"([^"]+)"/i);
    if (quotedMatch) {
      raw = quotedMatch[1];
    } else {
      const bareMatch = str.match(/filename\s*=\s*([^;\r\n]+)/i);
      if (bareMatch) raw = bareMatch[1].trim().replace(/^["']|["']$/g, '');
    }
  }

  if (!raw) return '';
  const base = raw.split(/[\\/]/).pop() || '';
  return base
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\.(ya?ml|txt|conf|json)$/i, '')
    .trim()
    .slice(0, 60);
}

/** Fetch a subscription URL over HTTP(S). */
export async function fetchSubscription(url, opts = {}) {
  const cleaned = String(url || '').trim();
  let u;
  try {
    u = new URL(cleaned);
  } catch {
    throw new Error('订阅地址格式无效');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('订阅地址必须以 http:// 或 https:// 开头');
  }
  const resp = await fetch(cleaned, {
    headers: {
      'User-Agent': 'clash.meta/1.19.0',
      Accept: '*/*',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(opts.timeoutMs || 20000),
  });
  if (!resp.ok) {
    throw new Error(`拉取订阅失败：HTTP ${resp.status} ${resp.statusText}`);
  }
  const text = await resp.text();
  const userinfo = parseUserInfoHeader(resp.headers.get('subscription-userinfo'));
  const filename = parseContentDispositionFilename(resp.headers.get('content-disposition'));
  return { text, userinfo, filename };
}

/**
 * Strip any polluted TUN fake-ip (198.18.0.0/15); real exit IPs are verified
 * through the gateway probe rather than local DNS lookup.
 */
export async function resolveNodesIp(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  for (const n of list) {
    if (n && typeof n.resolvedIp === 'string' && /^198\.1[89]\./.test(n.resolvedIp)) {
      n.resolvedIp = '';
    }
  }
  return list;
}
