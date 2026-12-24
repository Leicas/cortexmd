// overview.js — Overview tab client module (ES module, no build).
// FLAGSHIP REFERENCE the other tabs copy. Reads only from ctx.data (incl.
// ctx.data.derived from model/derive.ts). Fills Bands A–D of the rebuilt
// Overview (REVAMP.md §5 TAB 1). Preserves the legacy tool-table sort + all
// legacy element ids. See ARCHITECTURE.md §3/§4.

/** @typedef {import('../core.js').Ctx} Ctx */

// Tool-table sort state belongs to this tab (not the core).
var sortCol = 'count';
var sortDir = -1;
// Tools not called for this long are folded under a button.
var IDLE_MS = 30 * 86400000;
var showIdle = false;

export default {
  id: 'overview',

  /** One-time: wire sortable table headers. */
  init(el, ctx) {
    var more = ctx.$('toolTableMore');
    if (more) more.addEventListener('click', function () {
      showIdle = !showIdle;
      if (ctx.data.toolCalls) renderToolTable(el, ctx, ctx.data.toolCalls);
    });
    el.querySelectorAll('th[data-col]').forEach(function (th) {
      th.addEventListener('click', function () {
        var col = th.getAttribute('data-col');
        if (sortCol === col) sortDir *= -1;
        else { sortCol = col; sortDir = -1; }
        el.querySelectorAll('th[data-col]').forEach(function (h) {
          h.removeAttribute('aria-sort');
          var a = h.querySelector('.sort-arrow'); if (a) a.textContent = '';
        });
        th.setAttribute('aria-sort', sortDir > 0 ? 'ascending' : 'descending');
        var arrow = th.querySelector('.sort-arrow');
        if (arrow) arrow.textContent = sortDir > 0 ? '▲' : '▼';
        var d = ctx.data;
        if (d.toolCalls) renderToolTable(el, ctx, d.toolCalls);
      });
      // Set initial sort arrow on the default column.
      if (th.getAttribute('data-col') === sortCol) {
        th.setAttribute('aria-sort', sortDir > 0 ? 'ascending' : 'descending');
        var a0 = th.querySelector('.sort-arrow');
        if (a0) a0.textContent = sortDir > 0 ? '▲' : '▼';
      }
    });
  },

  /** Idempotent: render from ctx.data. Runs on activate + each SSE push. */
  refresh(el, ctx) {
    var fmt = ctx.fmt, $ = ctx.$, d = ctx.data;
    var dv = d.derived || {};

    renderStatusStrip(ctx, d);
    renderKpis(ctx, d, dv);
    renderContext(ctx, d.context);
    renderServer(ctx);
    renderOpsSparks(ctx);
    renderAttention(el, ctx, d, dv);
    renderDetail(el, ctx, d, dv);

    // Tool table (Band D).
    renderToolTable(el, ctx, d.toolCalls || {});
    void fmt; void $;
  },
};

// ── Band A — System Status strip ─────────────────────────────────────────────

function setPill(ctx, id, state, label) {
  var pill = ctx.$(id);
  if (!pill) return;
  pill.className = 'pill pill--' + state;
  // Replace the trailing text node while keeping the leading dot span.
  var dot = pill.querySelector('.dot');
  pill.textContent = '';
  if (dot) pill.appendChild(dot);
  pill.appendChild(document.createTextNode(label));
}

