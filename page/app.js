(function () {
  'use strict';

  var S = {};
  var sending = false;
  var activeTab = 'assign';        // 'assign' | 'traffic' | 'nodes'
  var settingsOpen = false;
  var trafficSubpageOpen = false;
  var trafficFilter = '';
  var trafficRankBy = 'total';
  var importDrawerOpen = false;
  var importMode = 'url';
  var currentProviderId = '';
  var drafts = {};
  var probeDraft = null;
  var expandedGroups = {};
  var lastLiveTs = 0;
  var progressRunning = false;
  var lastCompletedAt = 0;
  var livePollTimer = null;
  var livePollInFlight = false;
  var idleBackoffStep = 0;
  var IDLE_BACKOFF_MS = [1000, 2000, 3000, 5000];

  var $ = function (id) { return document.getElementById(id); };

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function wait(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function fmtBytes(n) {
    var v = Number(n) || 0;
    if (v <= 0) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return v.toFixed(v >= 10 || i === 0 ? 0 : 1) + ' ' + units[i];
  }

  function fmtSpeed(bps) {
    var v = Number(bps) || 0;
    if (v <= 0) return '0 B/s';
    return fmtBytes(v) + '/s';
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    try {
      var d = new Date(iso);
      if (isNaN(d.getTime())) return '—';
      return d.toLocaleTimeString('zh-CN', { hour12: false });
    } catch (e) {
      return '—';
    }
  }

  function cleanNodeDisplayName(name) {
    var s = String(name || '').replace(/\s*\|\s*.*$/, '').trim();
    return s || String(name || '');
  }

  function splitAccountLabel(label) {
    var raw = String(label || '');
    var idx = raw.indexOf(' · ');
    if (idx > 0) {
      return { main: raw.slice(0, idx).trim(), tag: raw.slice(idx + 3).trim() };
    }
    return { main: raw, tag: '' };
  }

  function showToast(text, kind) {
    var bar = $('toastBar');
    if (!text) {
      bar.hidden = true;
      $('toastText').textContent = '';
      bar.className = 'mp-toast';
      return;
    }
    $('toastText').textContent = text;
    bar.className = 'mp-toast' + (kind === true ? ' ok' : kind === false ? ' bad' : '');
    bar.hidden = false;
  }

  function loadState() {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'state.js?v=' + Date.now();
      s.onload = function () { resolve(window.__MIHOMO_PROXY_STATE__ || {}); s.remove(); };
      s.onerror = function () { reject(new Error('state.js 加载失败')); s.remove(); };
      document.head.appendChild(s);
    });
  }

  function loadLive() {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'live.js?v=' + Date.now();
      s.onload = function () { resolve(window.__MIHOMO_PROXY_LIVE__ || null); s.remove(); };
      s.onerror = function () { reject(new Error('live.js 加载失败')); s.remove(); };
      document.head.appendChild(s);
    });
  }

  async function sendCmd(cmd, opts) {
    opts = opts || {};
    if (sending) return false;
    sending = true;
    var waitMs = opts.waitMs || 20000;
    var busyBtn = opts.busyBtn ? $(opts.busyBtn) : null;
    var oldBtnText = busyBtn ? busyBtn.textContent : '';
    if (busyBtn) {
      busyBtn.disabled = true;
      if (opts.busyBtnLabel) busyBtn.textContent = opts.busyBtnLabel;
    }
    showToast(opts.busyText || '正在处理…', null);

    try {
      var before = S.generatedAt;
      var cur = (await magpie.options.get()) || {};
      await magpie.options.set(Object.assign({}, cur, {
        cmd: cmd,
        cmdId: Date.now() + '-' + Math.random().toString(36).slice(2, 9),
      }));
      var deadline = Date.now() + waitMs;
      for (;;) {
        await wait(800);
        try {
          var live = await loadLive();
          if (live && live.progress && live.progress.text) {
            showToast(live.progress.text, null);
          }
        } catch (e0) { /* ignore */ }
        try {
          var next = await loadState();
          if (next.generatedAt && next.generatedAt !== before) {
            S = next;
            break;
          }
        } catch (e) { /* host reloading */ }
        if (Date.now() > deadline) {
          try { S = await loadState(); } catch (e2) { /* keep old */ }
          break;
        }
      }
      if (opts.clearDraftFor) delete drafts[opts.clearDraftFor];
      if (opts.resetProbeDraft) probeDraft = null;
      render();
      var ok = !S.error && (!S.last || S.last.ok !== false);
      showToast(S.last ? S.last.message : (S.error || '完成'), ok);
      return true;
    } catch (e) {
      showToast('失败: ' + (e && e.message ? e.message : e), false);
      return false;
    } finally {
      sending = false;
      if (busyBtn) {
        busyBtn.disabled = false;
        if (opts.busyBtnLabel) busyBtn.textContent = oldBtnText;
      }
    }
  }

  function getProvider(id) {
    return (S.providers || []).filter(function (p) { return p.id === id; })[0] || null;
  }

  function getTarget(id) {
    return (S.targets || []).filter(function (t) { return t.id === id; })[0] || null;
  }

  function relevantProbesFor(providerId) {
    var list = ((S.settings && S.settings.probeTargets) || []).filter(function (p) { return p.enabled !== false; });
    if (list.length === 0) return [];
    var pid = String(providerId || '').toLowerCase();
    var specific = list.filter(function (p) {
      return Array.isArray(p.providers) && p.providers.some(function (tag) { return pid.indexOf(String(tag).toLowerCase()) >= 0; });
    });
    return specific.length ? specific : list;
  }

  function targetFailsProvider(t, providerId) {
    if (!t || !t.serviceStatus) return false;
    var probes = relevantProbesFor(providerId);
    return probes.some(function (pt) {
      return t.serviceStatus[pt.id] && t.serviceStatus[pt.id].ok === false;
    });
  }

  function ensureDraft(provider) {
    if (!provider) return null;
    if (!drafts[provider.id]) {
      var accMap = {};
      (provider.accounts || []).forEach(function (a) {
        accMap[a.key] = a.currentChoice || '__follow__';
      });
      drafts[provider.id] = {
        perAccount: provider.hasPerAccount || provider.id.toLowerCase().indexOf('codex') >= 0,
        proxyChoice: provider.currentChoice || '__follow__',
        accountChoices: accMap,
        dirty: false,
      };
    }
    return drafts[provider.id];
  }

  function latencyHtml(delay) {
    if (delay === null) {
      return '<span class="mp-lat dead"><i class="mp-lat-dot"></i>不通</span>';
    }
    if (typeof delay !== 'number') {
      return '<span class="mp-lat none"><i class="mp-lat-dot"></i>未测</span>';
    }
    var cls = delay < 200 ? 'fast' : (delay < 600 ? 'mid' : 'slow');
    return '<span class="mp-lat ' + cls + '"><i class="mp-lat-dot"></i>' + delay + ' ms</span>';
  }

  function exitIpForChoice(choice) {
    if (!choice || choice === '__follow__' || choice === 'direct' || choice === '__external__') return null;
    var t = getTarget(choice);
    return t && t.exitIp && t.exitIp.ip ? t.exitIp : null;
  }

  function ipCellHtml(choice, dupCounts) {
    if (choice === 'direct') return '<span class="mp-muted">直连</span>';
    if (!choice || choice === '__follow__') return '<span class="mp-muted">—</span>';
    if (choice === '__external__') return '<span class="mp-muted">外部代理</span>';
    var t = getTarget(choice);
    if (!t) return '<span class="mp-muted">—</span>';
    var ex = t.exitIp && t.exitIp.ip ? t.exitIp : null;
    if (ex) {
      var loc = ex.country || ex.city || '';
      var dup = dupCounts && dupCounts[ex.ip] > 1 ? '<span class="mp-dup-tag">同IP</span>' : '';
      return (
        '<span class="mp-ip-cell" title="' + esc(ex.ip + (loc ? ' · ' + loc : '') + (ex.isp ? ' · ' + ex.isp : '')) + '">' +
          '<span class="mp-mono">' + esc(ex.ip) + '</span>' +
          (loc ? '<span class="mp-ip-loc">' + esc(loc) + '</span>' : '') +
          dup +
        '</span>'
      );
    }
    return '<span class="mp-muted">未验 IP</span>';
  }

  function sortedTargets(list, providerId) {
    return (list || []).slice().sort(function (a, b) {
      var af = providerId && targetFailsProvider(a, providerId) ? 1 : 0;
      var bf = providerId && targetFailsProvider(b, providerId) ? 1 : 0;
      if (af !== bf) return af - bf;
      var da = typeof a.bestDelay === 'number' ? a.bestDelay : 999999;
      var db = typeof b.bestDelay === 'number' ? b.bestDelay : 999999;
      if (da !== db) return da - db;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
  }

  function cleanSelectOptionsHtml(selectedVal, includeFollow, providerId, omitFollow) {
    var html = [];
    if (!omitFollow) {
      html.push(
        '<option value="__follow__"' + (selectedVal === '__follow__' ? ' selected' : '') + '>' +
        (includeFollow ? '跟随默认' : '跟随全局代理') + '</option>',
      );
      html.push('<option value="direct"' + (selectedVal === 'direct' ? ' selected' : '') + '>直连</option>');
    }
    if (selectedVal === '__external__') {
      html.push('<option value="__external__" selected>保持当前外部代理</option>');
    }

    var sourcesById = {};
    (S.sources || []).forEach(function (s) { sourcesById[s.id] = s.name; });

    var grouped = {};
    sortedTargets(S.targets, providerId).forEach(function (t) {
      var g = sourcesById[t.sourceId] || '节点';
      if (!grouped[g]) grouped[g] = [];
      grouped[g].push(t);
    });

    Object.keys(grouped).forEach(function (gName) {
      html.push('<optgroup label="' + esc(gName) + '">');
      grouped[gName].forEach(function (t) {
        var shortName = cleanNodeDisplayName(t.name);
        if (providerId && targetFailsProvider(t, providerId)) shortName += ' (异常)';
        if (t.retired) shortName += ' (旧)';
        html.push(
          '<option value="' + esc(t.id) + '" title="' + esc(t.name) + '"' +
          (selectedVal === t.id ? ' selected' : '') + '>' + esc(shortName) + '</option>',
        );
      });
      html.push('</optgroup>');
    });
    return html.join('');
  }

  function openSettings(open) {
    settingsOpen = !!open;
    $('mainView').hidden = settingsOpen;
    $('panel-settings').hidden = !settingsOpen;
    if (!settingsOpen) switchTab(activeTab);
  }

  function switchTab(tab) {
    activeTab = tab;
    if (settingsOpen) {
      settingsOpen = false;
      $('mainView').hidden = false;
      $('panel-settings').hidden = true;
    }
    var segs = document.querySelectorAll('.mp-seg-btn');
    for (var i = 0; i < segs.length; i++) {
      segs[i].classList.toggle('active', segs[i].getAttribute('data-tab') === tab);
    }
    ['assign', 'traffic', 'nodes'].forEach(function (p) {
      var el = $('panel-' + p);
      if (el) el.hidden = p !== tab;
    });
    if (tab !== 'traffic') {
      trafficSubpageOpen = false;
      $('trafficMain').hidden = false;
      $('trafficSubpage').hidden = true;
    }
    $('liveIndicator').hidden = tab !== 'traffic' || !(S.core && S.core.running);
    if (tab === 'traffic') triggerLivePollNow();
  }

  function renderHeaderAndKpis() {
    var core = S.core || {};
    var eff = (S.network && S.network.effectiveInterface) || {};
    var badge = $('coreBadge');
    var toggleBtn = $('btnCoreToggle');
    if (core.running) {
      var nicShort = core.interfaceName || eff.name || '';
      badge.innerHTML = '<i class="mp-dot"></i>' + esc(core.gatewayPort) + (nicShort ? ' · ' + esc(nicShort) : '');
      badge.className = 'mp-chip on';
      toggleBtn.textContent = '停止';
    } else {
      badge.innerHTML = '<i class="mp-dot"></i>未启动';
      badge.className = 'mp-chip bad';
      toggleBtn.textContent = '启动';
    }

    var k = S.kernel || {};
    $('kernelAlert').hidden = !!k.found;
    $('settingsDot').hidden = !!k.found;

    var sum = S.summary || {};
    var p = getProvider(currentProviderId) || (S.providers || [])[0] || null;
    var totalAcc = p ? (p.accounts || []).length : (sum.totalAccounts || 0);
    var assignedAcc = p
      ? (p.accounts || []).filter(function (a) { return a.currentChoice && a.currentChoice !== '__follow__'; }).length
      : (sum.activeBindings || 0);

    $('kpiAssigned').textContent = assignedAcc + ' / ' + totalAcc;
    $('kpiAssignedSub').textContent = p ? (p.name || p.id) : '—';

    var targets = S.targets || [];
    var uniqIps = sum.uniqueExitIps || new Set(targets.map(function (t) { return t.exitIp && t.exitIp.ip; }).filter(Boolean)).size;
    $('kpiNodes').textContent = uniqIps > 0 ? (uniqIps + ' IP') : (targets.length + ' 组');
    $('kpiNodesSub').textContent = targets.length + ' 组' + (typeof sum.fastestDelay === 'number' ? (' · 最快 ' + sum.fastestDelay + ' ms') : '');

    var tr = S.traffic || {};
    var totalBytes = (Number(tr.totalUpload) || 0) + (Number(tr.totalDownload) || 0);
    var hasSpeed = (Number(tr.upSpeed) || 0) > 0 || (Number(tr.downSpeed) || 0) > 0;
    $('kpiTraffic').textContent = fmtBytes(totalBytes);
    $('kpiTrafficSub').textContent = hasSpeed
      ? ('↑ ' + fmtSpeed(tr.upSpeed) + ' · ↓ ' + fmtSpeed(tr.downSpeed))
      : ('↑ ' + fmtBytes(tr.totalUpload) + ' · ↓ ' + fmtBytes(tr.totalDownload));

    var gp = S.magpieGlobalProxy || {};
    var globalLinked = gp.proxy && gp.proxy.indexOf('u-global:') >= 0;
    $('kpiNic').textContent = eff.name || (eff.mode === 'none' ? '系统默认' : '自动');
    $('kpiNicSub').textContent = globalLinked ? '已同步 Magpie 全局' : '未同步 Magpie 全局';
    $('liveIndicator').hidden = activeTab !== 'traffic' || !core.running;
  }

  function renderAssignTab() {
    var providers = S.providers || [];
    var sel = $('providerSelect');
    if (!currentProviderId || !getProvider(currentProviderId)) {
      currentProviderId = providers.length ? providers[0].id : '';
    }

    sel.innerHTML = providers.map(function (p) {
      var cnt = (p.accounts || []).length;
      return '<option value="' + esc(p.id) + '"' + (p.id === currentProviderId ? ' selected' : '') + '>' +
        esc((p.name || p.id) + (cnt ? ' (' + cnt + ')' : '')) + '</option>';
    }).join('');

    var provider = getProvider(currentProviderId);
    var draft = ensureDraft(provider);
    $('btnRestore').disabled = !S.hasRestore;

    if (!provider || !draft) {
      $('assignTableWrap').innerHTML = '<div class="mp-empty">未检测到 Magpie 供应商。</div>';
      $('dirtyBadge').hidden = true;
      $('ipHealthBadge').hidden = true;
      $('accountIssueBar').hidden = true;
      $('failoverLogBox').hidden = true;
      return;
    }

    $('dirtyBadge').hidden = !draft.dirty;
    $('perAccountToggle').checked = !!draft.perAccount;
    $('btnAutoSpread').hidden = !draft.perAccount;

    var accs = provider.accounts || [];
    var issueAccs = accs.filter(function (a) {
      return a.health && (a.health.quotaStale || a.health.probeFailed);
    });
    if (issueAccs.length > 0 && draft.perAccount) {
      $('accountIssueBar').hidden = false;
      $('accountIssueText').textContent = '⚠ 检测到 ' + issueAccs.length + ' 个账号在 Magpie 出现额度滞后或目标不可达';
    } else {
      $('accountIssueBar').hidden = true;
    }

    if (!draft.perAccount) {
      $('ipHealthBadge').hidden = true;
      var pChoice = draft.proxyChoice || '__follow__';
      var pt = getTarget(pChoice);
      $('assignTableWrap').innerHTML =
        '<table class="mp-table mp-fixed">' +
          '<colgroup><col style="width:32%"><col style="width:34%"><col style="width:12%"><col style="width:22%"></colgroup>' +
          '<thead><tr><th>供应商</th><th>代理</th><th>延迟</th><th>出口 IP</th></tr></thead>' +
          '<tbody><tr>' +
            '<td><div class="mp-acc-name">' + esc(provider.name || provider.id) + '</div><div class="mp-acc-meta">统一出口</div></td>' +
            '<td><select class="mp-select-clean" id="providerProxySelect">' + cleanSelectOptionsHtml(pChoice, false, provider.id) + '</select></td>' +
            '<td id="providerLatCell">' + latencyHtml(pt ? pt.bestDelay : null) + '</td>' +
            '<td id="providerIpCell">' + ipCellHtml(pChoice, null) + '</td>' +
          '</tr></tbody>' +
        '</table>';

      $('providerProxySelect').addEventListener('change', function () {
        draft.proxyChoice = this.value;
        draft.dirty = true;
        $('dirtyBadge').hidden = false;
        var nextT = getTarget(this.value);
        $('providerLatCell').innerHTML = latencyHtml(nextT ? nextT.bestDelay : null);
        $('providerIpCell').innerHTML = ipCellHtml(this.value, null);
      });
    } else if (accs.length === 0) {
      $('ipHealthBadge').hidden = true;
      $('assignTableWrap').innerHTML = '<div class="mp-empty">该供应商暂无已登录账号或 API Key。</div>';
    } else {
      var dupCounts = {};
      var boundWithIp = 0;
      accs.forEach(function (a) {
        var ch = draft.accountChoices[a.key] || '__follow__';
        var ex = exitIpForChoice(ch);
        if (ex && ex.ip) {
          boundWithIp++;
          dupCounts[ex.ip] = (dupCounts[ex.ip] || 0) + 1;
        }
      });

      var dupAccCount = 0;
      accs.forEach(function (a) {
        var ch = draft.accountChoices[a.key] || '__follow__';
        var ex = exitIpForChoice(ch);
        if (ex && ex.ip && dupCounts[ex.ip] > 1) dupAccCount++;
      });

      var healthEl = $('ipHealthBadge');
      if (boundWithIp === 0) {
        healthEl.hidden = true;
      } else if (dupAccCount > 0) {
        healthEl.textContent = '⚠ ' + dupAccCount + ' 账号同 IP';
        healthEl.className = 'mp-health warn';
        healthEl.hidden = false;
      } else {
        healthEl.textContent = '✓ ' + boundWithIp + '/' + accs.length + ' 独立 IP';
        healthEl.className = 'mp-health ok';
        healthEl.hidden = false;
      }

      var rowsHtml = accs.map(function (a) {
        var ch = draft.accountChoices[a.key] || '__follow__';
        var t = getTarget(ch);
        var split = splitAccountLabel(a.label);
        var tagText = split.tag || (a.kind === 'key' ? 'Key' : (a.plan || ''));
        var h = a.health || {};
        var badPill = '';
        if (h.probeFailed || h.quotaStale) {
          var shortBad = h.probeFailed ? '不可达' : ('滞后' + h.staleMinutes + 'm');
          badPill = '<span class="mp-tag bad" title="' + esc(h.issueText || '异常') + '">' + esc(shortBad) + '</span>';
        }
        return (
          '<tr>' +
            '<td>' +
              '<div class="mp-acc-cell" title="' + esc(a.label + (h.issueText ? ' | ' + h.issueText : '')) + '">' +
                '<span class="mp-acc-name">' + esc(split.main) + '</span>' +
                (tagText ? '<span class="mp-tag">' + esc(tagText) + '</span>' : '') +
                badPill +
              '</div>' +
            '</td>' +
            '<td><select class="mp-select-clean" data-acc-key="' + esc(a.key) + '">' + cleanSelectOptionsHtml(ch, true, provider.id) + '</select></td>' +
            '<td>' + latencyHtml(t ? t.bestDelay : null) + '</td>' +
            '<td>' + ipCellHtml(ch, dupCounts) + '</td>' +
          '</tr>'
        );
      }).join('');

      $('assignTableWrap').innerHTML =
        '<table class="mp-table mp-fixed">' +
          '<colgroup><col style="width:32%"><col style="width:34%"><col style="width:12%"><col style="width:22%"></colgroup>' +
          '<thead><tr><th>账号</th><th>代理</th><th>延迟</th><th>出口 IP</th></tr></thead>' +
          '<tbody>' + rowsHtml + '</tbody>' +
        '</table>';

      var selects = $('assignTableWrap').querySelectorAll('select[data-acc-key]');
      for (var i = 0; i < selects.length; i++) {
        selects[i].addEventListener('change', function () {
          var key = this.getAttribute('data-acc-key');
          draft.accountChoices[key] = this.value;
          draft.dirty = true;
          renderAssignTab();
        });
      }
    }

    var logs = (S.failoverLog || []).filter(function (l) { return l.providerId === provider.id; });
    if (logs.length > 0) {
      $('failoverLogBox').hidden = false;
      $('failoverLogSummary').textContent = '故障转移记录（最近 ' + logs.length + ' 条）';
      $('failoverLogList').innerHTML = logs.slice(0, 8).map(function (l) {
        var acc = splitAccountLabel(l.accountKey).main;
        return (
          '<div class="mp-log-item">' +
            '<span><b>' + esc(acc) + '</b>：' + esc(cleanNodeDisplayName(l.fromName)) + ' → ' + esc(cleanNodeDisplayName(l.toName)) + '</span>' +
            '<span class="mp-muted">' + esc(l.reason) + ' · ' + esc(fmtTime(l.at)) + '</span>' +
          '</div>'
        );
      }).join('');
    } else {
      $('failoverLogBox').hidden = true;
    }
  }

  function connSpeedHtml(c) {
    if (!c || !c.active) return '<span class="mp-muted">—</span>';
    var up = Number(c.upSpeed) || 0;
    var down = Number(c.downSpeed) || 0;
    if (up <= 0 && down <= 0) return '<span class="mp-muted">空闲</span>';
    return '<span class="mp-num">↑ ' + fmtSpeed(up) + ' · ↓ ' + fmtSpeed(down) + '</span>';
  }

  function renderConnectionsTable(list, detailed) {
    var rows = list.map(function (c) {
      var stateDot = c.active
        ? '<span class="mp-lat fast" title="活跃"><i class="mp-lat-dot"></i></span>'
        : '<span class="mp-lat none" title="已结束"><i class="mp-lat-dot"></i></span>';
      var proto = c.protocol || c.chain || '—';
      var split = splitAccountLabel(c.account || '—');
      var accHtml = '<div class="mp-acc-cell" title="' + esc(c.account || '') + '"><span class="mp-acc-name">' + esc(split.main) + '</span></div>';
      var protoCell = detailed
        ? (esc(cleanNodeDisplayName(c.target || '—')) + ' <span class="mp-proto-pill muted">' + esc(proto) + '</span>')
        : ('<span class="mp-proto-pill muted">' + esc(proto) + '</span>');
      return (
        '<tr>' +
          '<td class="mp-mono">' + stateDot + ' ' + esc(fmtTime(c.time || c.start)) + '</td>' +
          '<td>' + accHtml + '</td>' +
          '<td class="mp-mono" title="' + esc(c.host || '') + '">' + esc(c.host || '—') + '</td>' +
          '<td>' + protoCell + '</td>' +
          '<td class="mp-num">↑ ' + fmtBytes(c.upload) + '</td>' +
          '<td class="mp-num">↓ ' + fmtBytes(c.download) + '</td>' +
          '<td>' + connSpeedHtml(c) + '</td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<table class="mp-table">' +
        '<thead><tr><th>时间</th><th>账号</th><th>目标域名</th><th>' + (detailed ? '代理与协议' : '协议') + '</th><th>上传</th><th>下载</th><th>速度</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
      '</table>'
    );
  }

  function rankMetricValue(r, key) {
    if (!r) return 0;
    if (key === 'download') return Number(r.download) || 0;
    if (key === 'upload') return Number(r.upload) || 0;
    if (key === 'downSpeed') return Number(r.downSpeed) || 0;
    if (key === 'upSpeed') return Number(r.upSpeed) || 0;
    return (Number(r.upload) || 0) + (Number(r.download) || 0);
  }

  function accountCardItemHtml(idx, r, opts) {
    var split = splitAccountLabel(r.accountLabel || r.accountKey);
    var nodeName = cleanNodeDisplayName(r.targetName || r.targetId || '—');
    var metaParts = [nodeName];
    if (r.lastProtocol) metaParts.push(r.lastProtocol);
    if (opts.showActive && (r.activeConns || 0) > 0) metaParts.push((r.activeConns || 0) + ' 活跃');
    return (
      '<div class="mp-rank-item">' +
        '<div class="mp-rank-row">' +
          '<div class="mp-rank-left">' +
            '<span class="mp-rank-num' + (opts.highlight ? ' top' : '') + '">' + (idx + 1) + '</span>' +
            '<div class="mp-rank-info">' +
              '<span class="mp-rank-name" title="' + esc(r.accountLabel || r.accountKey) + '">' + esc(split.main) + '</span>' +
              '<span class="mp-rank-node">' + esc(metaParts.join(' · ')) + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="mp-rank-val">' +
            '<b class="' + (opts.mainClass || '') + '">' + esc(opts.mainText) + '</b>' +
            '<span class="mp-rank-sub">' + esc(opts.subText) + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="mp-bar-track"><div class="mp-bar-fill" style="width:' + opts.pct + '%"></div></div>' +
      '</div>'
    );
  }

  function renderTrafficTab() {
    var tr = S.traffic || {};
    var byAcc = tr.byAccount || {};
    var accRows = Object.values(byAcc);
    var activeTotal = accRows.reduce(function (s, r) { return s + (r.activeConns || 0); }, 0);

    var hasLiveSpeed = (Number(tr.upSpeed) || 0) > 0 || (Number(tr.downSpeed) || 0) > 0;
    $('trafficSummary').textContent =
      '↑ ' + fmtBytes(tr.totalUpload) + ' / ↓ ' + fmtBytes(tr.totalDownload) +
      (hasLiveSpeed ? (' · 实时 ↑ ' + fmtSpeed(tr.upSpeed) + ' / ↓ ' + fmtSpeed(tr.downSpeed)) : '') +
      ' · 活跃 ' + activeTotal +
      (tr.updatedAt ? ' · ' + fmtTime(tr.updatedAt) : '');

    if (accRows.length === 0) {
      var emptyMsg = '<div class="mp-empty">暂无账号流量记录。分配节点并「应用」后，发送请求即自动统计。</div>';
      $('trafficLiveWrap').innerHTML = emptyMsg;
      $('trafficRankWrap').innerHTML = '<div class="mp-empty">暂无排行数据。</div>';
    } else {
      var liveRows = accRows.slice().sort(function (a, b) {
        var sa = (Number(a.upSpeed) || 0) + (Number(a.downSpeed) || 0);
        var sb = (Number(b.upSpeed) || 0) + (Number(b.downSpeed) || 0);
        if (sb !== sa) return sb - sa;
        var ca = Number(a.activeConns) || 0;
        var cb = Number(b.activeConns) || 0;
        if (cb !== ca) return cb - ca;
        return ((Number(b.upload) || 0) + (Number(b.download) || 0)) - ((Number(a.upload) || 0) + (Number(a.download) || 0));
      });
      var maxLive = liveRows.length ? ((Number(liveRows[0].upSpeed) || 0) + (Number(liveRows[0].downSpeed) || 0)) : 0;

      var liveHtml = liveRows.map(function (r, idx) {
        var up = Number(r.upSpeed) || 0;
        var down = Number(r.downSpeed) || 0;
        var totalSpeed = up + down;
        var pct = maxLive > 0 && totalSpeed > 0 ? Math.max(3, Math.round((totalSpeed / maxLive) * 100)) : 0;
        var mainText = totalSpeed > 0 ? fmtSpeed(totalSpeed) : ((r.activeConns || 0) > 0 ? '空闲' : '—');
        var subText = totalSpeed > 0
          ? ('↑' + fmtSpeed(up) + ' · ↓' + fmtSpeed(down))
          : ('总计 ' + fmtBytes((Number(r.upload) || 0) + (Number(r.download) || 0)));
        return accountCardItemHtml(idx, r, {
          highlight: idx < 3 && totalSpeed > 0,
          showActive: true,
          mainClass: totalSpeed > 0 ? 'mp-speed-live' : 'mp-muted',
          mainText: mainText,
          subText: subText,
          pct: pct,
        });
      }).join('');
      $('trafficLiveWrap').innerHTML = '<div class="mp-rank-list">' + liveHtml + '</div>';

      var isSpeedRank = trafficRankBy === 'upSpeed' || trafficRankBy === 'downSpeed';
      var rankRows = accRows.slice().sort(function (a, b) {
        var va = rankMetricValue(a, trafficRankBy);
        var vb = rankMetricValue(b, trafficRankBy);
        if (vb !== va) return vb - va;
        return ((Number(b.upload) || 0) + (Number(b.download) || 0)) - ((Number(a.upload) || 0) + (Number(a.download) || 0));
      });
      var maxVal = rankRows.length ? rankMetricValue(rankRows[0], trafficRankBy) : 0;

      var rankHtml = rankRows.map(function (r, idx) {
        var val = rankMetricValue(r, trafficRankBy);
        var pct = maxVal > 0 && val > 0 ? Math.max(3, Math.round((val / maxVal) * 100)) : 0;
        var mainText = isSpeedRank ? fmtSpeed(val) : fmtBytes(val);
        var subText = isSpeedRank
          ? ('总计 ' + fmtBytes((Number(r.upload) || 0) + (Number(r.download) || 0)))
          : ('↑' + fmtBytes(r.upload) + ' · ↓' + fmtBytes(r.download));
        return accountCardItemHtml(idx, r, {
          highlight: idx < 3,
          showActive: false,
          mainClass: isSpeedRank && val > 0 ? 'mp-speed-live' : '',
          mainText: mainText,
          subText: subText,
          pct: pct,
        });
      }).join('');
      $('trafficRankWrap').innerHTML = '<div class="mp-rank-list">' + rankHtml + '</div>';
    }

    var history = tr.connectionHistory || tr.recentConnections || [];
    var showMoreBtn = $('btnShowAllConns');
    if (history.length > 5) {
      showMoreBtn.hidden = false;
      showMoreBtn.textContent = '查看全部记录 (' + history.length + ') →';
    } else {
      showMoreBtn.hidden = true;
    }

    var top5 = history.slice(0, 5);
    $('trafficRecentWrap').innerHTML = top5.length
      ? renderConnectionsTable(top5, false)
      : '<div class="mp-empty">暂无最近连接记录。</div>';

    if (trafficSubpageOpen) {
      var q = trafficFilter.trim().toLowerCase();
      var filtered = q
        ? history.filter(function (c) {
            return (
              String(c.account || '').toLowerCase().indexOf(q) >= 0 ||
              String(c.host || '').toLowerCase().indexOf(q) >= 0 ||
              String(c.target || '').toLowerCase().indexOf(q) >= 0 ||
              String(c.chain || '').toLowerCase().indexOf(q) >= 0
            );
          })
        : history;
      $('trafficHistoryWrap').innerHTML = filtered.length
        ? renderConnectionsTable(filtered, true)
        : '<div class="mp-empty">没有匹配的连接记录。</div>';
    }
  }

  function serviceBadgesHtml(t) {
    var probes = ((S.settings && S.settings.probeTargets) || []).filter(function (p) { return p.enabled !== false; });
    var st = t.serviceStatus || {};
    var pills = [];
    probes.forEach(function (pt) {
      var r = st[pt.id];
      if (!r) return;
      var shortTitle = pt.name.split('/')[0].trim();
      var tip = pt.name + ': ' + (r.ok ? (r.ms + 'ms') : (r.err || '失败'));
      pills.push(
        '<span class="mp-svc-pill ' + (r.ok ? 'ok' : 'bad') + '" title="' + esc(tip) + '">' +
        esc(shortTitle) + ' ' + (r.ok ? '✓' : '✕') + '</span>',
      );
    });
    return pills.length ? '<span class="mp-svc-badges">' + pills.join('') + '</span>' : '';
  }

  function renderNodesTab() {
    $('importDrawer').hidden = !importDrawerOpen;
    $('importUrlPane').hidden = importMode !== 'url';
    $('importPastePane').hidden = importMode !== 'paste';

    var sources = S.sources || [];
    var targets = S.targets || [];

    if (sources.length === 0) {
      $('sourcesList').innerHTML = '';
    } else {
      $('sourcesList').innerHTML = sources.map(function (src) {
        var mergedCount = targets.filter(function (t) { return t.sourceId === src.id; }).length;
        var meta = [src.nodeCount + ' 节点'];
        if (mergedCount !== src.nodeCount) meta.push('整合 ' + mergedCount + ' 组');
        if (src.userinfo) meta.push(src.userinfo);
        if (src.error) meta.push('错误: ' + src.error);
        var refreshBtn = src.kind === 'url'
          ? '<button type="button" class="mp-btn small ghost" data-src-refresh="' + esc(src.id) + '">↻ 更新</button>'
          : '';
        return (
          '<div class="mp-source-row">' +
            '<div><b>' + esc(src.name) + '</b> <span class="mp-source-sub">· ' + esc(meta.join(' · ')) + '</span></div>' +
            '<div class="mp-actions">' +
              refreshBtn +
              '<button type="button" class="mp-btn small ghost danger" data-src-del="' + esc(src.id) + '">删除</button>' +
            '</div>' +
          '</div>'
        );
      }).join('');

      var rBtns = $('sourcesList').querySelectorAll('[data-src-refresh]');
      for (var i = 0; i < rBtns.length; i++) {
        rBtns[i].addEventListener('click', function () {
          sendCmd({ action: 'source_refresh', sourceId: this.getAttribute('data-src-refresh') }, { busyText: '正在更新订阅…', waitMs: 30000 });
        });
      }
      var dBtns = $('sourcesList').querySelectorAll('[data-src-del]');
      for (var j = 0; j < dBtns.length; j++) {
        dBtns[j].addEventListener('click', function () {
          sendCmd({ action: 'source_delete', sourceId: this.getAttribute('data-src-del') }, { busyText: '正在删除订阅…' });
        });
      }
    }

    if (targets.length === 0) {
      $('nodesTableWrap').innerHTML = '<div class="mp-empty">还没有节点，请点击上方「+ 导入订阅」添加 Clash 订阅或分享链接。</div>';
      return;
    }

    var rows = [];
    sortedTargets(targets).forEach(function (t) {
      var isExp = !!expandedGroups[t.id];
      var shortName = cleanNodeDisplayName(t.name);
      var nameCell = t.isGroup
        ? '<button type="button" class="mp-group-toggle" data-toggle-grp="' + esc(t.id) + '" title="' + esc(t.name) + '">' +
            '<span>' + (isExp ? '▾' : '▸') + '</span>' +
            '<span>' + esc(shortName) + '</span>' +
          '</button>'
        : '<span class="mp-acc-name" title="' + esc(t.name) + '">' + esc(shortName) + '</span>';
      var protoCell = (t.isGroup
        ? '<span class="mp-proto-pill">' + t.members.length + ' 协议整合</span>' +
          (t.bestMember ? ' <span class="mp-acc-meta">最优 ' + esc(t.bestMember.type) + '</span>' : '')
        : '<span class="mp-proto-pill muted">' + esc(t.type) + '</span>') + serviceBadgesHtml(t);
      rows.push(
        '<tr>' +
          '<td>' + nameCell + '</td>' +
          '<td>' + protoCell + '</td>' +
          '<td>' + latencyHtml(t.bestDelay) + '</td>' +
          '<td>' + ipCellHtml(t.id, null) + '</td>' +
        '</tr>',
      );
      if (t.isGroup && isExp) {
        var chips = t.members.map(function (m) {
          var d = typeof m.delay === 'number' ? (m.delay + ' ms') : (m.delay === null ? '不通' : '未测');
          return '<span class="mp-member-chip">' + esc(cleanNodeDisplayName(m.name)) + ' · ' + esc(m.type) + ' · ' + esc(d) + '</span>';
        }).join('');
        rows.push('<tr class="mp-member-row"><td colspan="4"><div class="mp-member-chips">' + chips + '</div></td></tr>');
      }
    });

    $('nodesTableWrap').innerHTML =
      '<table class="mp-table">' +
        '<thead><tr><th>节点</th><th>协议与连通性</th><th>延迟</th><th>出口 IP</th></tr></thead>' +
        '<tbody>' + rows.join('') + '</tbody>' +
      '</table>';

    var tBtns = $('nodesTableWrap').querySelectorAll('[data-toggle-grp]');
    for (var k = 0; k < tBtns.length; k++) {
      tBtns[k].addEventListener('click', function () {
        var gid = this.getAttribute('data-toggle-grp');
        expandedGroups[gid] = !expandedGroups[gid];
        renderNodesTab();
      });
    }
  }

  function renderProbeList() {
    var settings = S.settings || {};
    if (!probeDraft) {
      probeDraft = (settings.probeTargets || []).map(function (p) {
        return Object.assign({}, p);
      });
    }
    $('autoFailoverToggle').checked = settings.autoFailover !== false;

    $('probeTargetsList').innerHTML = probeDraft.map(function (pt, idx) {
      return (
        '<div class="mp-probe-row">' +
          '<div class="mp-probe-left">' +
            '<input type="checkbox" data-probe-idx="' + idx + '"' + (pt.enabled !== false ? ' checked' : '') + '>' +
            '<div>' +
              '<div><b>' + esc(pt.name) + '</b></div>' +
              '<div class="mp-probe-url mp-mono">' + esc(pt.url) + '</div>' +
            '</div>' +
          '</div>' +
          '<button type="button" class="mp-btn small ghost danger" data-probe-del="' + idx + '">删除</button>' +
        '</div>'
      );
    }).join('');

    var cbs = $('probeTargetsList').querySelectorAll('[data-probe-idx]');
    for (var i = 0; i < cbs.length; i++) {
      cbs[i].addEventListener('change', function () {
        var idx = Number(this.getAttribute('data-probe-idx'));
        if (probeDraft[idx]) probeDraft[idx].enabled = this.checked;
      });
    }
    var dels = $('probeTargetsList').querySelectorAll('[data-probe-del]');
    for (var j = 0; j < dels.length; j++) {
      dels[j].addEventListener('click', function () {
        var idx = Number(this.getAttribute('data-probe-del'));
        probeDraft.splice(idx, 1);
        renderProbeList();
      });
    }
  }

  function renderSettingsTab() {
    var settings = S.settings || {};
    var gp = S.magpieGlobalProxy || {};
    var gpMode = settings.globalProxyMode || 'auto';
    $('globalProxyModeSelect').value = gpMode;
    $('globalProxyTargetField').hidden = gpMode !== 'manual';
    $('globalProxyTargetSelect').innerHTML = cleanSelectOptionsHtml(settings.globalProxyTargetId || '', false, '', true);
    $('syncPluginProxyToggle').checked = settings.syncPluginProxy !== false;
    $('syncUpdateProxyToggle').checked = settings.syncUpdateProxy !== false;
    $('globalProxyHint').textContent = gp.proxy
      ? ('当前 Magpie 设置代理：' + gp.proxy)
      : '当前 Magpie 设置里的全局代理为空，点击「保存并同步」即可接管';

    renderProbeList();

    var netInfo = S.network || {};
    var ifaces = netInfo.interfaces || [];
    var eff = netInfo.effectiveInterface || {};

    $('mergeByIpToggle').checked = settings.mergeByIp !== false;
    $('networkEffectiveHint').textContent =
      '当前生效：' + (eff.label || '自动') + (eff.name ? '（直出该网卡，不走本机 TUN）' : '');

    var curVal = settings.interfaceMode === 'none'
      ? '__none__'
      : (settings.interfaceMode === 'manual' && settings.interfaceName ? ('nic:' + settings.interfaceName) : '__auto__');

    var opts = [
      '<option value="__auto__"' + (curVal === '__auto__' ? ' selected' : '') + '>自动选择物理网卡（推荐，防 TUN 串流）</option>',
    ];
    ifaces.forEach(function (ic) {
      var val = 'nic:' + ic.name;
      var tag = ic.physical ? '物理网卡' : '虚拟/TUN';
      var ipPart = ic.ip ? (' · ' + ic.ip) : '';
      opts.push(
        '<option value="' + esc(val) + '"' + (curVal === val ? ' selected' : '') + '>' +
        esc(ic.name + ' [' + tag + ipPart + ']') + '</option>',
      );
    });
    opts.push('<option value="__none__"' + (curVal === '__none__' ? ' selected' : '') + '>不绑定网卡（跟随系统默认路由）</option>');
    $('interfaceSelect').innerHTML = opts.join('');

    var k = S.kernel || {};
    var md = k.manualDownload || {};
    $('kernelSummary').textContent = k.found
      ? '已就绪 · ' + k.version + ' (' + ({ custom: '手动指定', env: '环境变量', managed: '插件目录', detected: '自动探测' }[k.source] || k.source) + ')'
      : '未找到可用内核';

    $('kernelInfo').innerHTML = [
      '<div class="mp-kv-item"><b>当前状态</b>' + (k.found ? '可用 (' + esc(k.version) + ')' : '未找到可用内核') + '</div>',
      '<div class="mp-kv-item"><b>内核路径</b>' + esc(k.path || '无') + '</div>',
    ].join('');

    if (k.found && k.source === 'custom' && !$('kernelPathInput').value) {
      $('kernelPathInput').value = k.path;
    }

    var cands = k.candidates || [];
    if (cands.length > 0) {
      $('kernelCandidates').innerHTML =
        '<span>本机已探测到：</span>' +
        cands.map(function (c) {
          return '<button type="button" class="mp-btn small ghost" data-use-kernel="' + esc(c.path) + '">' +
            esc(c.version) + ' (' + esc(c.path) + ')</button>';
        }).join('');
      var useBtns = $('kernelCandidates').querySelectorAll('[data-use-kernel]');
      for (var i = 0; i < useBtns.length; i++) {
        useBtns[i].addEventListener('click', function () {
          var p = this.getAttribute('data-use-kernel');
          $('kernelPathInput').value = p;
          sendCmd({ action: 'kernel_set', path: p }, { busyText: '正在校验内核路径…', busyBtn: 'btnKernelSave' });
        });
      }
    } else {
      $('kernelCandidates').innerHTML = '';
    }

    $('kernelManualBox').innerHTML =
      '<b>手动下载：</b>前往 <code>' + esc(md.releasesUrl || 'https://github.com/MetaCubeX/mihomo/releases/latest') + '</code>' +
      ' 下载 <code>' + esc(md.assetPattern || 'mihomo-windows-amd64-compatible-v*.zip') + '</code>，' +
      '解压后放到 <code>' + esc(md.targetPath || '') + '</code>（或任意目录后在上方填写路径）。';
  }

  function render() {
    renderHeaderAndKpis();
    renderAssignTab();
    renderTrafficTab();
    renderNodesTab();
    renderSettingsTab();
  }

  function renderProgressBox(progress) {
    var box = $('probeProgressBox');
    var btn = $('btnTestDelays');
    if (progress && progress.running) {
      progressRunning = true;
      box.hidden = false;
      $('progressText').textContent = progress.text || '正在测试…';
      var pct = typeof progress.percent === 'number' ? progress.percent : 0;
      $('progressPct').textContent = pct + '%';
      $('progressFill').style.width = pct + '%';
      if (btn) {
        btn.disabled = true;
        btn.textContent = '测速中 ' + pct + '%';
      }
    } else {
      progressRunning = false;
      box.hidden = true;
      if (btn && !sending) {
        btn.disabled = false;
        btn.textContent = '⚡ 测速并验 IP';
      }
    }
  }

  function mergeLivePartial(partial) {
    if (!partial || !Array.isArray(S.targets)) return false;
    var changed = false;
    var delays = partial.delays || {};
    var exits = partial.exitChecks || {};
    var svcs = partial.serviceChecks || {};

    S.targets.forEach(function (t) {
      var members = t.members || [];
      var best = null;
      var anyTested = false;
      members.forEach(function (m) {
        if (Object.prototype.hasOwnProperty.call(delays, m.id)) {
          m.delay = delays[m.id];
          anyTested = true;
          changed = true;
        }
        if (exits[m.id] && exits[m.id].ip) {
          m.exitIp = exits[m.id];
          t.exitIp = exits[m.id];
          t.ip = exits[m.id].ip;
          changed = true;
        }
        if (svcs[m.id]) {
          t.serviceStatus = Object.assign({}, t.serviceStatus || {}, svcs[m.id]);
          changed = true;
        }
        if (typeof m.delay === 'number' && (!best || m.delay < best.delay)) {
          best = m;
        }
      });
      if (best) {
        t.bestMember = best;
        t.bestDelay = best.delay;
      } else if (anyTested) {
        t.bestDelay = null;
      }
    });
    return changed;
  }

  function isPageVisible() {
    if (document.hidden) return false;
    if (typeof magpie !== 'undefined' && magpie.visible === false) return false;
    return true;
  }

  function clearLivePollTimer() {
    if (livePollTimer) {
      clearTimeout(livePollTimer);
      livePollTimer = null;
    }
  }

  function scheduleLivePoll(delayMs) {
    clearLivePollTimer();
    if (!isPageVisible()) return;
    livePollTimer = setTimeout(pollLiveSilent, delayMs);
  }

  function triggerLivePollNow() {
    idleBackoffStep = 0;
    if (!isPageVisible()) return;
    clearLivePollTimer();
    pollLiveSilent();
  }

  async function pollLiveSilent() {
    if (livePollInFlight) return;
    if (!isPageVisible()) {
      clearLivePollTimer();
      return;
    }
    if (sending || settingsOpen) {
      scheduleLivePoll(1500);
      return;
    }

    livePollInFlight = true;
    var nextDelay = IDLE_BACKOFF_MS[Math.min(idleBackoffStep, IDLE_BACKOFF_MS.length - 1)];

    try {
      var live = await loadLive();
      if (live) {
        var wasRunning = progressRunning;
        renderProgressBox(live.progress);

        if (live.completedAt && live.completedAt !== lastCompletedAt) {
          var firstBoot = lastCompletedAt === 0;
          lastCompletedAt = live.completedAt;
          if (!firstBoot || wasRunning) {
            try {
              S = await loadState();
              render();
              if (S.last) showToast(S.last.message, S.last.ok !== false);
            } catch (e1) { /* ignore */ }
            idleBackoffStep = 0;
            nextDelay = 800;
            return;
          }
        }

        var changed = Boolean(live.ts && live.ts !== lastLiveTs);
        if (changed) {
          lastLiveTs = live.ts || 0;
          if (live.traffic) S.traffic = live.traffic;
          if (typeof live.coreRunning === 'boolean' && S.core) S.core.running = live.coreRunning;

          var merged = live.partial ? mergeLivePartial(live.partial) : false;
          renderHeaderAndKpis();
          if (activeTab === 'traffic') renderTrafficTab();
          if (merged && activeTab === 'nodes') renderNodesTab();
        }

        var hasFlow = Boolean(live.traffic && (live.traffic.upSpeed > 0 || live.traffic.downSpeed > 0));
        if (progressRunning || changed || hasFlow) {
          idleBackoffStep = 0;
          nextDelay = 800;
        } else {
          idleBackoffStep = Math.min(idleBackoffStep + 1, IDLE_BACKOFF_MS.length - 1);
          nextDelay = IDLE_BACKOFF_MS[idleBackoffStep];
        }
      }
    } catch (e) {
      idleBackoffStep = Math.min(idleBackoffStep + 1, IDLE_BACKOFF_MS.length - 1);
      nextDelay = IDLE_BACKOFF_MS[idleBackoffStep];
    } finally {
      livePollInFlight = false;
      scheduleLivePoll(nextDelay);
    }
  }

  function bindEvents() {
    var segs = document.querySelectorAll('.mp-seg-btn');
    for (var i = 0; i < segs.length; i++) {
      segs[i].addEventListener('click', function () {
        switchTab(this.getAttribute('data-tab'));
      });
    }

    $('btnOpenSettings').addEventListener('click', function () {
      openSettings(!settingsOpen);
    });
    $('btnBackFromSettings').addEventListener('click', function () {
      openSettings(false);
    });
    $('btnGoKernel').addEventListener('click', function () {
      openSettings(true);
    });
    $('btnCloseToast').addEventListener('click', function () {
      showToast('');
    });

    $('btnRefresh').addEventListener('click', function () {
      sendCmd({ action: 'refresh' }, { busyText: '正在刷新…', busyBtn: 'btnRefresh' });
    });

    $('btnCoreToggle').addEventListener('click', function () {
      var act = S.core && S.core.running ? 'core_stop' : 'core_start';
      sendCmd(
        { action: act },
        {
          busyText: act === 'core_stop' ? '正在停止核心…' : '正在启动私有核心…',
          busyBtn: 'btnCoreToggle',
          waitMs: 25000,
        },
      );
    });

    $('providerSelect').addEventListener('change', function () {
      currentProviderId = this.value;
      renderAssignTab();
      renderHeaderAndKpis();
    });

    $('perAccountToggle').addEventListener('change', function () {
      var p = getProvider(currentProviderId);
      var d = ensureDraft(p);
      if (!d) return;
      d.perAccount = this.checked;
      d.dirty = true;
      renderAssignTab();
    });

    $('btnAutoSpread').addEventListener('click', function () {
      var p = getProvider(currentProviderId);
      var d = ensureDraft(p);
      if (!p || !d) return;
      var activeTargets = (S.targets || []).filter(function (t) { return !t.retired; });
      if (activeTargets.length === 0) {
        showToast('请先导入节点', false);
        return;
      }

      // Filter out targets that failed this provider's relevant probes, then dedupe by exit IP
      var healthyOnly = activeTargets.filter(function (t) { return !targetFailsProvider(t, p.id); });
      var basePool = healthyOnly.length > 0 ? healthyOnly : activeTargets;
      var sorted = sortedTargets(basePool, p.id);
      var uniqueIpPool = [];
      var fallbackPool = [];
      var seenIp = new Set();
      sorted.forEach(function (t) {
        var ip = t.exitIp && t.exitIp.ip ? t.exitIp.ip : '';
        if (ip && !seenIp.has(ip)) {
          seenIp.add(ip);
          uniqueIpPool.push(t);
        } else if (!ip) {
          fallbackPool.push(t);
        }
      });
      var pool = uniqueIpPool.concat(fallbackPool);
      if (pool.length === 0) pool = sorted;

      d.perAccount = true;
      var accs = p.accounts || [];
      accs.forEach(function (a, idx) {
        d.accountChoices[a.key] = pool[idx % pool.length].id;
      });
      d.dirty = true;
      renderAssignTab();
      showToast('已优先剔除异常节点并按独立出口 IP 预分配 ' + accs.length + ' 个账号，点击「应用」生效', true);
    });

    $('btnDiagnose').addEventListener('click', function () {
      sendCmd(
        { action: 'diagnose_and_heal', providerId: currentProviderId, autoReplace: false },
        { busyText: '正在对异常账号进行实时业务连通性复测…', busyBtn: 'btnDiagnose', waitMs: 45000 },
      );
    });

    $('btnHeal').addEventListener('click', function () {
      sendCmd(
        { action: 'diagnose_and_heal', providerId: currentProviderId, autoReplace: true },
        {
          busyText: '正在复测并自动替换为健康独立节点…',
          busyBtn: 'btnHeal',
          busyBtnLabel: '替换中…',
          waitMs: 60000,
          clearDraftFor: currentProviderId,
        },
      );
    });

    $('btnApply').addEventListener('click', function () {
      var p = getProvider(currentProviderId);
      var d = ensureDraft(p);
      if (!p || !d) return;
      sendCmd(
        {
          action: 'apply_bindings',
          providerId: p.id,
          perAccount: !!d.perAccount,
          proxyNodeId: d.proxyChoice,
          accountNodes: d.accountChoices,
        },
        {
          busyText: '正在热重载网关并写入 providers.json…',
          busyBtn: 'btnApply',
          busyBtnLabel: '应用中…',
          waitMs: 25000,
          clearDraftFor: p.id,
        },
      );
    });

    $('btnRestore').addEventListener('click', function () {
      drafts = {};
      sendCmd({ action: 'restore_bindings' }, { busyText: '正在还原代理配置…', busyBtn: 'btnRestore' });
    });

    $('btnTrafficRefresh').addEventListener('click', function () {
      sendCmd({ action: 'traffic_refresh' }, { busyText: '正在刷新流量监控…', busyBtn: 'btnTrafficRefresh' });
    });
    $('btnSubRefresh').addEventListener('click', function () {
      sendCmd({ action: 'traffic_refresh' }, { busyText: '正在刷新连接记录…', busyBtn: 'btnSubRefresh' });
    });
    $('btnTrafficReset').addEventListener('click', function () {
      sendCmd({ action: 'traffic_reset' }, { busyText: '正在清零统计…', busyBtn: 'btnTrafficReset' });
    });
    $('btnSubReset').addEventListener('click', function () {
      sendCmd({ action: 'traffic_reset' }, { busyText: '正在清零统计…', busyBtn: 'btnSubReset' });
    });

    $('btnShowAllConns').addEventListener('click', function () {
      trafficSubpageOpen = true;
      $('trafficMain').hidden = true;
      $('trafficSubpage').hidden = false;
      renderTrafficTab();
    });
    $('btnBackTraffic').addEventListener('click', function () {
      trafficSubpageOpen = false;
      $('trafficMain').hidden = false;
      $('trafficSubpage').hidden = true;
    });
    $('connFilterInput').addEventListener('input', function () {
      trafficFilter = this.value || '';
      renderTrafficTab();
    });

    var rankBtns = document.querySelectorAll('#trafficRankFilters .mp-rank-btn');
    for (var rb = 0; rb < rankBtns.length; rb++) {
      rankBtns[rb].addEventListener('click', function () {
        trafficRankBy = this.getAttribute('data-rank') || 'total';
        for (var j = 0; j < rankBtns.length; j++) {
          rankBtns[j].classList.toggle('active', rankBtns[j] === this);
        }
        renderTrafficTab();
      });
    }

    $('btnToggleImport').addEventListener('click', function () {
      importDrawerOpen = !importDrawerOpen;
      $('importDrawer').hidden = !importDrawerOpen;
    });

    var impTabs = document.querySelectorAll('[data-import-tab]');
    for (var j = 0; j < impTabs.length; j++) {
      impTabs[j].addEventListener('click', function () {
        importMode = this.getAttribute('data-import-tab');
        for (var k = 0; k < impTabs.length; k++) {
          impTabs[k].classList.toggle('active', impTabs[k].getAttribute('data-import-tab') === importMode);
        }
        $('importUrlPane').hidden = importMode !== 'url';
        $('importPastePane').hidden = importMode !== 'paste';
      });
    }

    $('btnAddSub').addEventListener('click', function () {
      var url = $('subUrlInput').value.trim();
      if (!url) { showToast('请输入订阅地址', false); return; }
      sendCmd(
        { action: 'source_add', name: $('subNameInput').value.trim(), url: url },
        { busyText: '正在拉取并导入订阅…', busyBtn: 'btnAddSub', waitMs: 30000 },
      );
    });

    $('btnImportPaste').addEventListener('click', function () {
      var content = $('pasteContentInput').value.trim();
      if (!content) { showToast('请先粘贴 YAML 或分享链接', false); return; }
      sendCmd(
        { action: 'source_import', name: $('pasteNameInput').value.trim(), content: content },
        { busyText: '正在解析导入节点…', busyBtn: 'btnImportPaste', waitMs: 25000 },
      );
    });

    $('btnTestDelays').addEventListener('click', function () {
      sendCmd(
        { action: 'test_delays', checkExits: true, checkServices: true },
        {
          busyText: '正在启动后台测速与连通性检测…',
          busyBtn: 'btnTestDelays',
          busyBtnLabel: '启动中…',
          waitMs: 12000,
        },
      ).then(function () {
        triggerLivePollNow();
      });
    });

    $('globalProxyModeSelect').addEventListener('change', function () {
      $('globalProxyTargetField').hidden = this.value !== 'manual';
    });

    $('btnGlobalProxySave').addEventListener('click', function () {
      sendCmd(
        {
          action: 'global_proxy_save',
          globalProxyMode: $('globalProxyModeSelect').value,
          globalProxyTargetId: $('globalProxyTargetSelect').value,
          syncPluginProxy: $('syncPluginProxyToggle').checked,
          syncUpdateProxy: $('syncUpdateProxyToggle').checked,
        },
        { busyText: '正在同步到 Magpie 全局代理设置…', busyBtn: 'btnGlobalProxySave', waitMs: 25000 },
      );
    });

    $('btnAddProbe').addEventListener('click', function () {
      var url = $('newProbeUrl').value.trim();
      var name = $('newProbeName').value.trim();
      if (!/^https?:\/\//i.test(url)) {
        showToast('请输入合法的 http:// 或 https:// 测试地址', false);
        return;
      }
      if (!probeDraft) probeDraft = [];
      probeDraft.push({
        id: 'custom_' + Date.now().toString(36),
        name: name || url.replace(/^https?:\/\//i, '').split('/')[0],
        url: url,
        enabled: true,
        providers: [],
      });
      $('newProbeName').value = '';
      $('newProbeUrl').value = '';
      renderProbeList();
      showToast('已添加到底部列表，点击「保存测试配置」生效', true);
    });

    $('btnProbesSave').addEventListener('click', function () {
      sendCmd(
        {
          action: 'probes_save',
          probeTargets: probeDraft || [],
          autoFailover: $('autoFailoverToggle').checked,
        },
        { busyText: '正在保存业务连通性测试配置…', busyBtn: 'btnProbesSave', resetProbeDraft: true },
      );
    });

    $('btnNetworkSave').addEventListener('click', function () {
      var val = $('interfaceSelect').value;
      var mode = val === '__none__' ? 'none' : (val.indexOf('nic:') === 0 ? 'manual' : 'auto');
      var name = mode === 'manual' ? val.slice(4) : '';
      sendCmd(
        {
          action: 'network_save',
          interfaceMode: mode,
          interfaceName: name,
          mergeByIp: $('mergeByIpToggle').checked,
        },
        { busyText: '正在保存网卡与整合设置…', busyBtn: 'btnNetworkSave', waitMs: 25000 },
      );
    });

    $('btnKernelSave').addEventListener('click', function () {
      sendCmd({ action: 'kernel_set', path: $('kernelPathInput').value }, { busyText: '正在校验内核路径…', busyBtn: 'btnKernelSave' });
    });

    $('btnKernelDownload').addEventListener('click', function () {
      sendCmd({ action: 'kernel_download' }, { busyText: '正在下载最新版 mihomo 内核…', busyBtn: 'btnKernelDownload', waitMs: 120000 });
    });
  }

  async function init() {
    bindEvents();
    try {
      await magpie.ready;
    } catch (e) { /* bridge still loads state.js */ }
    try {
      S = await loadState();
    } catch (e) {
      S = {};
    }
    render();
    if (!S.generatedAt) {
      await sendCmd({ action: 'refresh' }, { busyText: '正在初始化插件状态…' });
    } else if (S.error) {
      showToast(S.error, false);
    }

    try {
      var initLive = await loadLive();
      if (initLive) {
        lastCompletedAt = initLive.completedAt || 0;
        renderProgressBox(initLive.progress);
      }
    } catch (e0) { /* ignore */ }

    document.addEventListener('visibilitychange', function () {
      if (isPageVisible()) triggerLivePollNow();
      else clearLivePollTimer();
    });
    if (typeof magpie !== 'undefined' && typeof magpie.onVisibility === 'function') {
      magpie.onVisibility(function (vis) {
        if (vis && !document.hidden) triggerLivePollNow();
        else clearLivePollTimer();
      });
    }
    scheduleLivePoll(800);
  }

  init();
})();
