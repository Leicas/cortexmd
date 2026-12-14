// graph.js — Graph tab client module (ES module, no build).
//
// Draws the vault link graph hubs-first: /dashboard/api/graph returns the N
// most-connected notes (one fetch, guarded by `graphLoaded`), the force sim
// from ../lib/graph-sim.js lays them out. The rest of the vault stays one
// step away:
//   - the search box is a combobox over EVERY note (/dashboard/api/graph/search),
//     drawn or not — picking a hidden one pulls it in with its neighbours
//     (/dashboard/api/graph/neighborhood) and glides the view onto it;
//   - double-click (or the side-panel button) expands a node's hidden neighbours;
//   - [[wikilinks]] in the side panel resolve against the whole vault too.
// Graph data is NOT in the SSE payload (too large), so refresh() is a no-op.
// See ARCHITECTURE.md §3/§4 and the Agents tab for the one-shot-fetch precedent.

import { ForceGraph } from '../lib/graph-sim.js';

/** @typedef {import('../core.js').Ctx} Ctx */

var REVEAL_NEIGHBORS = 60;    // neighbours pulled in with a search hit
var EXPAND_NEIGHBORS = 1000;  // neighbours pulled in by an explicit expand

var fg = null;
var graphLoaded = false;
var labelIndex = {};     // lower-cased basename -> id (first wins), drawn nodes only
var totals = null;       // { total, linked, orphans, edges, withOrphans }
var currentNote = null;  // id of the note in the side panel
var noteSeq = 0;

// Search combobox state.
var hits = [], hitsFor = null, activeHit = -1, searchSeq = 0, searchTimer = null;

export default {
  id: 'graph',

  init(el, ctx) {
    if (!graphLoaded) load(el, ctx);

    var fit = el.querySelector('#graphFit');
    if (fit && !fit.dataset.listener) {
      fit.addEventListener('click', function () { if (fg) fg.zoomToFit(); });
      fit.dataset.listener = '1';
    }
    var reheat = el.querySelector('#graphReheat');
    if (reheat && !reheat.dataset.listener) {
      reheat.addEventListener('click', function () { if (fg) fg.reheat(0.7); });
      reheat.dataset.listener = '1';
    }
    var limit = el.querySelector('#graphLimit');
    if (limit && !limit.dataset.listener) {
      limit.addEventListener('change', function () { graphLoaded = false; load(el, ctx); });
      limit.dataset.listener = '1';
    }
    var search = el.querySelector('#graphSearch');
    if (search && !search.dataset.listener) {
      wireSearch(el, ctx, search);
      search.dataset.listener = '1';
    }
  },

  // Graph data is fetched once (not in SSE); nothing to do per tick.
  refresh() {},
};

function load(el, ctx) {
  var limitEl = el.querySelector('#graphLimit');
  var choice = limitEl ? limitEl.value : '800';
  var withOrphans = choice === 'orphans';
  var url = '/dashboard/api/graph?limit=' + encodeURIComponent(withOrphans ? '0' : choice)
    + (withOrphans ? '&orphans=1' : '');
  var loading = el.querySelector('#graphLoading');
  if (loading) { loading.style.display = ''; loading.textContent = 'Loading graph…'; }

  ctx.fetchJson(url)
    .then(function (data) {
      var nodes = data.nodes || [];
      labelIndex = {};
      indexNodes(nodes);
      totals = {
        total: data.totalNodes, edges: data.totalEdges, withOrphans: withOrphans,
        linked: data.linkedNodes == null ? data.totalNodes : data.linkedNodes,
        orphans: data.orphanNodes || 0,
      };

      var canvas = el.querySelector('#graphCanvas');
      if (!canvas) return;
      if (!fg) {
        fg = ForceGraph(canvas, { nodes: nodes, edges: data.edges });
        fg.onNodeClick(function (node) { loadNote(el, ctx, node.id); });
        fg.onNodeDblClick(function (node) { expand(el, ctx, node.id); });
      } else {
        fg.setData({ nodes: nodes, edges: data.edges });
      }
      graphLoaded = true;
      if (loading) loading.style.display = 'none';
      renderStat(el);
      renderNoteActions(el, ctx);
    })
    .catch(function () {
      if (loading) loading.textContent = 'Failed to load graph.';
    });
}

function indexNodes(nodes) {
  for (var i = 0; i < nodes.length; i++) {
    var key = String(nodes[i].label || '').toLowerCase();
    if (labelIndex[key] == null) labelIndex[key] = nodes[i].id;
  }
}

function fmt(n) { return Number(n || 0).toLocaleString(); }

