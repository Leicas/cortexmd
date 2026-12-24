/**
 * Overview tab — server-rendered HTML fragment for #tab-overview.
 *
 * FLAGSHIP REFERENCE IMPLEMENTATION (REVAMP.md §5 TAB 1). The executive summary:
 *   Band A — System Status strip (cross-tab roll-up of "is everything up?")
 *   Band B — KPI scorecards (the 8 headline numbers; each deep-links to detail)
 *   Band B″ — Context: what the tool list and the replies cost clients in tokens
 *   Band C — Attention feed (only actionable/anomalous items)
 *   Band D — Operational detail (the legacy charts + Tool Usage table, demoted)
 *
 * All dynamic values are filled by `assets/tabs/overview.js` over SSE. Every id
 * the legacy client wrote (`mcpRequests`, `rpm`, `requestBreakdown`,
 * `activeSessions`, `indexedNotes`, `errorRate`, `errorPct`, `chartRpm`,
 * `chartLatency`, `toolTableBody`) is preserved. Built from the shared
 * components in views/components.ts so the tile vocabulary stays consistent.
 */
import { kpi, statusPill } from '../components.js';

export function renderOverviewTab(): string {
  // ── Band A — System Status strip ──────────────────────────────────────────
  const statusStrip = `
  <div class="grid">
    <div class="col-12 card card--pad-sm" style="display:flex;gap:.5rem;flex-wrap:wrap;align-items:center">
      <span class="card-label" style="margin:0 .5rem 0 0">System Status</span>
      <button type="button" class="pill pill--muted" id="stMcp" data-cx-click="window.cortex.switchTab('logs')" aria-label="MCP / SSE status">
        <span class="dot" aria-hidden="true"></span>MCP / SSE</button>
      <button type="button" class="pill pill--muted" id="stLlm" data-cx-click="window.cortex.switchTab('intelligence')" aria-label="Local LLM status">
        <span class="dot" aria-hidden="true"></span>Local LLM</button>
      <button type="button" class="pill pill--muted" id="stEmb" data-cx-click="window.cortex.switchTab('vault')" aria-label="Embeddings status">
        <span class="dot" aria-hidden="true"></span>Embeddings</button>
      <button type="button" class="pill pill--muted" id="stIndex" data-cx-click="window.cortex.switchTab('vault')" aria-label="Search index status">
        <span class="dot" aria-hidden="true"></span>Search Index</button>
      <button type="button" class="pill pill--muted" id="stVault" data-cx-click="window.cortex.switchTab('intelligence')" aria-label="Vault health status">
        <span class="dot" aria-hidden="true"></span>Vault Health</button>
    </div>
  </div>`;

  // ── Band B — KPI scorecards (two rows of four col-3 tiles) ────────────────
  const kpiRow1 = `
  <div class="grid">
    <div class="col-3">${kpi({
      label: 'MCP Requests', valueId: 'mcpRequests', value: '0',
      subId: 'requestBreakdown', deltaId: 'mcpDelta', sparkId: 'kpiRpmSpark',
      linkTab: 'logs',
    })}</div>
    <div class="col-3">${kpi({
      label: 'Error Rate', valueId: 'errorRate', value: '0%',
      subId: 'errorPct', pillId: 'errorPill', linkTab: 'logs',
    })}</div>
    <div class="col-3">${kpi({
      label: 'Latency Health', valueId: 'latencyVal', value: '0 ms',
      subId: 'latencyTail', pillId: 'latencyPill', sparkId: 'kpiLatSpark',
    })}</div>
    <div class="col-3">${kpi({
      label: 'Vault Health', valueId: 'vaultHealthVal', value: '—',
      subId: 'vaultHealthSub', pillId: 'vaultHealthPill', sparkId: 'kpiHealthSpark',
      linkTab: 'intelligence',
    })}</div>
  </div>`;

  const kpiRow2 = `
  <div class="grid">
    <div class="col-3">${kpi({
      label: 'Active Sessions', valueId: 'activeSessions', value: '0',
      subId: 'sessionsSub', linkTab: 'sessions',
    })}</div>
    <div class="col-3">${kpi({
      label: 'Memory Temperature', valueId: 'memTempVal', value: '—',
      subId: 'memTempSub', linkTab: 'vault',
      body: `<div class="stacked-bar stacked-bar--sm" id="memTempBar" role="img" aria-label="Memory temperature distribution"></div>`,
    })}</div>
    <div class="col-3">${kpi({
      label: 'Code-Nav Savings', valueId: 'savingsVal', value: '0',
      subId: 'savingsSub', sparkId: 'kpiSavingsSpark', linkTab: 'code',
    })}</div>
    <div class="col-3">${kpi({
      label: 'Indexed Notes', valueId: 'indexedNotes', value: '0',
      subId: 'notesSub', linkTab: 'vault',
    })}</div>
  </div>`;

  // ── Band B′ — Server card ─────────────────────────────────────────────────
  // Filled from GET /health (polled client-side by core.js, no auth). Reads the
  // I-1 shape (heap / sessions / lastIndexUpdate / restarts) and degrades to
  // the legacy shape (version, commit, uptime, activeSessions, indexedNotes).
  const serverCard = `
  <div class="grid">
    <div class="col-12 card" id="serverCard">
      <div class="section-head">
        <div class="section-title" style="margin:0">Server</div>
        <span class="card-sub" id="srvVersion" style="margin:0">—</span>
      </div>
      <div class="grid" style="margin-top:.5rem">
        <div class="col-4">
          <div class="card-label">Heap</div>
          <div class="card-sub" id="srvHeap" style="margin:0 0 .3rem">—</div>
          <div class="stacked-bar stacked-bar--sm" id="srvHeapBar" role="img" aria-label="Heap used vs limit"></div>
        </div>
        <div class="col-4">
          <div class="card-label">Sessions</div>
          <div class="card-sub" id="srvSessions" style="margin:0">—</div>
        </div>
        <div class="col-4">
          <div class="card-label">Last index update</div>
          <div class="card-sub" id="srvIndex" style="margin:0">—</div>
        </div>
      </div>
      <div class="card-sub" id="srvLastExit" style="margin-top:.5rem;display:none"></div>
      <div class="grid ops-sparks" style="margin:.75rem 0 0">
        <div class="col-4"><div class="card-label">Heap MB <span class="card-label-aux mono" id="opsHeapTxt"></span></div>
          <div class="chart-wrap chart-wrap--sm"><svg id="opsHeap" data-label="Heap used (MB)" viewBox="0 0 600 140" preserveAspectRatio="none"></svg></div></div>
        <div class="col-4"><div class="card-label">Active sessions <span class="card-label-aux mono" id="opsSessTxt"></span></div>
          <div class="chart-wrap chart-wrap--sm"><svg id="opsSess" data-label="Active sessions" viewBox="0 0 600 140" preserveAspectRatio="none"></svg></div></div>
        <div class="col-4"><div class="card-label">Indexed notes <span class="card-label-aux mono" id="opsNotesTxt"></span></div>
          <div class="chart-wrap chart-wrap--sm"><svg id="opsNotes" data-label="Indexed notes" viewBox="0 0 600 140" preserveAspectRatio="none"></svg></div></div>
      </div>
      <div class="card-sub" id="opsWindow" style="margin-top:.35rem"></div>
    </div>
  </div>`;

  // ── Band B″ — Context ─────────────────────────────────────────────────────
  // payload.context (model/context.ts): null, hence hidden, until a first MCP
  // session has registered the tools.
  const contextCard = `
  <div class="grid" id="ctxBand" style="display:none">
    <div class="col-12 card">
      <div class="section-head">
        <div class="section-title" style="margin:0">Context cost</div>
        <span class="card-sub" id="ctxWindow" style="margin:0"></span>
      </div>
      <div class="grid" style="margin:.5rem 0 0">
        <div class="col-4">
          <div class="card-label">Tool list, per session</div>
          <div class="card-value card-value--xl" id="ctxManifest">—</div>
          <div class="card-sub" id="ctxManifestSub"></div>
          <div class="stacked-bar stacked-bar--sm" id="ctxManifestBar" style="margin-top:.5rem" role="img" aria-label="Listed tools vs all registered tools"></div>
          <div id="ctxChanges" style="margin-top:.75rem"></div>
        </div>
        <div class="col-8">
          <div class="card-label">Tokens returned by tool <span class="card-label-aux">total · per call</span></div>
          <div id="ctxReplies" style="margin-top:.4rem"></div>
        </div>
      </div>
      <details id="ctxNever" style="margin-top:.75rem">
        <summary class="card-sub" id="ctxNeverHead" style="cursor:pointer;margin:0"></summary>
        <div class="card-sub mono" id="ctxNeverList" style="margin:.4rem 0 0;line-height:1.7"></div>
      </details>
    </div>
  </div>`;

  // ── Band C — Attention feed (col-8 / col-4 split) ─────────────────────────
  const attention = `
  <div class="grid">
    <div class="col-8 card">
      <div class="section-head">
        <div class="section-title" style="margin:0">Needs attention</div>
        ${statusPill('live', 'muted', { dot: false })}
      </div>
      <div id="attnErrors"></div>
    </div>
    <div class="col-4 card">
      <div class="section-title">Signals</div>
      <div id="attnSignals"></div>
    </div>
  </div>`;

  // ── Band D — Operational detail (legacy ids preserved verbatim) ───────────
  // NOTE: the former `#ovSoWhat` summary strip was removed — it duplicated the
  // KPI scorecards directly above it (rpm / error rate / vault grade / sessions).
  const detail = `
  <div class="grid">
    <div class="col-6 card">
      <div class="section-title">Requests / min</div>
      <div class="chart-wrap"><svg id="chartRpm" viewBox="0 0 600 140" preserveAspectRatio="none" role="img" aria-label="Chart (no data yet)" data-auto-label></svg></div>
    </div>
    <div class="col-6 card">
      <div class="section-title">Avg Latency (ms)</div>
      <div class="chart-wrap"><svg id="chartLatency" viewBox="0 0 600 140" preserveAspectRatio="none" role="img" aria-label="Chart (no data yet)" data-auto-label></svg></div>
    </div>
  </div>

  <div class="grid">
    <div class="col-12 card">
      <div class="section-title">Tool Usage</div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th data-col="name">Tool <span class="sort-arrow"></span></th>
              <th data-col="count" class="num">Calls <span class="sort-arrow"></span></th>
              <th data-col="avg" class="num">Avg Latency <span class="sort-arrow"></span></th>
              <th data-col="p95" class="num">P95 Latency <span class="sort-arrow"></span></th>
              <th data-col="max" class="num">Max Latency <span class="sort-arrow"></span></th>
              <th data-col="errors" class="num">Err Rate <span class="sort-arrow"></span></th>
              <th data-col="last">Last Called <span class="sort-arrow"></span></th>
              <th data-col="status">Status <span class="sort-arrow"></span></th>
            </tr>
          </thead>
          <tbody id="toolTableBody"></tbody>
        </table>
      </div>
      <button type="button" class="btn btn--sm btn--ghost" id="toolTableMore" style="display:none;margin-top:.5rem"></button>
    </div>
  </div>`;

  return statusStrip + kpiRow1 + kpiRow2 + contextCard + attention + serverCard + detail;
}
