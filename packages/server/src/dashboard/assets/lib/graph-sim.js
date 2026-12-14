// graph-sim.js — dependency-free force-directed graph on <canvas> (ES module,
// no build). A Fruchterman-Reingold spring-electrical layout with pan/zoom,
// node drag, hit-testing, click selection and animated focus.
//
// Scales to a whole vault (10k+ notes): repulsion uses a Barnes-Hut quadtree
// (O(n log n) per tick) above SMALL_N nodes, links are stroked as one path,
// off-screen nodes are culled and labels are budgeted. Nodes can be merged
// into a running layout (addData) so a note that is not drawn yet can be
// pulled in next to its neighbours. No deps; matches the no-bundler house
// style. See ARCHITECTURE.md §7.
//
//   var fg = ForceGraph(canvas, { nodes, edges });
//   fg.onNodeClick(function (node) { ... });   fg.onNodeDblClick(...);
//   fg.setData({ nodes, edges });   fg.addData({ nodes, edges }, anchorId);
//   fg.focus(id);   fg.zoomToFit();   fg.highlight(id);   fg.destroy();
//
// `edges` entries are either { source, target } ids or [i, j] index pairs into
// the `nodes` array of the same call. A node's `nb` is its neighbour count in
// the whole vault; `hidden` = nb − neighbours actually drawn.

/** Resolve "var(--x)" → concrete color (copied from charts.js). */
function resolveColor(c) {
  if (typeof c !== 'string') return c;
  var m = c.match(/^var\((--[\w-]+)\)$/);
  if (!m) return c;
  try {
    var v = getComputedStyle(document.documentElement).getPropertyValue(m[1]).trim();
    return v || c;
  } catch (_e) { return c; }
}

// Group → palette, ordered for contrast between neighbours in the list.
// Several tokens alias each other (--blue = --info …), so duplicates are dropped.
var PALETTE_VARS = ['--brand', '--ok', '--info', '--warn', '--brand-2', '--err', '--purple'];
function buildPalette() {
  var out = [];
  for (var i = 0; i < PALETTE_VARS.length; i++) {
    var col = resolveColor('var(' + PALETTE_VARS[i] + ')');
    if (!col || (col.charAt(0) !== '#' && col.indexOf('rgb') !== 0)) continue;
    if (out.indexOf(col) === -1) out.push(col);
  }
  if (!out.length) out = ['#6ea8fe', '#5ad19a', '#e6b450', '#e0607e', '#9b8cff'];
  return out;
}

