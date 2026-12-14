/**
 * Graph tab — an Obsidian-style force-directed view of the vault rendered on
 * <canvas>, hubs first. Server fragment only (no panel wrapper); the client
 * module assets/tabs/graph.js fetches /dashboard/api/graph once, runs the force
 * sim from assets/lib/graph-sim.js, finds notes through
 * /dashboard/api/graph/search, pulls hidden ones in through
 * /dashboard/api/graph/neighborhood, and loads a clicked note from
 * /dashboard/api/note. See ARCHITECTURE.md §4.
 */
import { card, sectionHead, emptyState } from '../components.js';

export function renderGraphTab(): string {
  // The search box is a combobox over EVERY note of the vault (server-side),
  // not just the nodes on screen: picking a hidden note pulls it in with its
  // neighbours. See assets/tabs/graph.js.
  const controls =
    `<div class="graph-controls">` +
      `<div class="graph-search">` +
        `<input id="graphSearch" type="search" class="input" placeholder="Find any note…" ` +
          `role="combobox" aria-expanded="false" aria-controls="graphSearchList" aria-autocomplete="list" ` +
          `autocomplete="off" spellcheck="false" aria-label="Find any note in the vault" />` +
        `<ul id="graphSearchList" class="graph-search-list" role="listbox" aria-label="Matching notes" hidden></ul>` +
      `</div>` +
      `<select id="graphLimit" class="select" aria-label="How much of the graph to draw">` +
        `<option value="300">Top 300 hubs</option>` +
        `<option value="800" selected>Top 800</option>` +
        `<option value="1500">Top 1500</option>` +
        `<option value="3000">Top 3000</option>` +
        `<option value="0">All linked notes</option>` +
        `<option value="orphans">Everything (incl. unlinked)</option>` +
      `</select>` +
      `<button id="graphFit" type="button" class="btn btn--sm">Fit</button>` +
      `<button id="graphReheat" type="button" class="btn btn--sm">Reheat</button>` +
    `</div>`;

  const stage =
    `<div class="graph-stage">` +
      `<canvas id="graphCanvas" class="graph-canvas" role="img" aria-label="Vault link graph"></canvas>` +
      `<div id="graphLoading" class="graph-loading">Loading graph…</div>` +
      `<div id="graphStat" class="graph-stat"></div>` +
      `<div id="graphLegend" class="graph-legend" aria-hidden="true"></div>` +
    `</div>`;

  const canvasCard = card(
    sectionHead('Vault graph', controls) + stage,
    { className: 'card--graph' },
  );

  const aside = card(
    `<div id="graphNotePanel" class="graph-note">` +
      emptyState(
        'No note selected',
        'Click a node to read it, double-click to pull in its hidden neighbours. The search finds any note, on screen or not. Scroll to zoom, drag to pan.',
      ) +
    `</div>`,
    { className: 'card--graph-aside' },
  );

  return `<div class="graph-layout">${canvasCard}${aside}</div>`;
}