function renderStat(el) {
  var stat = el.querySelector('#graphStat');
  if (stat && totals && fg) {
    var shown = fg.count();
    var pool = totals.withOrphans ? totals.total : totals.linked;
    var text = shown < pool
      ? (fmt(shown) + ' of ' + fmt(pool) + (totals.withOrphans ? '' : ' linked') + ' notes drawn, hubs first')
      : (fmt(shown) + (totals.withOrphans ? '' : ' linked') + ' notes');
    text += ' · ' + fmt(totals.edges) + ' links';
    if (!totals.withOrphans && totals.orphans) text += ' · ' + fmt(totals.orphans) + ' unlinked not drawn';
    stat.textContent = text + ' · search finds them all';
  }
  renderLegend(el);
}

function renderLegend(el) {
  var box = el.querySelector('#graphLegend');
  if (!box || !fg) return;
  box.textContent = '';
  fg.legend().slice(0, 8).forEach(function (g) {
    var item = document.createElement('span');
    item.className = 'graph-legend-item';
    var dot = document.createElement('i');
    dot.style.background = g.color;
    item.appendChild(dot);
    item.appendChild(document.createTextNode(g.group + ' ' + fmt(g.count)));
    box.appendChild(item);
  });
}

// ── Reveal / expand: bring notes that are not drawn onto the canvas ──────────

/** Merge a note and up to `limit` of its neighbours into the canvas. */
function pull(el, ctx, id, limit) {
  return ctx.fetchJson('/dashboard/api/graph/neighborhood?id=' + encodeURIComponent(id) + '&limit=' + limit)
    .then(function (hood) {
      if (!fg || !hood || !hood.nodes) return false;
      fg.addData(hood, id);
      indexNodes(hood.nodes);
      renderStat(el);
      return true;
    });
}

/** Show a note wherever it is: focus it if drawn, else pull it in first. */
function reveal(el, ctx, id) {
  if (!fg) return Promise.resolve(false);
  if (fg.has(id)) {
    fg.focus(id);
    loadNote(el, ctx, id);
    return Promise.resolve(true);
  }
  setBusy(el, 'Adding note to the graph…');
  return pull(el, ctx, id, REVEAL_NEIGHBORS)
    .then(function (ok) {
      setBusy(el, null);
      if (ok && fg.focus(id)) loadNote(el, ctx, id);
      return ok;
    })
    .catch(function () { setBusy(el, 'Could not add that note.'); return false; });
}

/** Pull in the neighbours of a drawn node that are not on the canvas yet. */
function expand(el, ctx, id) {
  if (!fg) return Promise.resolve(false);
  var node = fg.node(id);
  if (node && node.hidden === 0) { fg.focus(id); return Promise.resolve(true); }
  setBusy(el, 'Loading neighbours…');
  return pull(el, ctx, id, EXPAND_NEIGHBORS)
    .then(function (ok) {
      setBusy(el, null);
      if (ok) fg.focus(id);
      renderNoteActions(el, ctx);
      return ok;
    })
    .catch(function () { setBusy(el, 'Could not load neighbours.'); return false; });
}

function setBusy(el, text) {
  var loading = el.querySelector('#graphLoading');
  if (!loading) return;
  loading.classList.toggle('graph-loading--toast', !!text);
  loading.textContent = text || '';
  loading.style.display = text ? '' : 'none';
}

// ── Search combobox (whole vault, server-side) ──────────────────────────────

function wireSearch(el, ctx, input) {
  var list = el.querySelector('#graphSearchList');

  input.addEventListener('input', function () {
    window.clearTimeout(searchTimer);
    var q = input.value.trim();
    if (!q) { closeList(input, list); hits = []; hitsFor = null; return; }
    searchTimer = window.setTimeout(function () { runSearch(el, ctx, input, list, q); }, 140);
  });

  input.addEventListener('keydown', function (ev) {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      if (!hits.length) return;
      ev.preventDefault();
      if (list.hidden) { openList(input, list); }
      var step = ev.key === 'ArrowDown' ? 1 : -1;
      setActive(input, list, (activeHit + step + hits.length) % hits.length);
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      var q = input.value.trim();
      if (!q) return;
      window.clearTimeout(searchTimer);
      if (hitsFor === q && hits.length) {
        choose(el, ctx, input, list, hits[Math.max(activeHit, 0)]);
      } else {
        runSearch(el, ctx, input, list, q).then(function (found) {
          if (found && found.length) choose(el, ctx, input, list, found[0]);
        });
      }
    } else if (ev.key === 'Escape') {
      if (!list.hidden) { ev.preventDefault(); closeList(input, list); }
    }
  });

  input.addEventListener('focus', function () {
    if (hits.length && hitsFor === input.value.trim()) openList(input, list);
  });
  input.addEventListener('blur', function () {
    window.setTimeout(function () { closeList(input, list); }, 150);
  });

  // mousedown (not click) so the choice lands before the input blurs.
  list.addEventListener('mousedown', function (ev) {
    var li = ev.target && ev.target.closest ? ev.target.closest('li[data-i]') : null;
    if (!li) return;
    ev.preventDefault();
    choose(el, ctx, input, list, hits[Number(li.getAttribute('data-i'))]);
  });
}