function renderStatusStrip(ctx, d) {
  // MCP / SSE — driven by body[data-sse] (reconnecting) else online.
  var reconnecting = document.body.getAttribute('data-sse') === 'reconnecting';
  setPill(ctx, 'stMcp', reconnecting ? 'warn' : 'ok', reconnecting ? 'MCP reconnecting' : 'MCP / SSE online');

  // Local LLM — configured + available.
  var llm = d.llmStatus || {};
  if (!llm.configured) setPill(ctx, 'stLlm', 'muted', 'Local LLM off');
  else if (llm.available && llm.reranker && llm.reranker.circuitBreaker.state !== 'closed') setPill(ctx, 'stLlm', 'warn', 'LLM up, reranking paused');
  else if (llm.available) setPill(ctx, 'stLlm', 'ok', 'Local LLM up');
  else setPill(ctx, 'stLlm', 'bad', 'Local LLM down');

  // Embeddings — off (disabled) / loading (enabled, not ready) / ready.
  var emb = d.embeddingStats || {};
  if (emb.enabled === false) setPill(ctx, 'stEmb', 'muted', 'Embeddings off');
  else setPill(ctx, 'stEmb', emb.ready ? 'ok' : 'warn', emb.ready ? 'Embeddings ready' : 'Embeddings loading');

  // Search index — clean/errors.
  var ih = d.indexHealth || {};
  var idxErrors = (ih.errors && ih.errors.length) || ih.errorCount || 0;
  setPill(ctx, 'stIndex', idxErrors > 0 ? 'bad' : 'ok', idxErrors > 0 ? ('Index ' + idxErrors + ' errors') : 'Index clean');

  // Vault health — grade band.
  var hs = d.healthScore || {};
  var grade = hs.grade || '—';
  var g = String(grade).charAt(0).toUpperCase();
  var vState = g === 'A' || g === 'B' ? 'ok' : g === 'C' || g === 'D' ? 'warn' : g === 'F' ? 'bad' : 'muted';
  setPill(ctx, 'stVault', vState, 'Vault ' + grade);
}

// ── Band B — KPI scorecards ──────────────────────────────────────────────────

function gradeClassOf(grade) {
  var g = String(grade || '').charAt(0).toUpperCase();
  if (g === 'A' || g === 'B') return 'ok';
  if (g === 'C' || g === 'D') return 'warn';
  if (g === 'F') return 'bad';
  return 'muted';
}

function pillHtml(state, label) {
  return '<span class="pill pill--' + state + '"><span class="dot" aria-hidden="true"></span>' + label + '</span>';
}

function deltaHtml(tr, invert) {
  if (!tr) return '';
  var dir = tr.dir || 'flat';
  var glyph = dir === 'up' ? '↑' : dir === 'down' ? '↓' : '→';
  var pct = Math.abs(tr.pct || 0);
  return '<span class="kpi-delta ' + dir + (invert ? ' invert' : '') + '">' +
    '<span aria-hidden="true">' + glyph + '</span>' + pct + '%</span>';
}

