import { describe, it, expect } from 'vitest';
import { snapshotFromGraph, searchGraph, neighborhoodFromGraph } from '../graph.js';

/** Forward + reverse link graph from a plain adjacency of note paths. */
function build(adj: Record<string, string[]>) {
  const graph = new Map<string, Set<string>>();
  const reverse = new Map<string, string[]>();
  for (const [source, targets] of Object.entries(adj)) graph.set(source, new Set(targets));
  for (const [source, targets] of graph) {
    for (const t of targets) reverse.set(t, [...(reverse.get(t) ?? []), source]);
  }
  return { graph, reverse };
}

const { graph, reverse } = build({
  'Projects/Hub.md': ['Notes/A.md', 'Notes/B.md', 'Notes/C.md'],
  'Notes/A.md': ['Projects/Hub.md', 'Notes/B.md'],
  'Notes/B.md': [],
  'Notes/C.md': [],
  'Notes/Lonely.md': [],
  'Memories/2026-01-02-priorite-aux-agents.md': [],
});

describe('snapshotFromGraph', () => {
  it('draws hubs first and reports honest totals', () => {
    const snap = snapshotFromGraph(graph, reverse, 2);
    expect(snap.nodes.map((n) => n.id)).toEqual(['Projects/Hub.md', 'Notes/A.md']);
    expect(snap.truncated).toBe(true);
    expect(snap.totalNodes).toBe(6);
    expect(snap.totalEdges).toBe(5);
    expect(snap.linkedNodes).toBe(4);
    expect(snap.orphanNodes).toBe(2);
    // Index pairs into `nodes`, both directions of the Hub<->A link.
    expect(snap.edges).toEqual([[0, 1], [1, 0]]);
  });

  it('counts distinct neighbours so hidden ones can be flagged', () => {
    const hub = snapshotFromGraph(graph, reverse, 2).nodes[0];
    expect(hub.deg).toBe(4); // 3 out + 1 in
    expect(hub.nb).toBe(3); // A counted once although linked both ways
  });

  it('leaves unlinked notes out unless asked', () => {
    const linkedOnly = snapshotFromGraph(graph, reverse, 0);
    expect(linkedOnly.nodes).toHaveLength(4);
    expect(linkedOnly.truncated).toBe(false);
    const everything = snapshotFromGraph(graph, reverse, 0, { includeOrphans: true });
    expect(everything.nodes).toHaveLength(6);
    expect(everything.nodes.map((n) => n.id)).toContain('Notes/Lonely.md');
  });
});

describe('searchGraph', () => {
  it('finds notes that a truncated snapshot does not draw', () => {
    const drawn = snapshotFromGraph(graph, reverse, 2).nodes.map((n) => n.id);
    const hits = searchGraph(graph, reverse, 'lonely');
    expect(hits[0].id).toBe('Notes/Lonely.md');
    expect(drawn).not.toContain(hits[0].id);
  });

  it('ranks a name match above a path match, then by connectivity', () => {
    const hits = searchGraph(graph, reverse, 'notes');
    // Only path matches here: best-connected first.
    expect(hits[0].id).toBe('Notes/A.md');
    expect(searchGraph(graph, reverse, 'hub')[0].id).toBe('Projects/Hub.md');
  });

  it('ignores accents, case and slug separators', () => {
    expect(searchGraph(graph, reverse, 'Priorité aux agents')[0].id).toBe(
      'Memories/2026-01-02-priorite-aux-agents.md',
    );
    expect(searchGraph(graph, reverse, 'agents priorite')[0].id).toBe(
      'Memories/2026-01-02-priorite-aux-agents.md',
    );
  });

  it('resolves an exact path and returns nothing for blanks or misses', () => {
    expect(searchGraph(graph, reverse, 'Notes/B.md')[0].id).toBe('Notes/B.md');
    expect(searchGraph(graph, reverse, '   ')).toEqual([]);
    expect(searchGraph(graph, reverse, 'zzz-nope')).toEqual([]);
  });
});

describe('neighborhoodFromGraph', () => {
  it('returns the note, its neighbours and every link touching them', () => {
    const hood = neighborhoodFromGraph(graph, reverse, 'Notes/B.md')!;
    expect(hood.nodes.map((n) => n.id)).toEqual(['Notes/B.md', 'Projects/Hub.md', 'Notes/A.md']);
    expect(hood.totalNeighbors).toBe(2);
    expect(hood.truncated).toBe(false);
    expect(hood.edges).toContainEqual({ source: 'Projects/Hub.md', target: 'Notes/B.md' });
    // Links to notes outside the neighbourhood are kept for the client to match.
    expect(hood.edges).toContainEqual({ source: 'Projects/Hub.md', target: 'Notes/C.md' });
    expect(new Set(hood.edges.map((e) => e.source + '>' + e.target)).size).toBe(hood.edges.length);
  });

  it('caps neighbours best-connected first, and handles orphans and unknown ids', () => {
    const capped = neighborhoodFromGraph(graph, reverse, 'Projects/Hub.md', 1)!;
    expect(capped.nodes.map((n) => n.id)).toEqual(['Projects/Hub.md', 'Notes/A.md']);
    expect(capped.truncated).toBe(true);
    expect(capped.totalNeighbors).toBe(3);
    expect(neighborhoodFromGraph(graph, reverse, 'Notes/Lonely.md')!.nodes).toHaveLength(1);
    expect(neighborhoodFromGraph(graph, reverse, 'nope.md')).toBeNull();
  });
});