/** Relative luminance (0..1) of a #rgb / #rrggbb / rgb() color; 1 if unknown. */
function luminance(c) {
  var r, g, b, m;
  if (typeof c !== 'string') return 1;
  if ((m = c.match(/^#([0-9a-f]{3})$/i))) {
    r = parseInt(m[1][0] + m[1][0], 16); g = parseInt(m[1][1] + m[1][1], 16); b = parseInt(m[1][2] + m[1][2], 16);
  } else if ((m = c.match(/^#([0-9a-f]{6})/i))) {
    r = parseInt(m[1].slice(0, 2), 16); g = parseInt(m[1].slice(2, 4), 16); b = parseInt(m[1].slice(4, 6), 16);
  } else if ((m = c.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/))) {
    r = +m[1]; g = +m[2]; b = +m[3];
  } else { return 1; }
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

var SMALL_N = 350;      // at or below: exact all-pairs repulsion
var THETA2 = 0.81;      // Barnes-Hut opening angle², theta = 0.9
var ALPHA_MIN = 0.005;
var MIN_SCALE = 0.03, MAX_SCALE = 6;

export function ForceGraph(canvas, data) {
  var ctx = canvas.getContext('2d');
  var palette = buildPalette();
  var groupColor = {}, groupCount = 0;
  function colorFor(group) {
    var g = group || 'general';
    if (!groupColor[g]) groupColor[g] = palette[groupCount++ % palette.length];
    return groupColor[g];
  }
  /** Give every group its own colour, biggest group first; known groups keep theirs. */
  function assignColors() {
    var counts = {};
    for (var i = 0; i < nodes.length; i++) counts[nodes[i].group] = (counts[nodes[i].group] || 0) + 1;
    Object.keys(counts)
      .sort(function (a, b) { return counts[b] - counts[a] || (a < b ? -1 : 1); })
      .forEach(colorFor);
  }

  // Theme-aware ink: the canvas sits on a dark or a light stage.
  var theme = {};
  function refreshTheme() {
    var text = resolveColor('var(--text)');
    if (!text || text.indexOf('var(') === 0) text = '#e3e8ef';
    var light = luminance(text) < 0.5; // dark text → light stage
    theme.label = text;
    theme.halo = light ? 'rgba(255,255,255,0.88)' : 'rgba(6,8,13,0.82)';
    theme.edge = light ? 'rgba(60,72,100,0.17)' : 'rgba(140,150,170,0.13)';
    theme.edgeHot = light ? 'rgba(84,72,214,0.75)' : 'rgba(150,180,255,0.72)';
    theme.ring = light ? '#1b2333' : '#ffffff';
    palette = buildPalette();
    groupColor = {}; groupCount = 0;
    assignColors();
  }

  var nodes = [], edges = [], byId = {}, byDeg = [];
  var neighbors = {}; // id -> { neighbor id: 1 } among drawn nodes
  var edgeKeys = {};
  var W = 1, H = 1;
  var scale = 1, offsetX = 0, offsetY = 0;
  var alpha = 1, raf = null, running = false, wasHot = false;
  var autoFit = false; // keep the unfolding layout framed until the user takes over
  var follow = null;   // { node, scale, until } — animated focus
  var hovered = null, selected = null, dragNode = null, dragging = false;
  var panning = false, pointerDown = false, lastX = 0, lastY = 0, downX = 0, downY = 0, moved = false;
  var clickCb = null, dblCb = null;
  var reducedMotion = false;
  try { reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_e) { /* ignore */ }

  function resize() {
    var dpr = window.devicePixelRatio || 1;
    var r = canvas.getBoundingClientRect();
    W = Math.max(1, r.width); H = Math.max(1, r.height);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    refreshTheme();
    if (autoFit) applyFit(true);
    draw();
  }

  function radiusOf(n) { return 3 + Math.min(12, Math.sqrt(n.deg) * 1.7); }

  function makeNode(n) {
    var node = {
      id: n.id, label: n.label || n.id, group: n.group || 'general',
      deg: n.deg || 0, nb: n.nb == null ? -1 : n.nb,
      x: 0, y: 0, _dx: 0, _dy: 0, shown: 0, hidden: 0, r: 0, lw: 0,
    };
    node.r = radiusOf(node);
    return node;
  }

  function link(a, b) {
    if (!a || !b || a === b) return;
    var key = a.id + '\n' + b.id;
    if (edgeKeys[key]) return;
    edgeKeys[key] = 1;
    edges.push({ s: a, t: b });
    if (!neighbors[a.id][b.id]) { neighbors[a.id][b.id] = 1; a.shown++; }
    if (!neighbors[b.id][a.id]) { neighbors[b.id][a.id] = 1; b.shown++; }
  }

  /** Link the edges of one payload; index pairs resolve against `list`. */
  function linkAll(rawEdges, list) {
    var es = rawEdges || [];
    for (var i = 0; i < es.length; i++) {
      var e = es[i];
      if (Array.isArray(e)) link(list[e[0]], list[e[1]]);
      else link(byId[e.source], byId[e.target]);
    }
  }

  function reindex() {
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      n.hidden = n.nb < 0 ? 0 : Math.max(0, n.nb - n.shown);
    }
    byDeg = nodes.slice().sort(function (a, b) { return b.deg - a.deg; });
    assignColors();
  }

  function setData(d) {
    nodes = []; edges = []; byId = {}; neighbors = {}; edgeKeys = {};
    groupColor = {}; groupCount = 0;
    var raw = d.nodes || [];
    var list = [];
    for (var i = 0; i < raw.length; i++) {
      var n = byId[raw[i].id];
      if (!n) {
        n = makeNode(raw[i]);
        // Seed on a spiral so the layout unfolds deterministically. A wide
        // initial radius keeps the sim from starting in a tight ball it can't
        // escape (attraction + gravity otherwise win before it spreads).
        var ang = nodes.length * 2.399963229; // golden angle
        var rad = 16 * Math.sqrt(nodes.length + 1);
        n.x = W / 2 + rad * Math.cos(ang);
        n.y = H / 2 + rad * Math.sin(ang);
        byId[n.id] = n;
        neighbors[n.id] = {};
        nodes.push(n);
      }
      list.push(n);
    }
    linkAll(d.edges, list);
    reindex();
    selected = null; hovered = null; follow = null;
    autoFit = true;
    alpha = 1;
    applyFit(true);
    start();
  }

  /**
   * Merge nodes + links into the running layout without resetting it. New
   * nodes appear next to the neighbours they already have on the canvas (else
   * next to `anchorId`, else at the centre of the view). Returns how many
   * nodes were actually added.
   */
  function addData(d, anchorId) {
    var raw = d.nodes || [];
    var rawEdges = d.edges || [];
    var list = [], fresh = [];
    for (var i = 0; i < raw.length; i++) {
      var n = byId[raw[i].id];
      if (!n) {
        n = makeNode(raw[i]);
        n._new = true;
        byId[n.id] = n;
        neighbors[n.id] = {};
        nodes.push(n);
        fresh.push(n);
      } else if (raw[i].nb != null) {
        n.nb = raw[i].nb;
      }
      list.push(n);
    }
    linkAll(rawEdges, list);

    var anchor = anchorId ? byId[anchorId] : null;
    var viewX = (W / 2 - offsetX) / scale, viewY = (H / 2 - offsetY) / scale;
    for (var f = 0; f < fresh.length; f++) {
      var nn = fresh[f];
      var sx = 0, sy = 0, c = 0;
      for (var nid in neighbors[nn.id]) {
        var o = byId[nid];
        if (o && !o._new) { sx += o.x; sy += o.y; c++; }
      }
      var bx, by;
      if (c) { bx = sx / c; by = sy / c; }
      else if (anchor && !anchor._new) { bx = anchor.x; by = anchor.y; }
      else { bx = viewX; by = viewY; }
      var ang = (f + 1) * 2.399963229;
      var rad = 14 + 7 * Math.sqrt(f + 1);
      nn.x = bx + rad * Math.cos(ang);
      nn.y = by + rad * Math.sin(ang);
      nn._new = false; // placed: later nodes of this batch may anchor on it
    }
    reindex();
    autoFit = false;
    if (fresh.length) { alpha = Math.max(alpha, 0.3); start(); } else { draw(); }
    return fresh.length;
  }

  // ── Barnes-Hut quadtree (flat typed arrays, rebuilt every tick) ────────────
  // qBody: -1 empty leaf · >=0 leaf holding that node index · -2 internal ·
  // -3 leaf aggregating several (near-)coincident nodes.
  var qN = 0, qCap = 0, qChild = null, qMass = null, qX = null, qY = null, qSize = null, qBody = null;
  var qStack = new Int32Array(512);

  function qReserve(cap) {
    if (cap <= qCap) return;
    var child = new Int32Array(cap * 4), mass = new Float64Array(cap), x = new Float64Array(cap),
      y = new Float64Array(cap), size = new Float64Array(cap), body = new Int32Array(cap);
    if (qN) {
      child.set(qChild.subarray(0, qN * 4)); mass.set(qMass.subarray(0, qN)); x.set(qX.subarray(0, qN));
      y.set(qY.subarray(0, qN)); size.set(qSize.subarray(0, qN)); body.set(qBody.subarray(0, qN));
    }
    qChild = child; qMass = mass; qX = x; qY = y; qSize = size; qBody = body; qCap = cap;
  }
  function qNew(size) {
    if (qN >= qCap) qReserve(qCap * 2 + 64);
    var c = qN++;
    var c4 = c * 4;
    qChild[c4] = -1; qChild[c4 + 1] = -1; qChild[c4 + 2] = -1; qChild[c4 + 3] = -1;
    qMass[c] = 0; qX[c] = 0; qY[c] = 0; qSize[c] = size; qBody[c] = -1;
    return c;
  }
  function qInsert(i, x, y, x0, y0, s) {
    var c = 0, depth = 0;
    for (;;) {
      var b = qBody[c];
      if (b === -1) { qBody[c] = i; qMass[c] = 1; qX[c] = x; qY[c] = y; return; }
      var m = qMass[c];
      var h = s / 2;
      if (b >= 0) {
        var ox = qX[c], oy = qY[c];
        if (depth > 40 || (Math.abs(ox - x) < 1e-3 && Math.abs(oy - y) < 1e-3)) b = qBody[c] = -3;
        else {
          // Split: push the resident node one level down, then insert below.
          qBody[c] = -2;
          var oc = qNew(h);
          qBody[oc] = b; qMass[oc] = 1; qX[oc] = ox; qY[oc] = oy;
          qChild[c * 4 + (ox >= x0 + h ? 1 : 0) + (oy >= y0 + h ? 2 : 0)] = oc;
        }
      }
      qX[c] = (qX[c] * m + x) / (m + 1);
      qY[c] = (qY[c] * m + y) / (m + 1);
      qMass[c] = m + 1;
      if (b === -3) return;
      var qx = x >= x0 + h ? 1 : 0, qy = y >= y0 + h ? 1 : 0;
      var ci = c * 4 + qx + 2 * qy;
      var nc = qChild[ci];
      if (nc === -1) {
        nc = qNew(h);
        qChild[ci] = nc;
        qBody[nc] = i; qMass[nc] = 1; qX[nc] = x; qY[nc] = y;
        return;
      }
      c = nc; x0 += qx * h; y0 += qy * h; s = h; depth++;
    }
  }

  function repelBarnesHut(k2) {
    var n = nodes.length, i;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (i = 0; i < n; i++) {
      var p = nodes[i];
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
    var size = Math.max(maxX - minX, maxY - minY) + 1;
    qReserve(n * 4 + 64);
    qN = 0;
    qNew(size);
    for (i = 0; i < n; i++) qInsert(i, nodes[i].x, nodes[i].y, minX, minY, size);

    for (i = 0; i < n; i++) {
      var nd = nodes[i];
      var x = nd.x, y = nd.y, fx = 0, fy = 0;
      var sp = 0;
      qStack[sp++] = 0;
      while (sp) {
        var c = qStack[--sp];
        var m = qMass[c];
        var b = qBody[c];
        if (!m || b === i) continue;
        var dx = x - qX[c], dy = y - qY[c];
        var d2 = dx * dx + dy * dy;
        if (b !== -2 || qSize[c] * qSize[c] < THETA2 * d2) {
          if (d2 < 0.01) { // coincident: deterministic nudge apart
            dx = ((i % 7) - 3) * 0.1 + 0.05; dy = ((i % 5) - 2) * 0.1 + 0.05;
            d2 = dx * dx + dy * dy;
          }
          var f = k2 * m / d2;
          fx += dx * f; fy += dy * f;
        } else {
          var c4 = c * 4;
          if (qChild[c4] !== -1) qStack[sp++] = qChild[c4];
          if (qChild[c4 + 1] !== -1) qStack[sp++] = qChild[c4 + 1];
          if (qChild[c4 + 2] !== -1) qStack[sp++] = qChild[c4 + 2];
          if (qChild[c4 + 3] !== -1) qStack[sp++] = qChild[c4 + 3];
        }
      }
      nd._dx += fx; nd._dy += fy;
    }
  }

  function repelExact(k2) {
    var n = nodes.length;
    for (var a = 0; a < n; a++) {
      var na = nodes[a];
      for (var b = a + 1; b < n; b++) {
        var nb = nodes[b];
        var dx = na.x - nb.x, dy = na.y - nb.y;
        var dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
        var rep = k2 / dist;
        var ux = dx / dist, uy = dy / dist;
        na._dx += ux * rep; na._dy += uy * rep;
        nb._dx -= ux * rep; nb._dy -= uy * rep;
      }
    }
  }

  function tick() {
    var n = nodes.length;
    if (!n) return;
    var k = Math.max(28, Math.sqrt((W * H) / n) * 1.25); // ideal edge length (longer → more spread)
    var k2 = k * k;
    var cx = W / 2, cy = H / 2;

    for (var i = 0; i < n; i++) { nodes[i]._dx = 0; nodes[i]._dy = 0; }

    if (n <= SMALL_N) repelExact(k2); else repelBarnesHut(k2);

    // Attraction along edges.
    for (var e = 0; e < edges.length; e++) {
      var su = edges[e].s, tv = edges[e].t;
      var ex = su.x - tv.x, ey = su.y - tv.y;
      var ed = Math.sqrt(ex * ex + ey * ey) || 0.01;
      var att = (ed * ed) / k;
      var fx = (ex / ed) * att, fy = (ey / ed) * att;
      su._dx -= fx; su._dy -= fy;
      tv._dx += fx; tv._dy += fy;
    }
    // Gravity to center (keeps disconnected nodes on screen) + integrate.
    var maxStep = 8 + 40 * alpha;
    for (var c = 0; c < n; c++) {
      var nd = nodes[c];
      // Nodes with no drawn link have nothing but gravity holding them: pull
      // harder, or they drift far out and stretch the layout.
      var grav = nd.shown ? 0.006 : 0.03;
      nd._dx += (cx - nd.x) * grav;
      nd._dy += (cy - nd.y) * grav;
      if (nd === dragNode && dragging) continue;
      var dlen = Math.sqrt(nd._dx * nd._dx + nd._dy * nd._dy) || 0.01;
      var step = Math.min(dlen, maxStep) * alpha;
      nd.x += (nd._dx / dlen) * step;
      nd.y += (nd._dy / dlen) * step;
    }
    alpha = Math.max(0, alpha - 0.012);
  }

  // ── Drawing ────────────────────────────────────────────────────────────────
  function labelText(n) {
    return n.label.length > 42 ? n.label.slice(0, 40) + '…' : n.label;
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    var hl = hovered || selected;
    var hlNbrs = hl ? neighbors[hl.id] : null;
    var i, e, s, t, x1, y1, x2, y2;

    // Links: one path for the mass, one for the highlighted node's own.
    ctx.lineWidth = 1;
    ctx.strokeStyle = theme.edge;
    ctx.globalAlpha = hl ? 0.55 : 1;
    ctx.beginPath();
    for (e = 0; e < edges.length; e++) {
      s = edges[e].s; t = edges[e].t;
      x1 = s.x * scale + offsetX; y1 = s.y * scale + offsetY;
      x2 = t.x * scale + offsetX; y2 = t.y * scale + offsetY;
      if ((x1 < 0 && x2 < 0) || (x1 > W && x2 > W) || (y1 < 0 && y2 < 0) || (y1 > H && y2 > H)) continue;
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
    if (hl) {
      ctx.strokeStyle = theme.edgeHot;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (e = 0; e < edges.length; e++) {
        s = edges[e].s; t = edges[e].t;
        if (s !== hl && t !== hl) continue;
        ctx.moveTo(s.x * scale + offsetX, s.y * scale + offsetY);
        ctx.lineTo(t.x * scale + offsetX, t.y * scale + offsetY);
      }
      ctx.stroke();
    }

    // Nodes (culled to the viewport; sub-pixel ones as squares).
    var rs = Math.sqrt(scale);
    var TAU = Math.PI * 2;
    ctx.lineWidth = 1;
    for (i = 0; i < nodes.length; i++) {
      var nd = nodes[i];
      var px = nd.x * scale + offsetX, py = nd.y * scale + offsetY;
      var r = nd.r * rs;
      if (px < -r - 4 || px > W + r + 4 || py < -r - 4 || py > H + r + 4) continue;
      var dim = hl && nd !== hl && !hlNbrs[nd.id];
      var col = colorFor(nd.group);
      ctx.globalAlpha = dim ? 0.2 : 1;
      ctx.fillStyle = col;
      if (r < 1.6) {
        ctx.fillRect(px - r, py - r, r * 2, r * 2);
      } else {
        ctx.beginPath();
        ctx.arc(px, py, r, 0, TAU);
        ctx.fill();
        // Thin outer ring: this note has neighbours that are not drawn.
        if (nd.hidden > 0 && !dim && r >= 3.5) {
          ctx.globalAlpha = 0.55;
          ctx.strokeStyle = col;
          ctx.beginPath();
          ctx.arc(px, py, r + 2.5, 0, TAU);
          ctx.stroke();
        }
      }
    }
    ctx.globalAlpha = 1;
    if (selected) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = theme.ring;
      ctx.beginPath();
      ctx.arc(selected.x * scale + offsetX, selected.y * scale + offsetY, selected.r * rs + 1, 0, TAU);
      ctx.stroke();
    }

    drawLabels(hl, hlNbrs, rs);
  }

  // Labels are budgeted and never overlap: the highlighted node and its
  // best-connected neighbours, else the biggest hubs in view (more as you zoom).
  function drawLabels(hl, hlNbrs, rs) {
    var boxes = [];
    var budget = hl ? 36 : (scale > 1.4 ? 70 : 40);
    var minDeg = hl ? 0 : (scale > 2.5 ? 1 : scale > 1.4 ? 3 : 8);
    ctx.lineJoin = 'round';
    ctx.textBaseline = 'middle';

    function place(n, strong) {
      var px = n.x * scale + offsetX, py = n.y * scale + offsetY;
      if (px < -20 || px > W || py < -8 || py > H + 8) return false;
      var text = strong ? n.label : labelText(n);
      if (strong && n.hidden > 0) text += '  +' + n.hidden;
      ctx.font = (strong ? '600 12px' : '11px') + ' ui-sans-serif, system-ui, sans-serif';
      var w;
      if (strong) w = ctx.measureText(text).width;
      else { if (!n.lw) n.lw = ctx.measureText(text).width; w = n.lw; }
      var x = px + n.r * rs + 4;
      var x0 = x - 2, y0 = py - 8, x1 = x + w + 2, y1 = py + 8;
      if (!strong) {
        for (var b = 0; b < boxes.length; b++) {
          var bx = boxes[b];
          if (x0 < bx[2] && x1 > bx[0] && y0 < bx[3] && y1 > bx[1]) return false;
        }
      }
      boxes.push([x0, y0, x1, y1]);
      ctx.lineWidth = 3;
      ctx.strokeStyle = theme.halo;
      ctx.strokeText(text, x, py);
      ctx.fillStyle = theme.label;
      ctx.fillText(text, x, py);
      return true;
    }

    if (hl) place(hl, true);
    var placed = 0;
    for (var i = 0; i < byDeg.length && placed < budget; i++) {
      var n = byDeg[i];
      if (n.deg < minDeg) break;
      if (n === hl) continue;
      if (hl && !hlNbrs[n.id]) continue;
      if (place(n, false)) placed++;
    }
    ctx.textBaseline = 'alphabetic';
  }

  // ── View ───────────────────────────────────────────────────────────────────
  function fitTarget() {
    var len = nodes.length;
    if (!len) return null;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    var sx = 0, sy = 0, sxx = 0, syy = 0;
    for (var i = 0; i < len; i++) {
      var n = nodes[i];
      if (n.x < minX) minX = n.x; if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y; if (n.y > maxY) maxY = n.y;
      sx += n.x; sy += n.y; sxx += n.x * n.x; syy += n.y * n.y;
    }
    // Frame the bulk (mean ± 3σ), so a few far-flung strays don't shrink the
    // whole picture to a dot. They stay reachable by zooming out.
    if (len > 30) {
      var mx = sx / len, my = sy / len;
      var dx = 3 * Math.sqrt(Math.max(0, sxx / len - mx * mx)), dy = 3 * Math.sqrt(Math.max(0, syy / len - my * my));
      minX = Math.max(minX, mx - dx); maxX = Math.min(maxX, mx + dx);
      minY = Math.max(minY, my - dy); maxY = Math.min(maxY, my + dy);
    }
    var gw = Math.max(1, maxX - minX), gh = Math.max(1, maxY - minY);
    var s = Math.min(2.5, Math.max(MIN_SCALE, Math.min(W / (gw + 80), H / (gh + 80))));
    return { s: s, x: W / 2 - ((minX + maxX) / 2) * s, y: H / 2 - ((minY + maxY) / 2) * s };
  }
  function applyFit(snap) {
    var f = fitTarget();
    if (!f) return;
    var a = snap || reducedMotion ? 1 : 0.3;
    scale += (f.s - scale) * a;
    offsetX += (f.x - offsetX) * a;
    offsetY += (f.y - offsetY) * a;
  }
  function zoomToFit() { follow = null; applyFit(true); draw(); }

  function stepFollow() {
    var n = follow.node;
    var a = reducedMotion ? 1 : 0.18;
    scale += (follow.scale - scale) * a;
    var tx = W / 2 - n.x * scale, ty = H / 2 - n.y * scale;
    offsetX += (tx - offsetX) * a;
    offsetY += (ty - offsetY) * a;
    if (performance.now() > follow.until && alpha <= ALPHA_MIN) {
      scale = follow.scale;
      offsetX = W / 2 - n.x * scale;
      offsetY = H / 2 - n.y * scale;
      follow = null;
    }
  }

  /** Select a node and glide the view onto it (it stays tracked while the layout settles). */
  function focus(id) {
    var n = byId[id];
    if (!n) return false;
    selected = n;
    autoFit = false;
    follow = { node: n, scale: Math.min(2.5, Math.max(scale, 1.25)), until: performance.now() + 650 };
    start();
    return true;
  }

  function loop() {
    var t0 = performance.now(), ticks = 0;
    // Up to 3 sim steps per frame while they stay cheap; always at least one.
    while (alpha > ALPHA_MIN && ticks < 3 && (ticks === 0 || performance.now() - t0 < 7)) { tick(); ticks++; }
    if (autoFit && (ticks || wasHot)) applyFit(alpha <= ALPHA_MIN);
    wasHot = alpha > ALPHA_MIN;
    if (follow) stepFollow();
    draw();
    if (alpha > ALPHA_MIN || dragging || follow) {
      raf = window.requestAnimationFrame(loop);
    } else {
      running = false;
      raf = null;
    }
  }
  function start() {
    if (running) return;
    running = true;
    raf = window.requestAnimationFrame(loop);
  }
  function reheat(v) { alpha = Math.max(alpha, v == null ? 0.4 : v); start(); }

  // ── Hit testing + pointer interaction ──────────────────────────────────────
  function pick(mx, my) {
    var best = null, bestD = 0;
    var rs = Math.sqrt(scale);
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var dx = mx - (n.x * scale + offsetX), dy = my - (n.y * scale + offsetY);
      var r = n.r * rs + 4;
      var d2 = dx * dx + dy * dy;
      if (d2 <= r * r && (best === null || d2 < bestD)) { best = n; bestD = d2; }
    }
    return best;
  }
  function evtPos(ev) {
    var r = canvas.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  }
  function publicNode(n) {
    return { id: n.id, label: n.label, group: n.group, deg: n.deg, nb: n.nb, shown: n.shown, hidden: n.hidden };
  }

  function onDown(ev) {
    var p = evtPos(ev);
    pointerDown = true;
    downX = p.x; downY = p.y; lastX = p.x; lastY = p.y; moved = false;
    var hit = pick(p.x, p.y);
    if (hit) { dragNode = hit; dragging = true; }
    else { panning = true; }
    follow = null;
    canvas.setPointerCapture && canvas.setPointerCapture(ev.pointerId);
  }
  function onMove(ev) {
    var p = evtPos(ev);
    if (dragging && dragNode) {
      if (Math.abs(p.x - downX) < 4 && Math.abs(p.y - downY) < 4 && !moved) return; // still a click
      dragNode.x += (p.x - lastX) / scale;
      dragNode.y += (p.y - lastY) / scale;
      lastX = p.x; lastY = p.y; moved = true; autoFit = false; reheat(0.15);
    } else if (panning) {
      offsetX += p.x - lastX; offsetY += p.y - lastY;
      lastX = p.x; lastY = p.y; moved = true; autoFit = false; draw();
    } else {
      var h = pick(p.x, p.y);
      if (h !== hovered) { hovered = h; canvas.style.cursor = h ? 'pointer' : 'grab'; draw(); }
    }
  }
  function onUp(ev) {
    if (!pointerDown) return; // a pointerup that did not start on the canvas
    pointerDown = false;
    var p = evtPos(ev);
    var isClick = Math.abs(p.x - downX) < 4 && Math.abs(p.y - downY) < 4 && !moved;
    if (isClick) {
      var hit = pick(p.x, p.y);
      selected = hit || null;
      if (hit && clickCb) clickCb(publicNode(hit));
      draw();
    }
    dragNode = null; dragging = false; panning = false;
  }
  function onDblClick(ev) {
    var p = evtPos(ev);
    var hit = pick(p.x, p.y);
    if (hit && dblCb) dblCb(publicNode(hit));
  }
  function onLeave() {
    if (hovered && !dragging) { hovered = null; draw(); }
  }
  function onWheel(ev) {
    ev.preventDefault();
    var p = evtPos(ev);
    var factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    var ns = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale * factor));
    // Zoom around cursor.
    offsetX = p.x - (p.x - offsetX) * (ns / scale);
    offsetY = p.y - (p.y - offsetY) * (ns / scale);
    scale = ns;
    autoFit = false; follow = null;
    draw();
  }

  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerleave', onLeave);
  canvas.addEventListener('dblclick', onDblClick);
  window.addEventListener('pointerup', onUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  var ro = (typeof ResizeObserver !== 'undefined') ? new ResizeObserver(resize) : null;
  if (ro) ro.observe(canvas); else window.addEventListener('resize', resize);

  resize();
  if (data) setData(data);

  return {
    setData: setData,
    addData: addData,
    onNodeClick: function (cb) { clickCb = cb; },
    onNodeDblClick: function (cb) { dblCb = cb; },
    zoomToFit: zoomToFit,
    reheat: reheat,
    focus: focus,
    highlight: function (id) { selected = byId[id] || null; draw(); },
    has: function (id) { return !!byId[id]; },
    node: function (id) { return byId[id] ? publicNode(byId[id]) : null; },
    count: function () { return nodes.length; },
    getSelected: function () { return selected ? selected.id : null; },
    /** Groups on the canvas with their colour, biggest first. */
    legend: function () {
      var counts = {};
      for (var i = 0; i < nodes.length; i++) counts[nodes[i].group] = (counts[nodes[i].group] || 0) + 1;
      return Object.keys(counts)
        .map(function (g) { return { group: g, color: colorFor(g), count: counts[g] }; })
        .sort(function (a, b) { return b.count - a.count; });
    },
    destroy: function () {
      if (raf) window.cancelAnimationFrame(raf);
      running = false;
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('dblclick', onDblClick);
      window.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('wheel', onWheel);
      if (ro) ro.disconnect(); else window.removeEventListener('resize', resize);
    },
  };
}