function renderKpis(ctx, d, dv) {
  var fmt = ctx.fmt, $ = ctx.$, setLive = ctx.setLive;
  var rbc = d.requestsByCategory || { health: 0, mcp: 0, oauth: 0, dashboard: 0, other: 0 };

  // 1. MCP Requests
  setLive('mcpRequests', fmt.fmt(rbc.mcp));
  var parts = [];
  parts.push((d.requestsPerMinute || 0) + ' req/min');
  if (rbc.oauth) parts.push('oauth ' + fmt.fmt(rbc.oauth));
  if (rbc.dashboard) parts.push('dash ' + fmt.fmt(rbc.dashboard));
  if (rbc.other) parts.push('other ' + fmt.fmt(rbc.other));
  if ($('requestBreakdown')) $('requestBreakdown').textContent = parts.join(' · ');
  if ($('mcpDelta')) $('mcpDelta').innerHTML = deltaHtml(dv.rpmTrend, false);
  ctx.charts.drawChart('kpiRpmSpark', (dv.rpmSeries || []).map(function (y) { return { y: y }; }), 'var(--brand)');

  // 2. Error Rate %
  var erp = dv.errorRatePct != null ? dv.errorRatePct : 0;
  setLive('errorRate', erp + '%');
  var rew = d.recentErrorWindow;
  if ($('errorPct')) {
    $('errorPct').textContent = rew
      ? 'last hour: ' + fmt.fmt(rew.errors) + ' of ' + fmt.fmt(rew.requests) + ' · all-time ' + (dv.errorRateTotalPct || 0) + '%'
      : fmt.fmt(d.errorResponses || 0) + ' errors / non-health reqs';
  }
  if ($('errorPill')) $('errorPill').innerHTML = pillHtml(stateFor(erp, 'errorRatePct'), erp < 1 ? 'healthy' : erp <= 5 ? 'elevated' : 'high');

  // 3. Latency Health
  var lh = d.latencyHistory || [];
  var lastLat = lh.length ? lh[lh.length - 1].avgLatencyMs : 0;
  setLive('latencyVal', fmt.fmtMs(lastLat));
  var tail = dv.latencyTailRatio || 0;
  if ($('latencyTail')) $('latencyTail').textContent = 'p95÷avg ' + tail.toFixed(1) + 'x tail';
  if ($('latencyPill')) $('latencyPill').innerHTML = pillHtml(stateFor(tail, 'latencyTailRatio'), tail <= 2 ? 'tight' : tail <= 3 ? 'spread' : 'heavy tail');
  ctx.charts.drawChart('kpiLatSpark', lh.map(function (e) { return { y: e.avgLatencyMs }; }), 'var(--info)');

  // 4. Vault Health
  var hs = d.healthScore || {};
  setLive('vaultHealthVal', hs.grade != null ? String(hs.grade) : '—');
  if ($('vaultHealthSub')) $('vaultHealthSub').textContent = hs.score != null ? ('score ' + Math.round(hs.score)) : '';
  if ($('vaultHealthPill')) {
    var ht = dv.healthTrend;
    $('vaultHealthPill').innerHTML = pillHtml(gradeClassOf(hs.grade), 'grade') + (ht ? ' ' + deltaHtml(ht, false) : '');
  }
  ctx.charts.drawChart('kpiHealthSpark', (d.dreamHistory || []).map(function (x) { return { y: x.healthScore }; }), 'var(--brand-2)');

  // 5. Active Sessions
  var totalSessions = (d.sessions && d.sessions.length) || d.activeSessionsCount || 0;
  setLive('activeSessions', fmt.fmt(totalSessions));
  if ($('sessionsSub')) $('sessionsSub').textContent = (dv.activeSessions || 0) + ' active (last 60s)';

  // 6. Memory Temperature
  var mt = d.memoryTemperature || { hot: 0, warm: 0, cold: 0 };
  var tot = (mt.hot || 0) + (mt.warm || 0) + (mt.cold || 0);
  setLive('memTempVal', fmt.fmt(tot));
  if ($('memTempSub')) $('memTempSub').textContent = 'hot ' + fmt.fmt(mt.hot) + ' · warm ' + fmt.fmt(mt.warm) + ' · cold ' + fmt.fmt(mt.cold);
  renderTempBar(ctx, mt, tot);

  // 7. Code-Nav Savings
  var cns = d.codeNavSavings || {};
  setLive('savingsVal', fmt.fmt(cns.totalSaved || 0));
  var rate = dv.savingsRunRate || 0;
  if ($('savingsSub')) $('savingsSub').textContent = (dv.savingsPerCall || 0) + '/call · ~' + fmt.fmt(rate) + '/day';
  ctx.charts.drawChart('kpiSavingsSpark', (cns.history || []).map(function (h) { return { y: h.cumulativeSaved }; }), 'var(--brand)');

  // 8. Indexed Notes
  setLive('indexedNotes', fmt.fmt(d.indexedNotes || 0));
  var cov = dv.embeddingCoverage != null ? Math.round(dv.embeddingCoverage * 100) : 0;
  if ($('notesSub')) $('notesSub').textContent = cov + '% embedded';
}

function renderTempBar(ctx, mt, tot) {
  var bar = ctx.$('memTempBar');
  if (!bar) return;
  if (!tot) { bar.innerHTML = ''; return; }
  function seg(cls, n) {
    if (!n) return '';
    return '<div class="seg ' + cls + '" style="width:' + ((n / tot) * 100).toFixed(1) + '%"></div>';
  }
  bar.innerHTML = seg('seg-hot', mt.hot) + seg('seg-warm', mt.warm) + seg('seg-cold', mt.cold);
}

// ── Band B″ — Context (payload.context, model/context.ts) ────────────────────