function runSearch(el, ctx, input, list, q) {
  var seq = ++searchSeq;
  return ctx.fetchJson('/dashboard/api/graph/search?limit=12&q=' + encodeURIComponent(q))
    .then(function (data) {
      if (seq !== searchSeq) return null; // a newer query superseded this one
      hits = (data && data.results) || [];
      hitsFor = q;
      activeHit = hits.length ? 0 : -1;
      renderHits(ctx, input, list, q);
      return hits;
    })
    .catch(function () { return null; });
}

function renderHits(ctx, input, list, q) {
  var esc = ctx.esc;
  if (!hits.length) {
    list.innerHTML = '<li class="gs-empty" role="presentation">No note matches “' + esc(q) + '”</li>';
  } else {
    list.innerHTML = hits.map(function (h, i) {
      var dir = h.id.split('/').slice(0, -1).join('/');
      var drawn = fg && fg.has(h.id);
      return '<li role="option" id="graphOpt' + i + '" data-i="' + i + '" aria-selected="' + (i === activeHit) + '">'
        + '<span class="gs-main"><span class="gs-label">' + esc(h.label) + '</span>'
        + '<span class="gs-path">' + esc(dir || h.group) + '</span></span>'
        + '<span class="gs-meta">' + fmt(h.deg) + (h.deg === 1 ? ' link' : ' links') + '</span>'
        + (drawn ? '' : '<span class="badge badge--muted" title="Not on the canvas yet — picking it adds it with its neighbours">not drawn</span>')
        + '</li>';
    }).join('');
  }
  openList(input, list);
  setActive(input, list, activeHit);
}

function setActive(input, list, i) {
  activeHit = i;
  var items = list.querySelectorAll('li[data-i]');
  for (var k = 0; k < items.length; k++) items[k].setAttribute('aria-selected', String(k === i));
  if (i >= 0 && items[i]) {
    input.setAttribute('aria-activedescendant', items[i].id);
    if (items[i].scrollIntoView) items[i].scrollIntoView({ block: 'nearest' });
  } else {
    input.removeAttribute('aria-activedescendant');
  }
}

function openList(input, list) {
  list.hidden = false;
  input.setAttribute('aria-expanded', 'true');
}

function closeList(input, list) {
  list.hidden = true;
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
}

function choose(el, ctx, input, list, hit) {
  if (!hit) return;
  closeList(input, list);
  reveal(el, ctx, hit.id);
}

// ── Note side panel ─────────────────────────────────────────────────────────

function resolveLink(target) {
  // [[path]] may be a full vault path (matches a node id) or a bare name
  // (matches a node basename). Strip any |alias and #heading. Drawn nodes
  // only — resolveAnywhere() covers the rest of the vault.
  var t = String(target).split('|')[0].split('#')[0].trim();
  if (!fg) return null;
  if (fg.has(t)) return t;
  if (fg.has(t + '.md')) return t + '.md';
  var base = t.replace(/\.md$/, '').split('/').pop().toLowerCase();
  if (labelIndex[base] != null) return labelIndex[base];
  return null;
}

/** Resolve a wikilink against the whole vault; resolves to an id or null. */
function resolveAnywhere(ctx, target) {
  var t = String(target).split('|')[0].split('#')[0].trim().replace(/\.md$/, '');
  if (!t) return Promise.resolve(null);
  var base = t.split('/').pop().toLowerCase();
  return ctx.fetchJson('/dashboard/api/graph/search?limit=8&q=' + encodeURIComponent(t))
    .then(function (data) {
      var results = (data && data.results) || [];
      for (var i = 0; i < results.length; i++) {
        if (results[i].id === t + '.md' || results[i].id === t) return results[i].id;
      }
      for (var j = 0; j < results.length; j++) {
        if (String(results[j].label).toLowerCase() === base) return results[j].id;
      }
      return null;
    })
    .catch(function () { return null; });
}

function loadNote(el, ctx, id) {
  var panel = el.querySelector('#graphNotePanel');
  if (!panel) return;
  var seq = ++noteSeq;
  currentNote = id;
  panel.innerHTML = '<div class="skel skel--line" aria-hidden="true"></div>'
    + '<div class="skel skel--line" aria-hidden="true"></div>'
    + '<div class="skel skel--line" aria-hidden="true"></div>';
  ctx.fetchJson('/dashboard/api/note?path=' + encodeURIComponent(id))
    .then(function (note) { if (seq === noteSeq) renderNote(el, ctx, note); })
    .catch(function () {
      if (seq === noteSeq) panel.innerHTML = '<div class="state-error" role="alert">Failed to load note.</div>';
    });
}

