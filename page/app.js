(function () {
  'use strict';

  var S = {};
  var sending = false;
  var activeTab = 'assign';        // 'assign' | 'traffic' | 'nodes'
  var settingsOpen = false;
  var trafficSubpageOpen = false;
  var trafficFilter = '';
  var trafficRankBy = 'total';
  var TRAFFIC_COLLAPSE_LIMIT = 5;
  var HISTORY_PAGE_SIZE = 20;
  var trafficLiveExpanded = false;
  var trafficRankExpanded = false;
  var trafficConnOnlyActive = false;
  var trafficHistoryLimit = HISTORY_PAGE_SIZE;
  var lastHistoryRenderKey = '';
  var lastLiveRenderKey = '';
  var lastRankRenderKey = '';
  var lastRecentRenderKey = '';
  var lastCoreRunningState = null;
  var confirmTimers = {};
  var assignFilter = '';
  var nodesFilter = '';
  var nodesStatusFilter = 'all';
  var nodesExpanded = false;
  var NODES_COLLAPSE_LIMIT = 15;
  var importDrawerOpen = false;
  var importMode = 'url';
  var currentProviderId = '';
  var drafts = {};
  var probeDraft = null;
  var autoBindProvidersDraft = null;
  var expandedGroups = {};
  var lastLiveTs = 0;
  var lastStateTs = 0;
  var lastSilentRefreshAt = 0;
  var progressRunning = false;
  var activeProgress = null;
  var lastProgressSig = '';
  var lastCompletedAt = 0;
  var livePollTimer = null;
  var livePollInFlight = false;
  var idleBackoffStep = 0;
  var IDLE_BACKOFF_MS = [1000, 2000, 3000, 5000];
  var toastTimer = null;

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

  function splitRegionPrefix(name) {
    var cleaned = cleanNodeDisplayName(name);
    var m = cleaned.match(/^([\uD83C][\uDDE6-\uDDFF])([\uD83C][\uDDE6-\uDDFF])\s*(.*)$/);
    if (!m) return { region: '', text: cleaned };
    var c1 = String.fromCharCode(m[1].charCodeAt(1) - 0xDDE6 + 65);
    var c2 = String.fromCharCode(m[2].charCodeAt(1) - 0xDDE6 + 65);
    var rest = (m[3] || '').trim();
    return { region: c1 + c2, text: rest || cleaned };
  }

  function nodeDisplayHtml(name) {
    var sp = splitRegionPrefix(name);
    if (!sp.region) return esc(sp.text);
    return '<span class="mp-region-badge">' + esc(sp.region) + '</span>' + esc(sp.text);
  }

  function formatPlainNodeName(name) {
    var sp = splitRegionPrefix(name);
    return (sp.region ? '[' + sp.region + '] ' : '') + sp.text;
  }

  function handleTwoStepConfirm(key, btn, defaultLabel, confirmLabel, onConfirm) {
    if (!btn) return;
    if (btn.classList.contains('confirming')) {
      clearTimeout(confirmTimers[key]);
      delete confirmTimers[key];
      btn.classList.remove('confirming');
      btn.textContent = defaultLabel;
      onConfirm();
      return;
    }
    btn.classList.add('confirming');
    btn.textContent = confirmLabel;
    clearTimeout(confirmTimers[key]);
    confirmTimers[key] = setTimeout(function () {
      btn.classList.remove('confirming');
      btn.textContent = defaultLabel;
      delete confirmTimers[key];
    }, 3500);
  }

  function scrollToTopInstant() {
    try {
      window.scrollTo({ top: 0, behavior: 'instant' });
    } catch (e) {
      window.scrollTo(0, 0);
    }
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
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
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
    if (kind === false) {
      try { bar.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
    }
    if (kind === true) {
      toastTimer = setTimeout(function () {
        toastTimer = null;
        bar.hidden = true;
      }, 3500);
    }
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
    var silent = !!opts.silent;
    var waitMs = opts.waitMs || 20000;
    var busyBtn = opts.busyBtn ? $(opts.busyBtn) : null;
    var oldBtnText = busyBtn ? busyBtn.textContent : '';
    if (busyBtn && !silent) {
      busyBtn.disabled = true;
      if (opts.busyBtnLabel) busyBtn.textContent = opts.busyBtnLabel;
    }
    if (!silent) showToast(opts.busyText || '正在处理…', null);

    try {
      var before = S.generatedAt;
      var sentCmdId = Date.now() + '-' + Math.random().toString(36).slice(2, 9);
      var cur = (await magpie.options.get()) || {};
      await magpie.options.set(Object.assign({}, cur, {
        cmd: cmd,
        cmdId: sentCmdId,
      }));
      var deadline = Date.now() + waitMs;
      var pollMs = silent ? 400 : 800;
      var matched = false;
      for (;;) {
        await wait(pollMs);
        if (!silent) {
          try {
            var live = await loadLive();
            if (live && live.progress && live.progress.text) {
              showToast(live.progress.text, null);
            }
          } catch (e0) { /* ignore */ }
        }
        try {
          var next = await loadState();
          var idMatched = typeof next.lastCmdId === 'string' && next.lastCmdId !== ''
            ? next.lastCmdId === sentCmdId
            : Boolean(next.generatedAt && next.generatedAt !== before);
          if (idMatched) {
            S = next;
            matched = true;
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
      if (opts.resetAutoBindDraft) autoBindProvidersDraft = null;
      render();
      try {
        var latestLive = await loadLive();
        if (latestLive && latestLive.stateTs) lastStateTs = latestLive.stateTs;
        if (latestLive && latestLive.progress && latestLive.progress.running) {
          renderProgressBox(latestLive.progress);
        }
      } catch (e3) { /* ignore */ }
      if (!matched) {
        if (!silent) showToast('请求超时或后台仍在处理，请稍后点击刷新查看结果', false);
        return false;
      }
      if (S.last && S.last.pending && busyBtn && busyBtn.id === 'btnTestDelays') {
        progressRunning = true;
      }
      var ok = !S.error && (!S.last || S.last.ok !== false);
      if (!silent) {
        var toastKind = (S.last && S.last.pending) ? null : ok;
        showToast(S.last ? S.last.message : (S.error || '完成'), toastKind);
      } else if (S.error) {
        showToast(S.error, false);
      }
      return silent ? true : ok;
    } catch (e) {
      if (!silent) showToast('失败: ' + (e && e.message ? e.message : e), false);
      return false;
    } finally {
      sending = false;
      if (busyBtn && !silent && !(busyBtn.id === 'btnTestDelays' && progressRunning)) {
        busyBtn.disabled = false;
        if (opts.busyBtnLabel) busyBtn.textContent = oldBtnText;
      }
    }
  }

  function triggerSilentRefresh() {
    if (sending || progressRunning || settingsOpen || !isPageVisible()) return;
    var nowMs = Date.now();
    if (nowMs - lastSilentRefreshAt < 5000) return;
    lastSilentRefreshAt = nowMs;
    sendCmd({ action: 'silent_refresh' }, { silent: true, waitMs: 12000 });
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
    } else {
      var d = drafts[provider.id];
      if (!d.dirty) {
        d.perAccount = provider.hasPerAccount || provider.id.toLowerCase().indexOf('codex') >= 0;
        d.proxyChoice = provider.currentChoice || '__follow__';
        var freshMap = {};
        (provider.accounts || []).forEach(function (a) {
          freshMap[a.key] = a.currentChoice || '__follow__';
        });
        d.accountChoices = freshMap;
      } else {
        var validAccKeys = {};
        (provider.accounts || []).forEach(function (a) {
          validAccKeys[a.key] = true;
          if (!Object.prototype.hasOwnProperty.call(d.accountChoices, a.key)) {
            d.accountChoices[a.key] = a.currentChoice || '__follow__';
          }
        });
        Object.keys(d.accountChoices || {}).forEach(function (k) {
          if (!validAccKeys[k]) delete d.accountChoices[k];
        });
      }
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

  function choiceLatencyHtml(choice) {
    if (!choice || choice === '__follow__' || choice === 'direct' || choice === '__external__') {
      return '<span class="mp-muted">—</span>';
    }
    var t = getTarget(choice);
    if (!t) return '<span class="mp-muted">—</span>';
    return latencyHtml(t.bestDelay);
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
    var excludeRisky = !(S.settings && S.settings.excludeRiskyNodes === false);
    return (list || []).slice().sort(function (a, b) {
      var af = providerId && targetFailsProvider(a, providerId) ? 1 : 0;
      var bf = providerId && targetFailsProvider(b, providerId) ? 1 : 0;
      if (af !== bf) return af - bf;
      if (excludeRisky) {
        var ar = a.riskReason ? 1 : 0;
        var br = b.riskReason ? 1 : 0;
        if (ar !== br) return ar - br;
      }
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
    var groupOrder = [];
    sortedTargets(S.targets, providerId).forEach(function (t) {
      var gKey = t.sourceId || '__unknown__';
      if (!grouped[gKey]) {
        grouped[gKey] = [];
        groupOrder.push(gKey);
      }
      grouped[gKey].push(t);
    });

    groupOrder.forEach(function (gKey) {
      var gName = sourcesById[gKey] || '节点';
      html.push('<optgroup label="' + esc(gName) + '">');
      grouped[gKey].forEach(function (t) {
        var shortName = formatPlainNodeName(t.name);
        if (typeof t.bestDelay === 'number') shortName += ' · ' + t.bestDelay + 'ms';
        if (t.riskReason) shortName += ' (风险)';
        if (providerId && targetFailsProvider(t, providerId)) shortName += ' (异常)';
        if (t.sourceDisabled) shortName += ' (订阅已禁用)';
        else if (t.retired) shortName += ' (旧)';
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
    if (!settingsOpen) {
      probeDraft = null;
      autoBindProvidersDraft = null;
    }
    $('mainView').hidden = settingsOpen;
    $('panel-settings').hidden = !settingsOpen;
    scrollToTopInstant();
    if (settingsOpen) renderSettingsTab();
    else switchTab(activeTab);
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
      var active = segs[i].getAttribute('data-tab') === tab;
      segs[i].classList.toggle('active', active);
      segs[i].setAttribute('aria-selected', active ? 'true' : 'false');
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
    var isRunning = !!core.running;
    if (lastCoreRunningState !== isRunning) {
      lastCoreRunningState = isRunning;
      var badge = $('coreBadge');
      var toggleBtn = $('btnCoreToggle');
      if (isRunning) {
        badge.innerHTML = '<i class="mp-dot"></i>运行中';
        badge.className = 'mp-status-text on';
        toggleBtn.textContent = '停止核心';
      } else {
        badge.innerHTML = '<i class="mp-dot"></i>未启动';
        badge.className = 'mp-status-text bad';
        toggleBtn.textContent = '启动核心';
      }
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

    var targets = S.targets || [];
    var uniqIps = sum.uniqueExitIps || new Set(targets.map(function (t) { return t.exitIp && t.exitIp.ip; }).filter(Boolean)).size;
    var tr = S.traffic || {};
    var totalBytes = (Number(tr.totalUpload) || 0) + (Number(tr.totalDownload) || 0);
    var hasSpeed = (Number(tr.upSpeed) || 0) > 0 || (Number(tr.downSpeed) || 0) > 0;
    var nicName = (core.running && core.interfaceName) || eff.name || (eff.mode === 'none' ? '系统默认' : '自动');
    var gp = S.magpieGlobalProxy || {};
    var globalLinked = gp.proxy && gp.proxy.indexOf('u-global:') >= 0;

    var metaParts = [];
    if (core.running) metaParts.push('127.0.0.1:' + (core.gatewayPort || 18280));
    metaParts.push('出站 ' + nicName);
    if (totalAcc > 0) metaParts.push((p ? (p.name || p.id) + ' ' : '') + assignedAcc + '/' + totalAcc + ' 账号');
    metaParts.push((uniqIps > 0 ? uniqIps + ' 独立出口' : targets.length + ' 组') + (typeof sum.fastestDelay === 'number' ? (' · 最快 ' + sum.fastestDelay + ' ms') : ''));
    if (totalBytes > 0 || hasSpeed) {
      metaParts.push('流量 ' + fmtBytes(totalBytes) + (hasSpeed ? (' (↓ ' + fmtSpeed(tr.downSpeed) + ')') : ''));
    }
    if (globalLinked) metaParts.push('已同步 Magpie 全局');

    var heroMeta = $('heroMeta');
    if (heroMeta) heroMeta.textContent = metaParts.join(' · ');

    var liveInd = $('liveIndicator');
    if (liveInd) liveInd.hidden = activeTab !== 'traffic' || !core.running;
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
      $('btnDiscardDraft').hidden = true;
      $('assignSearchBar').hidden = true;
      $('ipHealthBadge').hidden = true;
      $('accountIssueBar').hidden = true;
      $('failoverLogBox').hidden = true;
      return;
    }

    $('dirtyBadge').hidden = !draft.dirty;
    $('btnDiscardDraft').hidden = !draft.dirty;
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
      $('assignSearchBar').hidden = true;
      var pChoice = draft.proxyChoice || '__follow__';
      $('assignTableWrap').innerHTML =
        '<table class="mp-table mp-fixed">' +
          '<colgroup><col style="width:32%"><col style="width:34%"><col style="width:12%"><col style="width:22%"></colgroup>' +
          '<thead><tr><th>供应商</th><th>代理</th><th>延迟</th><th>出口 IP</th></tr></thead>' +
          '<tbody><tr>' +
            '<td><div class="mp-acc-name">' + esc(provider.name || provider.id) + '</div><div class="mp-acc-meta">统一出口</div></td>' +
            '<td><select class="mp-select-clean" id="providerProxySelect">' + cleanSelectOptionsHtml(pChoice, false, provider.id) + '</select></td>' +
            '<td id="providerLatCell">' + choiceLatencyHtml(pChoice) + '</td>' +
            '<td id="providerIpCell">' + ipCellHtml(pChoice, null) + '</td>' +
          '</tr></tbody>' +
        '</table>';
    } else if (accs.length === 0) {
      $('ipHealthBadge').hidden = true;
      $('assignSearchBar').hidden = true;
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

      var showAssignSearch = accs.length > 8;
      $('assignSearchBar').hidden = !showAssignSearch;
      var aq = showAssignSearch ? assignFilter.trim().toLowerCase() : '';
      var filteredAccs = aq
        ? accs.filter(function (a) {
            var ch = draft.accountChoices[a.key] || '__follow__';
            var t = getTarget(ch);
            var ip = t && t.exitIp && t.exitIp.ip ? t.exitIp.ip : '';
            var tName = t ? cleanNodeDisplayName(t.name) : '';
            return (
              String(a.label || '').toLowerCase().indexOf(aq) >= 0 ||
              String(a.key || '').toLowerCase().indexOf(aq) >= 0 ||
              tName.toLowerCase().indexOf(aq) >= 0 ||
              ip.toLowerCase().indexOf(aq) >= 0
            );
          })
        : accs;

      if (showAssignSearch) {
        $('assignFilterMeta').textContent = aq
          ? ('显示 ' + filteredAccs.length + ' / ' + accs.length + ' 个账号')
          : ('共 ' + accs.length + ' 个账号');
      }

      if (filteredAccs.length === 0) {
        $('assignTableWrap').innerHTML = '<div class="mp-empty">没有匹配的账号或节点。</div>';
      } else {
        var rowsHtml = filteredAccs.map(function (a) {
          var ch = draft.accountChoices[a.key] || '__follow__';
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
              '<td>' + choiceLatencyHtml(ch) + '</td>' +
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
      }
    }

    var logs = (S.failoverLog || []).filter(function (l) { return l.providerId === provider.id; });
    if (logs.length > 0) {
      $('failoverLogBox').hidden = false;
      $('failoverLogSummary').textContent = '故障转移与自动分配记录（最近 ' + logs.length + ' 条）';
      $('failoverLogList').innerHTML = logs.slice(0, 8).map(function (l) {
        var acc = splitAccountLabel(l.accountKey).main;
        return (
          '<div class="mp-log-item">' +
            '<span><b>' + esc(acc) + '</b>：' + nodeDisplayHtml(l.fromName) + ' → ' + nodeDisplayHtml(l.toName) + '</span>' +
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
        ? (nodeDisplayHtml(c.target || '—') + ' <span class="mp-proto-pill muted">' + esc(proto) + '</span>')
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
    return (Number(r.upload) || 0) + (Number(r.download) || 0);
  }

  function accountCardItemHtml(idx, r, opts) {
    var split = splitAccountLabel(r.accountLabel || r.accountKey);
    var spNode = splitRegionPrefix(r.targetName || r.targetId || '—');
    var metaParts = [spNode.text];
    if (r.lastProtocol) metaParts.push(r.lastProtocol);
    if (opts.showActive && (r.activeConns || 0) > 0) metaParts.push((r.activeConns || 0) + ' 活跃');
    var barHtml = opts.showBar === false
      ? ''
      : '<div class="mp-bar-track"><div class="mp-bar-fill" style="width:' + opts.pct + '%"></div></div>';
    var nodePrefix = spNode.region ? ('<span class="mp-region-badge">' + esc(spNode.region) + '</span>') : '';
    return (
      '<div class="mp-rank-item" data-acc-filter="' + esc(split.main) + '" title="点击查看该账号的连接记录">' +
        '<div class="mp-rank-row">' +
          '<div class="mp-rank-left">' +
            '<span class="mp-rank-num' + (opts.highlight ? ' top' : '') + '">' + (idx + 1) + '</span>' +
            '<div class="mp-rank-info">' +
              '<span class="mp-rank-name" title="' + esc(r.accountLabel || r.accountKey) + '">' + esc(split.main) + '</span>' +
              '<span class="mp-rank-node">' + nodePrefix + esc(metaParts.join(' · ')) + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="mp-rank-val">' +
            '<b class="' + (opts.mainClass || '') + '">' + esc(opts.mainText) + '</b>' +
            '<span class="mp-rank-sub">' + esc(opts.subText) + '</span>' +
          '</div>' +
        '</div>' +
        barHtml +
      '</div>'
    );
  }

  function toggleMoreBtnHtml(kind, expanded, total) {
    if (total <= TRAFFIC_COLLAPSE_LIMIT) return '';
    var label = expanded
      ? '收起 ▴'
      : ('展开其余 ' + (total - TRAFFIC_COLLAPSE_LIMIT) + ' 个账号 ▾');
    return '<button type="button" class="mp-card-more" data-toggle-more="' + kind + '">' + label + '</button>';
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

    var liveHint = $('liveColHint');
    if (liveHint) {
      if (hasLiveSpeed) {
        liveHint.textContent = '↑ ' + fmtSpeed(tr.upSpeed) + ' · ↓ ' + fmtSpeed(tr.downSpeed);
      } else if (activeTotal > 0) {
        liveHint.textContent = activeTotal + ' 个活跃连接';
      } else {
        liveHint.textContent = '当前空闲';
      }
    }

    if (accRows.length === 0) {
      if (lastLiveRenderKey !== 'empty') {
        lastLiveRenderKey = 'empty';
        $('trafficLiveWrap').innerHTML = '<div class="mp-empty">暂无账号流量记录。分配节点并「应用」后，发送请求即自动统计。</div>';
      }
      if (lastRankRenderKey !== 'empty') {
        lastRankRenderKey = 'empty';
        $('trafficRankWrap').innerHTML = '<div class="mp-empty">暂无排行数据。</div>';
      }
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
      var shownLiveRows = trafficLiveExpanded ? liveRows : liveRows.slice(0, TRAFFIC_COLLAPSE_LIMIT);
      var liveRenderKey = [
        trafficLiveExpanded ? '1' : '0',
        liveRows.length,
        shownLiveRows.map(function (r) {
          return [r.accountKey, r.targetName, r.lastProtocol, r.upSpeed || 0, r.downSpeed || 0, r.activeConns || 0, r.upload || 0, r.download || 0].join(':');
        }).join(','),
      ].join('|');

      if (liveRenderKey !== lastLiveRenderKey) {
        lastLiveRenderKey = liveRenderKey;
        var liveHtml = shownLiveRows.map(function (r, idx) {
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
            showBar: totalSpeed > 0,
            mainClass: totalSpeed > 0 ? 'mp-speed-live' : 'mp-muted',
            mainText: mainText,
            subText: subText,
            pct: pct,
          });
        }).join('');
        $('trafficLiveWrap').innerHTML =
          '<div class="mp-rank-list">' + liveHtml + '</div>' +
          toggleMoreBtnHtml('live', trafficLiveExpanded, liveRows.length);
      }

      var rankRows = accRows.slice().sort(function (a, b) {
        var va = rankMetricValue(a, trafficRankBy);
        var vb = rankMetricValue(b, trafficRankBy);
        if (vb !== va) return vb - va;
        return ((Number(b.upload) || 0) + (Number(b.download) || 0)) - ((Number(a.upload) || 0) + (Number(a.download) || 0));
      });
      var maxVal = rankRows.length ? rankMetricValue(rankRows[0], trafficRankBy) : 0;
      var shownRankRows = trafficRankExpanded ? rankRows : rankRows.slice(0, TRAFFIC_COLLAPSE_LIMIT);
      var rankRenderKey = [
        trafficRankBy,
        trafficRankExpanded ? '1' : '0',
        rankRows.length,
        shownRankRows.map(function (r) {
          return [r.accountKey, r.targetName, r.lastProtocol, r.upload || 0, r.download || 0].join(':');
        }).join(','),
      ].join('|');

      if (rankRenderKey !== lastRankRenderKey) {
        lastRankRenderKey = rankRenderKey;
        var rankHtml = shownRankRows.map(function (r, idx) {
          var val = rankMetricValue(r, trafficRankBy);
          var pct = maxVal > 0 && val > 0 ? Math.max(3, Math.round((val / maxVal) * 100)) : 0;
          var mainText = fmtBytes(val);
          var subText = '↑' + fmtBytes(r.upload) + ' · ↓' + fmtBytes(r.download);
          return accountCardItemHtml(idx, r, {
            highlight: idx < 3 && val > 0,
            showActive: false,
            mainClass: '',
            mainText: mainText,
            subText: subText,
            pct: pct,
          });
        }).join('');
        $('trafficRankWrap').innerHTML =
          '<div class="mp-rank-list">' + rankHtml + '</div>' +
          toggleMoreBtnHtml('rank', trafficRankExpanded, rankRows.length);
      }
    }

    var history = tr.connectionHistory || tr.recentConnections || [];
    var showMoreBtn = $('btnShowAllConns');
    if (history.length > 5) {
      showMoreBtn.hidden = false;
      showMoreBtn.textContent = '查看全部 (' + history.length + ') ›';
    } else {
      showMoreBtn.hidden = true;
    }

    var top5 = history.slice(0, 5);
    var recentRenderKey = top5.length
      ? top5.map(function (c) {
          return [c.fullId || c.id, c.active ? 1 : 0, c.upload || 0, c.download || 0, c.upSpeed || 0, c.downSpeed || 0].join(':');
        }).join(',')
      : 'empty';
    if (recentRenderKey !== lastRecentRenderKey) {
      lastRecentRenderKey = recentRenderKey;
      $('trafficRecentWrap').innerHTML = top5.length
        ? renderConnectionsTable(top5, true)
        : '<div class="mp-empty">暂无最近连接记录。</div>';
    }

    if (trafficSubpageOpen) {
      var q = trafficFilter.trim().toLowerCase();
      var filtered = history.filter(function (c) {
        if (trafficConnOnlyActive && !c.active) return false;
        if (!q) return true;
        return (
          String(c.account || '').toLowerCase().indexOf(q) >= 0 ||
          String(c.host || '').toLowerCase().indexOf(q) >= 0 ||
          String(c.target || '').toLowerCase().indexOf(q) >= 0 ||
          String(c.chain || '').toLowerCase().indexOf(q) >= 0
        );
      });
      var shownHistory = filtered.slice(0, trafficHistoryLimit);
      var renderKey = [
        q,
        trafficConnOnlyActive ? '1' : '0',
        trafficHistoryLimit,
        filtered.length,
        shownHistory.map(function (c) {
          return (c.fullId || c.id) + ':' + (c.active ? 1 : 0) + ':' + (c.upload || 0) + ':' + (c.download || 0);
        }).join(','),
      ].join('|');

      if (renderKey !== lastHistoryRenderKey) {
        lastHistoryRenderKey = renderKey;
        if (filtered.length === 0) {
          $('trafficHistoryWrap').innerHTML = '<div class="mp-empty">没有匹配的连接记录。</div>';
        } else {
          var moreCount = filtered.length - shownHistory.length;
          var moreBtnHtml = moreCount > 0
            ? '<button type="button" class="mp-card-more" data-history-more="1">显示更多（剩余 ' + moreCount + ' 条）▾</button>'
            : '';
          $('trafficHistoryWrap').innerHTML = renderConnectionsTable(shownHistory, true) + moreBtnHtml;
        }
      }
    }
  }

  function serviceBadgesHtml(t, activeLabel) {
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
    if (activeLabel && activeProgress && activeProgress.running && activeProgress.phase === 'service') {
      pills.push('<span class="mp-svc-pill testing"><i class="mp-spin sm"></i>' + esc(activeLabel || '检测中') + '</span>');
    }
    return pills.length ? '<span class="mp-svc-badges">' + pills.join('') + '</span>' : '';
  }

  function targetHasBadService(t) {
    var st = t && t.serviceStatus;
    if (!st) return false;
    var keys = Object.keys(st);
    for (var i = 0; i < keys.length; i++) {
      if (st[keys[i]] && st[keys[i]].ok === false) return true;
    }
    return false;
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
        var enabled = src.enabled !== false;
        var mergedCount = targets.filter(function (t) { return t.sourceId === src.id; }).length;
        var meta = [src.nodeCount + ' 节点'];
        if (!enabled) meta.push('已禁用');
        else if (mergedCount !== src.nodeCount) meta.push('整合 ' + mergedCount + ' 组');
        if (src.userinfo) meta.push(src.userinfo);
        if (src.error) meta.push('错误: ' + src.error);
        var refreshBtn = src.kind === 'url'
          ? '<button type="button" class="mp-btn small outline" data-src-refresh="' + esc(src.id) + '">↻ 更新</button>'
          : '';
        return (
          '<div class="mp-source-row' + (enabled ? '' : ' is-disabled-src') + '">' +
            '<div class="mp-source-info">' +
              '<label class="mp-switch mp-switch-compact" title="' + (enabled ? '点击禁用该订阅' : '点击启用该订阅') + '">' +
                '<input type="checkbox" data-src-toggle="' + esc(src.id) + '"' + (enabled ? ' checked' : '') + '>' +
                '<i aria-hidden="true"></i>' +
              '</label>' +
              '<div class="mp-source-text">' +
                '<b>' + esc(src.name) + '</b>' +
                (enabled ? '' : '<span class="mp-tag">已禁用</span>') +
                ' <span class="mp-source-sub">· ' + esc(meta.join(' · ')) + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="mp-actions">' +
              refreshBtn +
              '<button type="button" class="mp-btn small text danger" data-src-del="' + esc(src.id) + '">删除</button>' +
            '</div>' +
          '</div>'
        );
      }).join('');
    }

    if (targets.length === 0) {
      $('nodesCountMeta').textContent = '';
      $('nodesTableWrap').innerHTML = sources.length > 0
        ? '<div class="mp-empty">所有订阅源均已禁用，请开启上方订阅开关后查看节点或测速。</div>'
        : '<div class="mp-empty">还没有节点，请点击上方「+ 导入订阅」添加 Clash 订阅或分享链接。</div>';
      return;
    }

    var sourcesById = {};
    sources.forEach(function (s) { sourcesById[s.id] = s.name; });

    var activeMap = {};
    if (activeProgress && activeProgress.running) {
      var actIds = activeProgress.activeIds || [];
      var actDetail = activeProgress.activeDetail || {};
      actIds.forEach(function (id) { activeMap[id] = actDetail[id] || '检测中'; });
    }
    function targetActiveDetail(t) {
      if (activeMap[t.id]) return activeMap[t.id];
      var ms = t.members || [];
      for (var mi = 0; mi < ms.length; mi++) {
        if (activeMap[ms[mi].id]) return activeMap[ms[mi].id];
      }
      return '';
    }

    var nq = nodesFilter.trim().toLowerCase();
    var filteredTargets = sortedTargets(targets).filter(function (t) {
      var hasBad = t.bestDelay === null || targetHasBadService(t);
      if (nodesStatusFilter === 'bad' && !hasBad) return false;
      if (nodesStatusFilter === 'ok' && (hasBad || typeof t.bestDelay !== 'number')) return false;
      if (!nq) return true;
      var hay = [
        t.name,
        t.type,
        sourcesById[t.sourceId],
        t.exitIp && t.exitIp.ip,
        t.exitIp && t.exitIp.country,
        (t.members || []).map(function (m) { return m.name + ' ' + m.type; }).join(' '),
      ].filter(Boolean).join(' ').toLowerCase();
      return hay.indexOf(nq) >= 0;
    });

    if (activeProgress && activeProgress.running) {
      filteredTargets.sort(function (a, b) {
        var aa = targetActiveDetail(a) ? 0 : 1;
        var ba = targetActiveDetail(b) ? 0 : 1;
        return aa - ba;
      });
    }

    $('nodesCountMeta').textContent = filteredTargets.length !== targets.length
      ? ('匹配 ' + filteredTargets.length + ' / ' + targets.length + ' 组')
      : ('共 ' + targets.length + ' 组');

    if (filteredTargets.length === 0) {
      $('nodesTableWrap').innerHTML = '<div class="mp-empty">没有匹配的节点。</div>';
      return;
    }

    var shouldSlice = !nq && filteredTargets.length > NODES_COLLAPSE_LIMIT && !nodesExpanded;
    var shownTargets = shouldSlice ? filteredTargets.slice(0, NODES_COLLAPSE_LIMIT) : filteredTargets;

    var rows = [];
    shownTargets.forEach(function (t) {
      var isExp = !!expandedGroups[t.id];
      var activeLabel = targetActiveDetail(t);
      var disabledBadge = t.sourceDisabled ? ' <span class="mp-tag">订阅已禁用</span>' : '';
      var riskBadge = t.riskReason
        ? (' <span class="mp-tag warn" title="命中风险规则：' + esc(t.riskReason) + '">风险</span>')
        : '';
      var nameCell = (t.isGroup
        ? '<button type="button" class="mp-group-toggle" data-toggle-grp="' + esc(t.id) + '" title="' + esc(t.name) + '">' +
            '<span>' + (isExp ? '▾' : '▸') + '</span>' +
            '<span>' + nodeDisplayHtml(t.name) + '</span>' +
          '</button>'
        : '<span class="mp-acc-name" title="' + esc(t.name) + '">' + nodeDisplayHtml(t.name) + '</span>') + riskBadge + disabledBadge;
      var protoCell = (t.isGroup
        ? '<span class="mp-proto-pill">' + t.members.length + ' 协议整合</span>' +
          (t.bestMember ? ' <span class="mp-acc-meta">最优 ' + esc(t.bestMember.type) + '</span>' : '')
        : '<span class="mp-proto-pill muted">' + esc(t.type) + '</span>') + serviceBadgesHtml(t, activeLabel);

      var latCell;
      if (activeLabel && activeProgress && activeProgress.phase === 'delay') {
        latCell = '<span class="mp-testing"><i class="mp-spin"></i>测速中</span>';
      } else if (activeProgress && activeProgress.running && activeProgress.phase === 'delay' && t.bestDelay === undefined) {
        latCell = '<span class="mp-waiting"><i class="mp-wait-dot"></i>排队测速</span>';
      } else {
        latCell = latencyHtml(t.bestDelay);
      }

      var ipCell;
      if (activeLabel && activeProgress && activeProgress.phase === 'exit') {
        ipCell = '<span class="mp-testing"><i class="mp-spin"></i>验 IP 中</span>';
      } else if (
        activeProgress && activeProgress.running && activeProgress.phase === 'exit' &&
        typeof t.bestDelay === 'number' && !(t.exitIp && t.exitIp.ip) && !t.exitFailed
      ) {
        ipCell = '<span class="mp-waiting"><i class="mp-wait-dot"></i>排队验 IP</span>';
      } else if (t.exitFailed && !(t.exitIp && t.exitIp.ip)) {
        ipCell = '<span class="mp-lat dead" title="出口 IP 验证失败"><i class="mp-lat-dot"></i>验 IP 失败</span>';
      } else {
        ipCell = ipCellHtml(t.id, null);
      }

      rows.push(
        '<tr' + (activeLabel ? ' class="mp-row-testing"' : '') + '>' +
          '<td>' + nameCell + '</td>' +
          '<td>' + protoCell + '</td>' +
          '<td>' + latCell + '</td>' +
          '<td>' + ipCell + '</td>' +
        '</tr>',
      );
      if (t.isGroup && isExp) {
        var chips = t.members.map(function (m) {
          var d = typeof m.delay === 'number' ? (m.delay + ' ms') : (m.delay === null ? '不通' : '未测');
          return '<span class="mp-member-chip">' + nodeDisplayHtml(m.name) + ' · ' + esc(m.type) + ' · ' + esc(d) + '</span>';
        }).join('');
        rows.push('<tr class="mp-member-row"><td colspan="4"><div class="mp-member-chips">' + chips + '</div></td></tr>');
      }
    });

    var nodesMoreBtn = (!nq && filteredTargets.length > NODES_COLLAPSE_LIMIT)
      ? ('<button type="button" class="mp-card-more" data-nodes-more="1">' +
          (nodesExpanded ? '收起 ▴' : ('展开其余 ' + (filteredTargets.length - NODES_COLLAPSE_LIMIT) + ' 个节点 ▾')) +
        '</button>')
      : '';

    $('nodesTableWrap').innerHTML =
      '<table class="mp-table">' +
        '<thead><tr><th>节点</th><th>协议与连通性</th><th>延迟</th><th>出口 IP</th></tr></thead>' +
        '<tbody>' + rows.join('') + '</tbody>' +
      '</table>' +
      nodesMoreBtn;
  }

  function renderProbeList() {
    var settings = S.settings || {};
    if (!probeDraft) {
      probeDraft = (settings.probeTargets || []).map(function (p) {
        return Object.assign({}, p);
      });
    }
    var failoverMode = settings.autoFailoverMode || (settings.autoFailover === false ? 'off' : 'same-region');
    if ($('autoFailoverModeSelect')) $('autoFailoverModeSelect').value = failoverMode;

    var singleProbe = probeDraft.length <= 1;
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
          '<button type="button" class="mp-btn small text danger" data-probe-del="' + idx + '"' +
          (singleProbe ? ' disabled title="至少保留一个测试地址"' : '') + '>删除</button>' +
        '</div>'
      );
    }).join('');
  }

  function syncGlobalProxyControls() {
    var mode = $('globalProxyModeSelect').value;
    var isOff = mode === 'off';
    $('globalProxyTargetField').hidden = mode !== 'manual';
    var pToggle = $('syncPluginProxyToggle');
    var uToggle = $('syncUpdateProxyToggle');
    if (pToggle) {
      pToggle.disabled = isOff;
      if (pToggle.parentElement) pToggle.parentElement.classList.toggle('is-disabled', isOff);
    }
    if (uToggle) {
      uToggle.disabled = isOff;
      if (uToggle.parentElement) uToggle.parentElement.classList.toggle('is-disabled', isOff);
    }
  }

  function syncAutoBindControls() {
    var row = $('autoBindProvidersRow');
    var toggle = $('autoBindNewToggle');
    if (row && toggle) row.classList.toggle('is-disabled', !toggle.checked);
  }

  function syncRiskExcludeControls() {
    var row = $('riskExcludeRulesRow');
    var toggle = $('excludeRiskyToggle');
    if (row && toggle) row.classList.toggle('is-disabled', !toggle.checked);
  }

  function renderAutoBindProviders() {
    var settings = S.settings || {};
    if (!autoBindProvidersDraft) {
      autoBindProvidersDraft = Array.isArray(settings.autoBindProviders)
        ? settings.autoBindProviders.slice()
        : [];
    }
    var selectedMap = {};
    autoBindProvidersDraft.forEach(function (id) { selectedMap[id] = true; });

    var providers = (S.providers || []).slice();
    var knownIds = {};
    providers.forEach(function (p) { knownIds[p.id] = true; });
    autoBindProvidersDraft.forEach(function (id) {
      if (!knownIds[id]) providers.push({ id: id, name: id, accounts: [] });
    });

    var listEl = $('autoBindProvidersList');
    if (listEl) {
      listEl.innerHTML = providers.length
        ? providers.map(function (p) {
            var active = !!selectedMap[p.id];
            var cnt = (p.accounts || []).length;
            var meta = cnt ? '<span class="mp-chip-meta">(' + cnt + ')</span>' : '';
            return '<button type="button" class="mp-pick-chip' + (active ? ' active' : '') + '" data-ab-prov="' + esc(p.id) + '">' +
              (active ? '✓ ' : '') + esc(p.name || p.id) + meta +
            '</button>';
          }).join('')
        : '<span class="mp-muted">未检测到供应商</span>';
    }

    var hintEl = $('autoBindProvidersHint');
    if (hintEl) {
      hintEl.textContent = autoBindProvidersDraft.length > 0
        ? ('仅对已选 ' + autoBindProvidersDraft.length + ' 个供应商生效（再次点击可取消，全部取消则恢复不限）')
        : '未限定，默认对所有已启用「按账号分配」的供应商生效（点击下方标签可指定一个或多个）';
    }
  }

  function renderSettingsTab() {
    var settings = S.settings || {};
    var gp = S.magpieGlobalProxy || {};
    var gpMode = settings.globalProxyMode || 'off';
    $('globalProxyModeSelect').value = gpMode;
    $('globalProxyTargetSelect').innerHTML = cleanSelectOptionsHtml(settings.globalProxyTargetId || '', false, '', true);
    $('syncPluginProxyToggle').checked = settings.syncPluginProxy === true;
    $('syncUpdateProxyToggle').checked = settings.syncUpdateProxy === true;
    syncGlobalProxyControls();
    $('globalProxyHint').textContent = gp.proxy
      ? ('当前 Magpie 设置代理：' + gp.proxy)
      : '当前 Magpie 设置里的全局代理为空，点击「保存并同步」即可接管';

    renderProbeList();

    var netInfo = S.network || {};
    var ifaces = netInfo.interfaces || [];
    var eff = netInfo.effectiveInterface || {};

    $('mergeByIpToggle').checked = settings.mergeByIp !== false;
    $('autoBindNewToggle').checked = settings.autoBindNewAccounts !== false;
    renderAutoBindProviders();
    syncAutoBindControls();
    if ($('excludeRiskyToggle')) $('excludeRiskyToggle').checked = settings.excludeRiskyNodes !== false;
    if ($('riskExcludeRulesInput')) {
      $('riskExcludeRulesInput').value = Array.isArray(settings.riskExcludeRules)
        ? settings.riskExcludeRules.join(', ')
        : '';
    }
    syncRiskExcludeControls();
    $('networkEffectiveHint').textContent =
      '当前生效：' + (eff.label || '自动') + (eff.name ? ' · 直出不走本机 TUN' : '');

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

    var badge = $('kernelPathBadge');
    if (badge) {
      badge.textContent = k.path || '未检测到内核';
      badge.title = k.path || '';
    }

    if (k.found && k.source === 'custom' && !$('kernelPathInput').value) {
      $('kernelPathInput').value = k.path;
    }

    var cands = k.candidates || [];
    if (cands.length > 0) {
      $('kernelCandidates').innerHTML =
        '<span>本机已探测到：</span>' +
        cands.map(function (c) {
          return '<button type="button" class="mp-btn small outline" data-use-kernel="' + esc(c.path) + '">' +
            esc(c.version) + ' (' + esc(c.path) + ')</button>';
        }).join('');
    } else {
      $('kernelCandidates').innerHTML = '';
    }

    $('kernelManualBox').innerHTML =
      '前往 <code>' + esc(md.releasesUrl || 'https://github.com/MetaCubeX/mihomo/releases/latest') + '</code>' +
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
    var activeRow = $('progressActiveRow');
    if (progress && progress.running) {
      activeProgress = progress;
      progressRunning = true;
      box.hidden = false;
      $('progressText').textContent = progress.text || '正在测试…';
      var pct = typeof progress.percent === 'number' ? progress.percent : 0;
      $('progressPct').textContent = pct + '%';
      $('progressFill').style.width = pct + '%';
      if (activeRow) {
        var names = Array.isArray(progress.activeNames) ? progress.activeNames : [];
        var totalAct = Array.isArray(progress.activeIds) ? progress.activeIds.length : names.length;
        if (names.length > 0) {
          var chips = names.map(function (nm) {
            return '<span class="mp-active-chip" title="' + esc(nm) + '"><i class="mp-spin sm"></i>' + esc(formatPlainNodeName(nm)) + '</span>';
          }).join('');
          var extra = totalAct > names.length ? ('<span class="mp-muted">+' + (totalAct - names.length) + '</span>') : '';
          activeRow.innerHTML = '<span>正在检测：</span>' + chips + extra;
          activeRow.hidden = false;
        } else {
          activeRow.innerHTML = '';
          activeRow.hidden = true;
        }
      }
      if (btn) {
        btn.disabled = true;
        btn.textContent = '测速中 ' + pct + '%';
      }
    } else {
      activeProgress = null;
      progressRunning = false;
      box.hidden = true;
      if (activeRow) {
        activeRow.innerHTML = '';
        activeRow.hidden = true;
      }
      if (btn && !sending) {
        btn.disabled = false;
        btn.textContent = '测速并验 IP';
      }
    }
  }

  function mergeLivePartial(partial) {
    if (!partial || !Array.isArray(S.targets)) return false;
    var changed = false;
    var delays = partial.delays || {};
    var exits = partial.exitChecks || {};
    var exitFailed = partial.exitFailed || {};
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
          t.exitFailed = false;
          changed = true;
        } else if (exitFailed[m.id]) {
          t.exitFailed = true;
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
            activeProgress = null;
            lastProgressSig = '';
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

        if (live.stateTs && live.stateTs !== lastStateTs) {
          var initStateTs = lastStateTs === 0;
          lastStateTs = live.stateTs;
          if (!initStateTs) {
            try {
              S = await loadState();
              render();
            } catch (e2) { /* ignore */ }
            idleBackoffStep = 0;
            nextDelay = 800;
            return;
          }
        }

        var progressSig = progressRunning && activeProgress
          ? [activeProgress.phase, activeProgress.done, activeProgress.percent, (activeProgress.activeIds || []).join(',')].join('|')
          : '';
        var changed = Boolean(live.ts && live.ts !== lastLiveTs);
        var merged = false;
        if (changed) {
          lastLiveTs = live.ts || 0;
          if (live.traffic) S.traffic = live.traffic;
          if (typeof live.coreRunning === 'boolean' && S.core) S.core.running = live.coreRunning;

          merged = live.partial ? mergeLivePartial(live.partial) : false;
          renderHeaderAndKpis();
          if (activeTab === 'traffic') renderTrafficTab();
        }
        if (activeTab === 'nodes' && (merged || progressSig !== lastProgressSig || wasRunning !== progressRunning)) {
          lastProgressSig = progressSig;
          renderNodesTab();
        }

        var hasFlow = Boolean(live.traffic && (live.traffic.upSpeed > 0 || live.traffic.downSpeed > 0));
        if (progressRunning) {
          idleBackoffStep = 0;
          nextDelay = 400;
        } else if (changed || hasFlow) {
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
      segs[i].addEventListener('keydown', function (ev) {
        if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
        ev.preventDefault();
        var list = Array.prototype.slice.call(segs);
        var idx = list.indexOf(this);
        if (idx < 0) return;
        var nextIdx = (idx + (ev.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
        list[nextIdx].focus();
        switchTab(list[nextIdx].getAttribute('data-tab'));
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
      assignFilter = '';
      if ($('assignFilterInput')) $('assignFilterInput').value = '';
      renderAssignTab();
      renderHeaderAndKpis();
    });

    $('assignFilterInput').addEventListener('input', function () {
      assignFilter = this.value || '';
      renderAssignTab();
    });

    $('btnDiscardDraft').addEventListener('click', function () {
      if (currentProviderId) delete drafts[currentProviderId];
      renderAssignTab();
      showToast('已放弃未保存的修改', true);
    });

    $('assignTableWrap').addEventListener('change', function (ev) {
      var target = ev.target;
      if (!target || target.tagName !== 'SELECT') return;
      var p = getProvider(currentProviderId);
      var d = ensureDraft(p);
      if (!d) return;
      if (target.id === 'providerProxySelect') {
        d.proxyChoice = target.value;
        d.dirty = true;
        $('dirtyBadge').hidden = false;
        $('btnDiscardDraft').hidden = false;
        $('providerLatCell').innerHTML = choiceLatencyHtml(target.value);
        $('providerIpCell').innerHTML = ipCellHtml(target.value, null);
      } else {
        var key = target.getAttribute('data-acc-key');
        if (key) {
          d.accountChoices[key] = target.value;
          d.dirty = true;
          renderAssignTab();
        }
      }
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

      // Filter out targets that failed this provider's relevant probes, and optionally risky nodes, then dedupe by exit IP
      var healthyOnly = activeTargets.filter(function (t) { return !targetFailsProvider(t, p.id); });
      var excludeRisky = !(S.settings && S.settings.excludeRiskyNodes === false);
      var cleanHealthy = excludeRisky ? healthyOnly.filter(function (t) { return !t.riskReason; }) : healthyOnly;
      var basePool = cleanHealthy.length > 0 ? cleanHealthy : (healthyOnly.length > 0 ? healthyOnly : activeTargets);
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
      handleTwoStepConfirm('restore', this, '还原', '确认还原？', function () {
        drafts = {};
        sendCmd({ action: 'restore_bindings' }, { busyText: '正在还原代理配置…', busyBtn: 'btnRestore' });
      });
    });

    function openTrafficSubpageWithFilter(accName) {
      trafficSubpageOpen = true;
      trafficHistoryLimit = HISTORY_PAGE_SIZE;
      lastHistoryRenderKey = '';
      if (typeof accName === 'string') {
        trafficFilter = accName;
        $('connFilterInput').value = accName;
      }
      $('trafficMain').hidden = true;
      $('trafficSubpage').hidden = false;
      scrollToTopInstant();
      renderTrafficTab();
    }

    $('btnTrafficRefresh').addEventListener('click', function () {
      sendCmd({ action: 'traffic_refresh' }, { busyText: '正在刷新流量监控…', busyBtn: 'btnTrafficRefresh' });
    });
    $('btnSubRefresh').addEventListener('click', function () {
      sendCmd({ action: 'traffic_refresh' }, { busyText: '正在刷新连接记录…', busyBtn: 'btnSubRefresh' });
    });
    $('btnTrafficReset').addEventListener('click', function () {
      handleTwoStepConfirm('btnTrafficReset', this, '清零', '确认清零？', function () {
        sendCmd({ action: 'traffic_reset' }, { busyText: '正在清零统计…', busyBtn: 'btnTrafficReset' });
      });
    });
    $('btnSubReset').addEventListener('click', function () {
      handleTwoStepConfirm('btnSubReset', this, '清零', '确认清零？', function () {
        sendCmd({ action: 'traffic_reset' }, { busyText: '正在清零统计…', busyBtn: 'btnSubReset' });
      });
    });

    $('btnShowAllConns').addEventListener('click', function () {
      openTrafficSubpageWithFilter('');
    });
    $('btnBackTraffic').addEventListener('click', function () {
      trafficSubpageOpen = false;
      trafficHistoryLimit = HISTORY_PAGE_SIZE;
      lastHistoryRenderKey = '';
      $('trafficMain').hidden = false;
      $('trafficSubpage').hidden = true;
      scrollToTopInstant();
    });
    $('connFilterInput').addEventListener('input', function () {
      trafficFilter = this.value || '';
      trafficHistoryLimit = HISTORY_PAGE_SIZE;
      renderTrafficTab();
    });

    var activeFilterBtns = document.querySelectorAll('#connActiveFilter .mp-rank-btn');
    for (var af = 0; af < activeFilterBtns.length; af++) {
      activeFilterBtns[af].addEventListener('click', function () {
        trafficConnOnlyActive = this.getAttribute('data-active-filter') === 'active';
        for (var j = 0; j < activeFilterBtns.length; j++) {
          activeFilterBtns[j].classList.toggle('active', activeFilterBtns[j] === this);
        }
        trafficHistoryLimit = HISTORY_PAGE_SIZE;
        renderTrafficTab();
      });
    }

    function bindTrafficCardDelegates(wrapId) {
      var wrap = $(wrapId);
      if (!wrap) return;
      wrap.addEventListener('click', function (ev) {
        var moreBtn = ev.target && ev.target.closest ? ev.target.closest('[data-toggle-more]') : null;
        if (moreBtn) {
          var kind = moreBtn.getAttribute('data-toggle-more');
          if (kind === 'live') trafficLiveExpanded = !trafficLiveExpanded;
          else if (kind === 'rank') trafficRankExpanded = !trafficRankExpanded;
          renderTrafficTab();
          return;
        }
        var row = ev.target && ev.target.closest ? ev.target.closest('[data-acc-filter]') : null;
        if (row) {
          var acc = row.getAttribute('data-acc-filter') || '';
          if (acc) openTrafficSubpageWithFilter(acc);
        }
      });
    }
    bindTrafficCardDelegates('trafficLiveWrap');
    bindTrafficCardDelegates('trafficRankWrap');

    $('trafficHistoryWrap').addEventListener('click', function (ev) {
      var more = ev.target && ev.target.closest ? ev.target.closest('[data-history-more]') : null;
      if (more) {
        trafficHistoryLimit += 30;
        renderTrafficTab();
      }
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

    $('sourcesList').addEventListener('change', function (ev) {
      var cb = ev.target && ev.target.closest ? ev.target.closest('[data-src-toggle]') : null;
      if (!cb) return;
      if (sending || progressRunning) {
        cb.checked = !cb.checked;
        showToast(progressRunning ? '测速进行中，请等待完成后再切换订阅状态' : '正在处理上一条操作，请稍候', false);
        return;
      }
      var sid = cb.getAttribute('data-src-toggle');
      var enabled = cb.checked;
      cb.disabled = true;
      sendCmd(
        { action: 'source_toggle', sourceId: sid, enabled: enabled },
        { busyText: enabled ? '正在启用订阅并重载网关…' : '正在禁用订阅并清理网关节点…', waitMs: 25000 },
      );
    });

    $('sourcesList').addEventListener('click', function (ev) {
      var rBtn = ev.target && ev.target.closest ? ev.target.closest('[data-src-refresh]') : null;
      if (rBtn) {
        sendCmd({ action: 'source_refresh', sourceId: rBtn.getAttribute('data-src-refresh') }, { busyText: '正在更新订阅…', waitMs: 30000 });
        return;
      }
      var dBtn = ev.target && ev.target.closest ? ev.target.closest('[data-src-del]') : null;
      if (dBtn) {
        var sid = dBtn.getAttribute('data-src-del');
        handleTwoStepConfirm('src:' + sid, dBtn, '删除', '确认删除？', function () {
          sendCmd({ action: 'source_delete', sourceId: sid }, { busyText: '正在删除订阅…' });
        });
      }
    });

    $('nodesTableWrap').addEventListener('click', function (ev) {
      var tBtn = ev.target && ev.target.closest ? ev.target.closest('[data-toggle-grp]') : null;
      if (tBtn) {
        var gid = tBtn.getAttribute('data-toggle-grp');
        expandedGroups[gid] = !expandedGroups[gid];
        renderNodesTab();
        return;
      }
      var moreBtn = ev.target && ev.target.closest ? ev.target.closest('[data-nodes-more]') : null;
      if (moreBtn) {
        nodesExpanded = !nodesExpanded;
        renderNodesTab();
      }
    });

    $('nodesFilterInput').addEventListener('input', function () {
      nodesFilter = this.value || '';
      renderNodesTab();
    });

    var nodeFilterBtns = document.querySelectorAll('#nodesStatusFilters .mp-rank-btn');
    for (var nf = 0; nf < nodeFilterBtns.length; nf++) {
      nodeFilterBtns[nf].addEventListener('click', function () {
        nodesStatusFilter = this.getAttribute('data-node-filter') || 'all';
        for (var j = 0; j < nodeFilterBtns.length; j++) {
          nodeFilterBtns[j].classList.toggle('active', nodeFilterBtns[j] === this);
        }
        nodesExpanded = false;
        renderNodesTab();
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
      ).then(function (ok) {
        if (ok && !S.error && (!S.last || S.last.ok !== false)) {
          $('subUrlInput').value = '';
          $('subNameInput').value = '';
          importDrawerOpen = false;
          $('importDrawer').hidden = true;
        }
      });
    });

    $('btnImportPaste').addEventListener('click', function () {
      var content = $('pasteContentInput').value.trim();
      if (!content) { showToast('请先粘贴 YAML 或分享链接', false); return; }
      sendCmd(
        { action: 'source_import', name: $('pasteNameInput').value.trim(), content: content },
        { busyText: '正在解析导入节点…', busyBtn: 'btnImportPaste', waitMs: 25000 },
      ).then(function (ok) {
        if (ok && !S.error && (!S.last || S.last.ok !== false)) {
          $('pasteContentInput').value = '';
          $('pasteNameInput').value = '';
          importDrawerOpen = false;
          $('importDrawer').hidden = true;
        }
      });
    });

    $('btnTestDelays').addEventListener('click', function () {
      sendCmd(
        { action: 'test_delays', checkExits: true, checkServices: true },
        {
          busyText: '正在启动独立测速进程…',
          busyBtn: 'btnTestDelays',
          busyBtnLabel: '启动中…',
          waitMs: 25000,
        },
      ).then(function () {
        triggerLivePollNow();
      });
    });

    $('globalProxyModeSelect').addEventListener('change', function () {
      syncGlobalProxyControls();
    });

    $('probeTargetsList').addEventListener('change', function (ev) {
      var cb = ev.target;
      if (!cb || !cb.hasAttribute('data-probe-idx')) return;
      var idx = Number(cb.getAttribute('data-probe-idx'));
      if (probeDraft && probeDraft[idx]) probeDraft[idx].enabled = cb.checked;
    });

    $('probeTargetsList').addEventListener('click', function (ev) {
      var del = ev.target && ev.target.closest ? ev.target.closest('[data-probe-del]') : null;
      if (!del || del.disabled) return;
      if (!probeDraft || probeDraft.length <= 1) {
        showToast('请至少保留一个业务连通性测试地址', false);
        return;
      }
      var idx = Number(del.getAttribute('data-probe-del'));
      probeDraft.splice(idx, 1);
      renderProbeList();
    });

    $('kernelCandidates').addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('[data-use-kernel]') : null;
      if (!btn) return;
      var p = btn.getAttribute('data-use-kernel');
      $('kernelPathInput').value = p;
      sendCmd({ action: 'kernel_set', path: p }, { busyText: '正在校验内核路径…', busyBtn: 'btnKernelSave' });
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
      showToast('已添加到底部列表，点击「保存配置」生效', true);
    });

    $('btnProbesSave').addEventListener('click', function () {
      var afMode = $('autoFailoverModeSelect') ? $('autoFailoverModeSelect').value : 'same-region';
      sendCmd(
        {
          action: 'probes_save',
          probeTargets: probeDraft || [],
          autoFailoverMode: afMode,
          autoFailover: afMode !== 'off',
        },
        { busyText: '正在保存业务连通性测试配置…', busyBtn: 'btnProbesSave', resetProbeDraft: true },
      );
    });

    $('autoBindNewToggle').addEventListener('change', function () {
      syncAutoBindControls();
    });

    if ($('excludeRiskyToggle')) {
      $('excludeRiskyToggle').addEventListener('change', function () {
        syncRiskExcludeControls();
      });
    }

    $('autoBindProvidersList').addEventListener('click', function (ev) {
      var chip = ev.target && ev.target.closest ? ev.target.closest('[data-ab-prov]') : null;
      if (!chip) return;
      var pid = chip.getAttribute('data-ab-prov');
      if (!pid) return;
      if (!autoBindProvidersDraft) autoBindProvidersDraft = [];
      var idx = autoBindProvidersDraft.indexOf(pid);
      if (idx >= 0) autoBindProvidersDraft.splice(idx, 1);
      else autoBindProvidersDraft.push(pid);
      renderAutoBindProviders();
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
          autoBindNewAccounts: $('autoBindNewToggle').checked,
          autoBindProviders: autoBindProvidersDraft || [],
          excludeRiskyNodes: $('excludeRiskyToggle') ? $('excludeRiskyToggle').checked : true,
          riskExcludeRules: $('riskExcludeRulesInput') ? $('riskExcludeRulesInput').value : undefined,
        },
        { busyText: '正在保存网卡与整合设置…', busyBtn: 'btnNetworkSave', waitMs: 25000, resetAutoBindDraft: true },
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
        lastStateTs = initLive.stateTs || 0;
        renderProgressBox(initLive.progress);
        if (initLive.progress && initLive.progress.running) {
          if (initLive.partial) mergeLivePartial(initLive.partial);
          renderNodesTab();
        }
      }
    } catch (e0) { /* ignore */ }

    if (S.generatedAt) triggerSilentRefresh();

    document.addEventListener('visibilitychange', function () {
      if (isPageVisible()) {
        triggerLivePollNow();
        triggerSilentRefresh();
      } else {
        clearLivePollTimer();
      }
    });
    if (typeof magpie !== 'undefined' && typeof magpie.onVisibility === 'function') {
      magpie.onVisibility(function (vis) {
        if (vis && !document.hidden) {
          triggerLivePollNow();
          triggerSilentRefresh();
        } else {
          clearLivePollTimer();
        }
      });
    }
    scheduleLivePoll(800);
  }

  init();
})();