function renderContext(ctx, c) {
  var $ = ctx.$, fmt = ctx.fmt.fmt, esc = ctx.esc;
  var band = $('ctxBand');
  if (!band) return;
  band.style.display = c ? '' : 'none';
  if (!c) return;

  $('ctxWindow').textContent = 'last ' + c.windowDays + ' days'
    + (c.since ? ' · counted since ' + c.since : ' · nothing counted yet') + ' · 1 token ≈ 4 characters';
  ctx.setLive('ctxManifest', '~' + fmt(c.listedTokens) + ' tokens');
  $('ctxManifestSub').textContent = c.listed.length + ' of ' + c.registered + ' tools listed'
    + (c.lists ? ' · sent ' + fmt(c.lists) + ' times' : '')
    + ' · listing all would take ~' + fmt(c.registeredTokens);
  var pct = c.registeredTokens ? Math.min(100, (c.listedTokens / c.registeredTokens) * 100) : 0;
  $('ctxManifestBar').innerHTML = '<div class="seg" style="width:' + pct.toFixed(1) + '%;background:var(--brand)"></div>';
  $('ctxManifestBar').setAttribute('aria-label', 'Listed tools: ' + Math.round(pct) + '% of the full tool list');

  var changes = [];
  function change(label, names) {
    if (names.length) changes.push('<div class="card-sub" style="margin:.25rem 0 0">' + label + ': <span class="mono">' + names.map(esc).join(', ') + '</span></div>');
  }
  change('Dropped (unused for ' + c.windowDays + ' days)', c.dropped);
  change('Added (often looked up)', c.promoted);
  change('Listed but idle', c.idle);
  $('ctxChanges').innerHTML = changes.join('');

  var rows = Object.keys(c.tools).map(function (n) { return { name: n, calls: c.tools[n].calls, tokens: c.tools[n].tokens }; })
    .filter(function (r) { return r.tokens > 0; })
    .sort(function (a, b) { return b.tokens - a.tokens; });
  var max = rows.length ? rows[0].tokens : 1;
  $('ctxReplies').innerHTML = rows.length
    ? rows.slice(0, 8).map(function (r) {
        return '<div class="cat-row"><span class="cat-label ctx-label" title="' + ctx.escAttr(r.name) + '">' + esc(r.name) + '</span>'
          + '<div class="cat-bar-wrap"><div class="cat-bar" style="width:' + Math.max(1, (r.tokens / max) * 100).toFixed(1) + '%;background:var(--brand)"></div></div>'
          + '<span class="ctx-num mono">' + fmt(r.tokens) + ' · ' + fmt(Math.round(r.tokens / r.calls)) + '</span></div>';
      }).join('')
    : '<span class="empty-msg">No tool call counted yet.</span>';

  $('ctxNever').style.display = c.neverCalled.length ? '' : 'none';
  $('ctxNeverHead').textContent = c.neverCalled.length + ' registered tools have never been called';
  $('ctxNeverList').textContent = c.neverCalled.join(', ');
}

// ── Band B′ — Server card (GET /health) ──────────────────────────────────────
// Reads the I-1 shape ({ heap, sessions, lastIndexUpdate, restarts }) and
// degrades gracefully to the legacy one ({ version, commit, uptime,
// activeSessions, indexedNotes }) — every field is optional.

function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

// ── Ops sparklines (payload.opsHistory ring, 30 s samples) ───────────────────
// The ring is in-memory, so it starts at process boot: when the window reaches
// back to boot, a dashed "restart" marker is drawn at x = bootAt.
function renderOpsSparks(ctx) {
  var oh = ctx.data && ctx.data.opsHistory;
  if (!oh || !oh.samples) return;
  var s = oh.samples;
  var t0 = s.length ? s[0].t : Date.now();
  var t1 = s.length ? s[s.length - 1].t : Date.now();
  var showBoot = s.length > 1 && oh.bootAt >= t0 - oh.intervalMs;
  [['heapMb', 'opsHeap', 'opsHeapTxt', 'var(--brand)'], ['sessions', 'opsSess', 'opsSessTxt', 'var(--brand-2)'],
   ['notes', 'opsNotes', 'opsNotesTxt', 'var(--info)']].forEach(function (m) {
    var vals = s.map(function (x) { return x[m[0]]; });
    var txt = ctx.$(m[2]);
    if (txt) txt.textContent = vals.length ? 'now ' + vals[vals.length - 1] + ' · max ' + Math.max.apply(null, vals) : '';
    ctx.charts.drawChart(m[1], vals.map(function (v) { return { y: v }; }), m[3]);
    var svg = ctx.$(m[1]);
    if (svg && showBoot && t1 > t0) {
      var x = Math.max(0, Math.min(600, ((oh.bootAt - t0) / (t1 - t0)) * 600));
      svg.insertAdjacentHTML('beforeend', '<line x1="' + x.toFixed(1) + '" y1="0" x2="' + x.toFixed(1) + '" y2="140" ' +
        'style="stroke:var(--warn)" stroke-width="1.5" stroke-dasharray="4 3" vector-effect="non-scaling-stroke"/>');
    }
  });
  var w = ctx.$('opsWindow');
  if (w) {
    var mins = Math.round((t1 - t0) / 60000);
    w.textContent = s.length < 2 ? 'Collecting samples (every ' + Math.round(oh.intervalMs / 1000) + ' s)…'
      : 'Last ' + (mins < 1 ? '<1' : mins) + ' min · ' + s.length + ' samples' +
        (showBoot ? ' · dashed line = process start (restart) ' + ctx.fmt.fmtAgo(oh.bootAt) : '');
  }
}