/** Link counts + the "show hidden neighbours" button for the open note. */
function renderNoteActions(el, ctx) {
  var box = el.querySelector('#graphNoteActions');
  if (!box) return;
  var node = fg && currentNote ? fg.node(currentNote) : null;
  box.textContent = '';
  if (!node) return;
  var info = document.createElement('span');
  info.className = 'card-sub';
  var nb = node.nb < 0 ? node.shown : node.nb;
  info.textContent = fmt(nb) + (nb === 1 ? ' linked note' : ' linked notes')
    + (node.hidden > 0 ? ' · ' + fmt(node.shown) + ' drawn' : '');
  box.appendChild(info);
  if (node.hidden > 0) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn--sm';
    btn.textContent = 'Show ' + fmt(node.hidden) + ' hidden';
    btn.addEventListener('click', function () { btn.disabled = true; expand(el, ctx, node.id); });
    box.appendChild(btn);
  }
}

function renderNote(el, ctx, note) {
  var panel = el.querySelector('#graphNotePanel');
  if (!panel) return;
  var esc = ctx.esc, escAttr = ctx.escAttr;
  var fm = note.frontmatter || {};

  var chips = [];
  if (fm.category) chips.push('<span class="badge badge--muted">' + esc(String(fm.category)) + '</span>');
  if (fm.temperature) chips.push('<span class="badge badge--info">' + esc(String(fm.temperature)) + '</span>');
  var tags = Array.isArray(fm.tags) ? fm.tags : [];
  tags.forEach(function (tg) { chips.push('<span class="badge badge--muted">' + esc(String(tg)) + '</span>'); });

  var body = stripFrontmatter(note.content || '');
  var rendered = renderMarkdownLite(body, esc, escAttr);

  panel.innerHTML =
    '<div class="graph-note-head">'
      + '<div class="graph-note-title">' + esc(note.title || note.path) + '</div>'
      + '<div class="card-sub mono">' + esc(note.path) + '</div>'
      + (chips.length ? '<div class="graph-note-chips">' + chips.join(' ') + '</div>' : '')
      + '<div id="graphNoteActions" class="graph-note-actions"></div>'
    + '</div>'
    + '<div class="graph-note-body">' + rendered + '</div>';
  renderNoteActions(el, ctx);

  // Wire [[wikilink]] clicks: focus the target, pulling it onto the canvas
  // first when it is not drawn.
  var links = panel.querySelectorAll('[data-wikilink]');
  for (var i = 0; i < links.length; i++) {
    (function (a) {
      a.addEventListener('click', function (ev) {
        ev.preventDefault();
        var raw = a.getAttribute('data-wikilink');
        var local = resolveLink(raw);
        if (local) { reveal(el, ctx, local); return; }
        resolveAnywhere(ctx, raw).then(function (id) {
          if (id) { reveal(el, ctx, id); return; }
          a.classList.add('md-link--missing');
          a.title = 'No note with that name in the vault';
        });
      });
    })(links[i]);
  }
}

function stripFrontmatter(content) {
  return content.replace(/^---[\s\S]*?---\s*/, '');
}

/**
 * Minimal, dependency-free markdown: escape everything, then re-introduce
 * headings, [[wikilinks]] as clickable spans, and `code` spans. Intentionally
 * not a full parser — no remote markdown dep (ARCHITECTURE.md §7).
 */
function renderMarkdownLite(md, esc, escAttr) {
  var lines = md.split('\n');
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      out.push('<div class="md-h md-h' + h[1].length + '">' + inline(h[2], esc, escAttr) + '</div>');
    } else if (line.trim() === '') {
      out.push('<div class="md-sp"></div>');
    } else {
      out.push('<div class="md-p">' + inline(line, esc, escAttr) + '</div>');
    }
  }
  return out.join('');
}

function inline(text, esc, escAttr) {
  // Tokenize [[wikilinks]] before escaping so we can wrap them.
  var parts = [];
  var re = /\[\[([^\]]+)\]\]/g;
  var last = 0, m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(escCode(text.slice(last, m.index), esc));
    var raw = m[1];
    var disp = raw.split('|')[1] || raw.split('|')[0];
    disp = disp.split('#')[0];
    var base = disp.replace(/\.md$/, '').split('/').pop();
    parts.push('<a href="#" class="md-link" data-wikilink="' + escAttr(raw) + '">' + esc(base) + '</a>');
    last = re.lastIndex;
  }
  if (last < text.length) parts.push(escCode(text.slice(last), esc));
  return parts.join('');
}

function escCode(text, esc) {
  // Render `inline code` spans; escape the rest.
  return text.replace(/`([^`]+)`|([^`]+)/g, function (_all, code, plain) {
    if (code != null) return '<code>' + esc(code) + '</code>';
    return esc(plain);
  });
}