function renderServer(ctx) {
  var $ = ctx.$, fmt = ctx.fmt, setLive = ctx.setLive;
  var h = ctx.health;
  if (!h || typeof h !== 'object') return;

  var v = h.version ? 'v' + h.version : '';
  var c = typeof h.commit === 'string' && h.commit && h.commit !== 'unknown' ? h.commit.slice(0, 7) : '';
  var up = num(h.uptime) != null ? 'up ' + fmt.fmtUptime(h.uptime) : '';
  setLive('srvVersion', [v, c, up].filter(Boolean).join(' · ') || '—');

  // Heap: used / limit bar (limitMb = V8 heap_size_limit).
  var heap = h.heap || {};
  var used = num(heap.usedMb), limit = num(heap.limitMb), rss = num(heap.rssMb);
  if (used != null) {
    var hp = [used + ' MB used'];
    if (limit != null) hp.push('limit ' + limit + ' MB');
    if (rss != null) hp.push('rss ' + rss + ' MB');
    setLive('srvHeap', hp.join(' · '));
  } else {
    setLive('srvHeap', 'n/a (sign in to see it)');
  }
  var bar = $('srvHeapBar');
  if (bar) {
    if (used != null && limit) {
      var pct = Math.max(0, Math.min(100, (used / limit) * 100));
      var cls = pct >= 85 ? 'seg-hot' : pct >= 60 ? 'seg-warm' : 'seg-cold';
      bar.innerHTML = '<div class="seg ' + cls + '" style="width:' + pct.toFixed(1) + '%"></div>';
      bar.setAttribute('aria-label', 'Heap ' + Math.round(pct) + '% of limit');
    } else {
      bar.innerHTML = '';
    }
  }

  // Sessions: active / maxActive · persisted · timeout.
  var s = h.sessions || {};
  var active = num(s.active) != null ? num(s.active) : num(h.activeSessions);
  var sp = [];
  if (active != null) sp.push(active + (num(s.maxActive) != null ? ' / ' + s.maxActive : '') + ' active');
  if (num(s.persisted) != null) sp.push(s.persisted + ' persisted');
  if (num(s.timeoutMs) != null) sp.push('timeout ' + Math.round(s.timeoutMs / 60000) + ' min');
  setLive('srvSessions', sp.join(' · ') || '—');

  // Last index update (null = none since boot; undefined = older server).
  var li = h.lastIndexUpdate;
  if (li && typeof li === 'object') {
    var ip = [fmt.fmtAgo(li.at)];
    if (num(li.updated) != null) ip.push('+' + li.updated);
    if (num(li.removed) != null) ip.push('−' + li.removed);
    if (num(li.ms) != null) ip.push(li.ms + ' ms');
    if (num(li.collisions)) ip.push(li.collisions + ' collision' + (li.collisions === 1 ? '' : 's'));
    setLive('srvIndex', ip.join(' · '));
  } else if (li === null) {
    setLive('srvIndex', 'none since boot');
  } else {
    setLive('srvIndex', num(h.indexedNotes) != null ? fmt.fmt(h.indexedNotes) + ' notes indexed' : '—');
  }

  // Last exit (crash / signal) recorded by the previous process.
  var le = h.restarts && h.restarts.lastExit;
  var leEl = $('srvLastExit');
  if (leEl) {
    if (le && typeof le === 'object') {
      leEl.textContent = 'Last exit: ' + (le.reason || 'unknown')
        + (le.signal ? ' (' + le.signal + ')' : '')
        + (le.at ? ' · ' + fmt.fmtAgo(le.at) : '')
        + (num(le.heapUsedMb) != null ? ' · heap ' + le.heapUsedMb + ' MB' : '');
      leEl.style.display = '';
    } else {
      leEl.textContent = '';
      leEl.style.display = 'none';
    }
  }
}

/** Threshold classification mirrored from model/derive THRESHOLDS (kept in sync). */
function stateFor(value, key) {
  var T = {
    errorRatePct: { good: 1, warn: 5, dir: 'lower' },
    latencyTailRatio: { good: 2, warn: 3, dir: 'lower' },
  }[key];
  if (!T) return 'ok';
  if (T.dir === 'lower') return value <= T.good ? 'ok' : value <= T.warn ? 'warn' : 'bad';
  return value >= T.good ? 'ok' : value >= T.warn ? 'warn' : 'bad';
}

// ── Band C — Attention feed ──────────────────────────────────────────────────

function renderAttention(el, ctx, d, dv) {
  var fmt = ctx.fmt, esc = ctx.esc;
  var errBox = ctx.$('attnErrors');
  if (errBox) {
    var items = [];
    (d.recentErrors || []).slice(-5).reverse().forEach(function (e) {
      items.push({ ts: e.timestamp, tool: e.tool || 'error', msg: e.message || '' });
    });
    (d.recentAuthFailures || []).slice(-3).reverse().forEach(function (a) {
      items.push({ ts: a.timestamp, tool: 'auth ' + (a.ip || ''), msg: a.reason || 'auth failure' });
    });
    if (!items.length) {
      errBox.innerHTML = emptyHtml('All clear', 'No recent errors or auth failures.');
    } else {
      errBox.innerHTML = items.slice(0, 6).map(function (it) {
        return '<div class="error-item"><span class="e-ts">' + esc(fmt.fmtTime(it.ts)) + '</span>'
          + '<span class="e-tool">' + esc(it.tool) + '</span>'
          + '<span class="e-msg">' + esc(ctx.fmt.truncate(it.msg, 120)) + '</span></div>';
      }).join('') + '<button type="button" class="btn btn--sm btn--ghost" data-cx-click="window.cortex.switchTab(\'logs\')">View in Logs →</button>';
    }
  }

  var sig = ctx.$('attnSignals');
  if (sig) {
    var rows = [];
    var throttled = dv.throttledNow || 0;
    if (throttled > 0) rows.push(signalRow('warn', throttled + ' IP' + (throttled > 1 ? 's' : '') + ' throttled', 'ratelimits', 'Rate Limits'));
    var ld = d.lastDream || {};
    var recs = ((ld.connectionSuggestions || []).length) + ((ld.consolidationGroups || []).length);
    if (recs > 0) rows.push(signalRow('ok', recs + ' AI recommendation' + (recs > 1 ? 's' : ''), 'intelligence', 'Intelligence'));
    var orphans = (ld.orphans || []).length;
    if (orphans > 0) rows.push(signalRow('warn', orphans + ' orphan memor' + (orphans > 1 ? 'ies' : 'y'), 'intelligence', 'Intelligence'));
    if (!rows.length) rows.push(emptyHtml('Nothing pending', 'No recommendations or orphans.'));
    sig.innerHTML = rows.join('');
  }
}

function signalRow(state, label, tab, tabLabel) {
  return '<button type="button" class="pill pill--' + state + '" style="margin:.2rem .2rem .2rem 0"'
    + ' data-cx-click="window.cortex.switchTab(\'' + tab + '\')" aria-label="' + label + ' — open ' + tabLabel + '">'
    + '<span class="dot" aria-hidden="true"></span>' + label + '</button>';
}

function emptyHtml(title, msg) {
  return '<div class="empty">'
    + '<svg class="empty-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 12l2.5 2.5L16 9"/></svg>'
    + '<div class="empty-title">' + title + '</div>'
    + '<div class="empty-msg" style="padding:0">' + msg + '</div></div>';
}

// ── Band D — Operational detail ──────────────────────────────────────────────

function renderDetail(el, ctx, d, dv) {
  var lh = d.latencyHistory || [];
  ctx.charts.drawChart('chartRpm', lh.map(function (e) { return { y: e.requestCount }; }), 'var(--brand)');
  ctx.charts.drawChart('chartLatency', lh.map(function (e) { return { y: e.avgLatencyMs }; }), 'var(--info)');

  var sw = ctx.$('ovSoWhat');
  if (sw) {
    var rpm = d.requestsPerMinute || 0;
    var erp = dv.errorRatePct != null ? dv.errorRatePct : 0;
    var hs = d.healthScore || {};
    sw.innerHTML = '<b>' + rpm + '</b> req/min · error rate <b>' + erp + '%</b>'
      + (hs.grade ? ' · vault <b>' + ctx.esc(String(hs.grade)) + '</b>' : '')
      + ' · ' + (dv.activeSessions || 0) + ' active session' + ((dv.activeSessions || 0) === 1 ? '' : 's');
  }
}

function renderToolTable(el, ctx, tc) {
  var fmt = ctx.fmt, esc = ctx.esc, d = ctx.data || {};
  var entries = [];
  for (var k in tc) { if (Object.prototype.hasOwnProperty.call(tc, k)) entries.push([k, tc[k]]); }
  entries.sort(function (a, b) {
    var va, vb;
    switch (sortCol) {
      case 'name': return sortDir * a[0].localeCompare(b[0]);
      case 'count': va = a[1].count; vb = b[1].count; break;
      case 'avg': va = a[1].avgLatency; vb = b[1].avgLatency; break;
      case 'p95': va = a[1].p95Latency; vb = b[1].p95Latency; break;
      case 'max': va = a[1].maxLatency; vb = b[1].maxLatency; break;
      case 'errors': va = a[1].count ? a[1].errors / a[1].count : 0; vb = b[1].count ? b[1].errors / b[1].count : 0; break;
      case 'last': va = a[1].lastCalled || 0; vb = b[1].lastCalled || 0; break;
      case 'status': va = regRank(regStateOf(ctx, a[0])); vb = regRank(regStateOf(ctx, b[0])); break;
      default: va = a[1].count; vb = b[1].count;
    }
    return sortDir * ((va || 0) - (vb || 0));
  });
  var tbody = ctx.$('toolTableBody');
  if (!tbody) return;
  if (!entries.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-msg" style="text-align:center">No tool calls recorded</td></tr>';
    return;
  }
  // Fold the tools nobody has called for a month.
  var cutoff = Date.now() - IDLE_MS;
  var idle = entries.filter(function (e) { return (e[1].lastCalled || 0) < cutoff; });
  var more = ctx.$('toolTableMore');
  if (more) {
    more.style.display = idle.length ? '' : 'none';
    more.textContent = (showIdle ? 'Hide ' : 'Show ') + idle.length + ' tool' + (idle.length > 1 ? 's' : '') + ' not called for 30 days';
    more.setAttribute('aria-expanded', showIdle ? 'true' : 'false');
  }
  if (!showIdle) entries = entries.filter(function (e) { return idle.indexOf(e) < 0; });
  // Max avg-latency across tools → relative bar width.
  var maxAvg = 1;
  entries.forEach(function (e) { if (e[1].avgLatency > maxAvg) maxAvg = e[1].avgLatency; });

  tbody.innerHTML = entries.map(function (e) {
    var name = e[0], m = e[1];
    var errRate = m.count ? (m.errors / m.count) * 100 : 0;
    var errState = errRate === 0 ? 'var(--ok)' : errRate <= 5 ? 'var(--warn)' : 'var(--err)';
    var barW = Math.max(2, (m.avgLatency / maxAvg) * 56);
    var reg = regOf(ctx, name);
    var expanded = expandedTools[name] === true;
    var mainRow = '<tr class="tool-row" data-tool="' + esc(name) + '" tabindex="0" role="button"'
      + ' aria-expanded="' + (expanded ? 'true' : 'false') + '" style="cursor:pointer"'
      + ' title="' + esc(regTitle(reg)) + '">'
      + '<td><span class="tool-caret" aria-hidden="true">' + (expanded ? '▾' : '▸') + '</span> ' + esc(name) + '</td>'
      + '<td class="num">' + fmt.fmt(m.count) + '</td>'
      + '<td class="num ' + fmt.latClass(m.avgLatency) + '">'
        + '<span class="cell-bar" style="width:' + barW.toFixed(0) + 'px"></span> ' + fmt.fmtMs(m.avgLatency) + '</td>'
      + '<td class="num ' + fmt.latClass(m.p95Latency) + '">' + fmt.fmtMs(m.p95Latency) + '</td>'
      + '<td class="num ' + fmt.latClass(m.maxLatency) + '">' + fmt.fmtMs(m.maxLatency) + '</td>'
      + '<td class="num"><span class="cell-dot" style="background:' + errState + '"></span>' + errRate.toFixed(errRate < 10 ? 1 : 0) + '%</td>'
      + '<td>' + fmt.fmtAgo(m.lastCalled) + '</td>'
      + '<td>' + regPillHtml(reg) + '</td>'
      + '</tr>';
    var detailRow = expanded
      ? '<tr class="tool-detail-row"><td colspan="8">' + toolDetailHtml(ctx, d, name, reg) + '</td></tr>'
      : '';
    return mainRow + detailRow;
  }).join('');

  // Delegate expand/collapse once per render (idempotent: replaces prior body).
  tbody.querySelectorAll('tr.tool-row').forEach(function (row) {
    function toggle() {
      var name = row.getAttribute('data-tool');
      if (!name) return;
      expandedTools[name] = !expandedTools[name];
      if (ctx.data && ctx.data.toolCalls) renderToolTable(el, ctx, ctx.data.toolCalls);
    }
    row.addEventListener('click', toggle);
    row.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(); }
    });
  });
}

// ── Per-tool regression signal (from ctx.data.derived.toolRegressions) ────────

// Which tool rows are currently expanded (persists across SSE re-renders).
var expandedTools = {};

function regOf(ctx, name) {
  var dv = (ctx.data && ctx.data.derived) || {};
  var regs = dv.toolRegressions || {};
  return regs[name] || null;
}

function regStateOf(ctx, name) {
  var r = regOf(ctx, name);
  return (r && r.state) || 'ok';
}

function regRank(state) {
  return state === 'bad' ? 2 : state === 'warn' ? 1 : 0;
}

function regLabel(reg) {
  if (!reg) return 'ok';
  if (reg.state === 'bad') return 'regressed';
  if (reg.state === 'warn') return 'watch';
  return 'ok';
}

function regTitle(reg) {
  if (!reg) return 'No baseline yet';
  var parts = [];
  if (reg.baselineP95 > 0) parts.push('p95 ' + Math.round(reg.p95) + 'ms vs baseline ' + Math.round(reg.baselineP95) + 'ms (' + reg.ratio + 'x)');
  else parts.push('p95 ' + Math.round(reg.p95) + 'ms · no baseline');
  if (reg.samples != null) parts.push('last ' + reg.samples + ' call' + (reg.samples === 1 ? '' : 's'));
  if (reg.tailRatio) parts.push('all-time max ' + reg.tailRatio + 'x p95');
  return parts.join(' · ');
}

function regPillHtml(reg) {
  var state = (reg && reg.state) || 'ok';
  return '<span class="pill pill--' + state + '"><span class="dot" aria-hidden="true"></span>' + regLabel(reg) + '</span>';
}

/** Recent failing calls + errors for one tool, from existing SSE buffers. */
function toolDetailHtml(ctx, d, name, reg) {
  var esc = ctx.esc, fmt = ctx.fmt;
  var lines = [];
  lines.push('<div class="tool-detail-head">' + esc(name) + ' — ' + esc(regTitle(reg)) + '</div>');

  // Recent failing calls for this tool (recentToolCalls carries per-call detail).
  var fails = (d.recentToolCalls || []).filter(function (c) {
    return c && c.tool === name && c.status === 'error';
  }).slice(-6).reverse();
  // Fall back to recentErrors (which always carry a message) for this tool.
  var errs = (d.recentErrors || []).filter(function (e) { return e && e.tool === name; }).slice(-6).reverse();

  if (!fails.length && !errs.length) {
    lines.push('<div class="empty-msg" style="padding:.35rem 0">No recent failing calls recorded.</div>');
  } else {
    var seen = {};
    var items = [];
    fails.forEach(function (c) {
      var key = c.timestamp + ':' + (c.detail || '');
      if (seen[key]) return; seen[key] = true;
      items.push({ ts: c.timestamp, dur: c.durationMs, msg: c.detail || 'error' });
    });
    errs.forEach(function (e) {
      var key = e.timestamp + ':' + (e.message || '');
      if (seen[key]) return; seen[key] = true;
      items.push({ ts: e.timestamp, dur: null, msg: e.message || 'error' });
    });
    items.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
    lines.push(items.slice(0, 6).map(function (it) {
      return '<div class="error-item"><span class="e-ts">' + esc(fmt.fmtTime(it.ts)) + '</span>'
        + (it.dur != null ? '<span class="e-tool">' + esc(fmt.fmtMs(it.dur)) + '</span>' : '')
        + '<span class="e-msg">' + esc(fmt.truncate(it.msg, 160)) + '</span></div>';
    }).join(''));
  }
  return lines.join('');
}
