import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.API_KEY = 'test-key-for-unit-tests';

// Mutable config mock so we can flip the bitemporal flag per test and assert
// the dormancy contract. Everything else the module reads is inert here.
const mockConfig: { bitemporalKg: boolean; logLevel: string } = {
  bitemporalKg: false,
  logLevel: 'silent',
};
vi.mock('../../config.js', () => ({ config: mockConfig }));

// bitemporal.ts imports search.ts (indexNote), vault.ts (readNote/writeNote),
// and knowledge-graph.ts. For the dormancy + pure-function tests we stub the
// heavy deps so nothing touches disk or a real KG. isKgInitialized returns true
// so dormancy is proven to be driven purely by the FLAG, not by KG state.
const kgSupersede = vi.fn(() => ({ newId: 'newid', supersededIds: [] as string[] }));
const kgQueryEntity = vi.fn(() => ({ entity: null, triples: [] as any[] }));
const kgAddTriple = vi.fn(() => ({ id: 'tid', created: true }));
vi.mock('../knowledge-graph.js', () => ({
  kgAddTriple,
  kgSupersede,
  kgQueryEntity,
  isKgInitialized: () => true,
}));
const writeNote = vi.fn(async (_path: string, _content: string, _ifMatch?: string) => ({ etag: 'x' }));
const readNote = vi.fn(async (_path: string) => ({ content: '---\n---\n', etag: 'x' }));
vi.mock('../vault.js', () => ({ writeNote, readNote }));
const indexNote = vi.fn(async () => {});
vi.mock('../search.js', () => ({ indexNote }));

const {
  extractFacts,
  withinWindow,
  toIso,
  SINGLE_VALUED,
  isSingleFactNote,
  noteProject,
  runSupersessionPass,
  runSupersessionForNotes,
} = await import('../bitemporal.js');

describe('bitemporal — extractFacts', () => {
  it('extracts an office-location fact from a "moved to" sentence', () => {
    const facts = extractFacts('office update', 'The team office has moved to Building C, floor 3.');
    expect(facts).toEqual([
      { subject: 'team office', predicate: 'office_location', object: 'Building C' },
    ]);
  });

  it('extracts an office-location fact from an "is located in" sentence', () => {
    const facts = extractFacts('office', 'Our team office is located in Building A right now.');
    expect(facts).toEqual([
      { subject: 'team office', predicate: 'office_location', object: 'Building A' },
    ]);
  });

  it('extracts a tech-lead role fact (project is subject, person is object)', () => {
    const facts = extractFacts('team', 'Dana is now the tech lead of Phoenix.');
    expect(facts).toEqual([
      { subject: 'Phoenix project', predicate: 'tech_lead_of', object: 'Dana' },
    ]);
  });

  it('extracts a primary-database fact', () => {
    const facts = extractFacts('arch', 'We chose Postgres as the primary database for the billing service.');
    expect(facts).toEqual([
      { subject: 'billing service', predicate: 'primary_database', object: 'Postgres' },
    ]);
  });

  it('yields nothing when the sentence does not say whose office / database it is', () => {
    expect(extractFacts('x', 'The office has moved to Building C.')).toEqual([]);
    expect(extractFacts('x', 'We chose Postgres as our primary database.')).toEqual([]);
    expect(extractFacts('x', 'Dana is now the tech lead of the project.')).toEqual([]);
  });

  it('scopes an unnamed subject to the project the note is about', () => {
    expect(extractFacts('x', 'We chose Postgres as our primary database.', 'atlas'))
      .toEqual([{ subject: 'atlas project', predicate: 'primary_database', object: 'Postgres' }]);
    expect(extractFacts('x', 'The office has moved to Building C.', 'atlas')[0].subject).toBe('atlas office');
  });

  it('only emits predicates in the single-valued allowlist', () => {
    for (const f of extractFacts('x', 'the office moved to Building Q and Priya now leads Atlas')) {
      expect(SINGLE_VALUED.has(f.predicate)).toBe(true);
    }
  });

  it('returns nothing for prose that matches no rule', () => {
    expect(extractFacts('note', 'Just a normal observation with no facts.')).toEqual([]);
  });

  it('multi-valued predicates are NOT in the allowlist', () => {
    for (const p of ['mentions_person', 'co_mentioned', 'tagged', 'links_to', 'in_collection', 'runs_on']) {
      expect(SINGLE_VALUED.has(p)).toBe(false);
    }
  });
});

describe('bitemporal — withinWindow (half-open [valid_from, valid_to))', () => {
  it('includes when no window is set', () => {
    expect(withinWindow(undefined, undefined, '2026-02-01T00:00:00Z')).toBe(true);
  });

  it('includes exactly at valid_from', () => {
    expect(withinWindow('2026-01-10', undefined, '2026-01-10')).toBe(true);
  });

  it('excludes before valid_from', () => {
    expect(withinWindow('2026-03-01', undefined, '2026-02-01')).toBe(false);
  });

  it('excludes exactly at valid_to (half-open upper bound)', () => {
    expect(withinWindow('2026-01-01', '2026-02-01', '2026-02-01')).toBe(false);
  });

  it('includes just before valid_to', () => {
    expect(withinWindow('2026-01-01', '2026-02-01', '2026-01-31')).toBe(true);
  });

  it('compares a YYYY-MM-DD note date against a full ISO instant query by day prefix', () => {
    // note valid 2026-01-10.. ; superseded at 2026-02-01. Query instant on 2026-01-15.
    expect(withinWindow('2026-01-10', '2026-02-01', '2026-01-15T09:30:00Z')).toBe(true);
    // Query instant on the closing day → excluded.
    expect(withinWindow('2026-01-10', '2026-02-01', '2026-02-01T09:30:00Z')).toBe(false);
  });

  // js-yaml parses an unquoted `created: 2026-05-30T00:00:00.000Z` as a Date.
  // Before coercion this crashed memory_recall with "a.slice is not a function".
  it('accepts a Date as valid_from (unquoted YAML timestamp) without throwing', () => {
    const vf = new Date('2026-05-30T00:00:00.000Z');
    expect(() => withinWindow(vf, undefined, '2026-06-01T00:00:00Z')).not.toThrow();
    expect(withinWindow(vf, undefined, '2026-06-01T00:00:00Z')).toBe(true);
    expect(withinWindow(vf, undefined, '2026-05-01T00:00:00Z')).toBe(false);
    // Exactly at the Date instant → included (half-open lower bound).
    expect(withinWindow(vf, undefined, '2026-05-30T00:00:00.000Z')).toBe(true);
  });

  it('accepts a Date as valid_to and as asOf', () => {
    const vt = new Date('2026-02-01T00:00:00.000Z');
    expect(withinWindow('2026-01-01', vt, '2026-01-31T23:59:59Z')).toBe(true);
    expect(withinWindow('2026-01-01', vt, '2026-02-01T00:00:00Z')).toBe(false);
    expect(withinWindow(new Date('2026-01-01T00:00:00Z'), vt, new Date('2026-01-15T00:00:00Z'))).toBe(true);
    expect(withinWindow(new Date('2026-01-01T00:00:00Z'), vt, new Date('2026-03-15T00:00:00Z'))).toBe(false);
  });

  it('treats an invalid Date bound as unset', () => {
    expect(withinWindow(new Date('not a date'), undefined, '2026-02-01')).toBe(true);
    expect(toIso(new Date('not a date'))).toBeUndefined();
  });
});

describe('bitemporal — toIso', () => {
  it('converts a Date to a full ISO instant', () => {
    expect(toIso(new Date('2026-05-30T00:00:00.000Z'))).toBe('2026-05-30T00:00:00.000Z');
  });

  it('trims strings and maps empty / nullish to undefined', () => {
    expect(toIso('  2026-01-10 ')).toBe('2026-01-10');
    expect(toIso('')).toBeUndefined();
    expect(toIso('   ')).toBeUndefined();
    expect(toIso(undefined)).toBeUndefined();
    expect(toIso(null)).toBeUndefined();
  });

  it('stringifies non-string scalars (a bare-numeric YAML value) instead of throwing', () => {
    expect(toIso(2026)).toBe('2026');
  });
});

describe('bitemporal — dormancy (flag off)', () => {
  beforeEach(() => {
    mockConfig.bitemporalKg = false;
    kgSupersede.mockClear();
    writeNote.mockClear();
    indexNote.mockClear();
  });

  it('runSupersessionPass is a no-op when the flag is off', async () => {
    const res = await runSupersessionPass('Memories/x.md', { date: '2026-01-10' }, 'office moved to Building C');
    expect(res).toEqual({ applied: false, stamped: [] });
    expect(kgSupersede).not.toHaveBeenCalled();
    expect(writeNote).not.toHaveBeenCalled();
  });

  it('runSupersessionForNotes is a no-op when the flag is off', async () => {
    const res = await runSupersessionForNotes([
      { path: 'a.md', frontmatter: { date: '2026-01-10' }, body: 'office moved to Building C' },
    ]);
    expect(res).toEqual({ stamped: [] });
    expect(kgSupersede).not.toHaveBeenCalled();
  });
});

describe('bitemporal — active (flag on)', () => {
  beforeEach(() => {
    mockConfig.bitemporalKg = true;
    kgSupersede.mockReset();
    kgQueryEntity.mockReset();
    writeNote.mockReset();
    readNote.mockReset();
    indexNote.mockReset();
    readNote.mockResolvedValue({ content: '---\ndate: 2026-01-10\n---\nbody', etag: 'x' });
    writeNote.mockResolvedValue({ etag: 'x' });
    indexNote.mockResolvedValue(undefined);
  });

  it('calls kgSupersede for a derived single-valued fact using the note valid_from', async () => {
    kgSupersede.mockReturnValue({ newId: 'n1', supersededIds: [] });
    await runSupersessionPass('Memories/new.md', { date: '2026-02-01' }, 'The team office has moved to Building C.');
    expect(kgSupersede).toHaveBeenCalledTimes(1);
    expect(kgSupersede).toHaveBeenCalledWith(
      'team office',
      'office_location',
      'Building C',
      '2026-02-01',
      { source: 'Memories/new.md' },
    );
  });

  it('stamps the earlier superseded source note (valid_to + superseded_by) and never deletes', async () => {
    kgSupersede.mockReturnValue({ newId: 'n1', supersededIds: ['oldTripleId'] });
    kgQueryEntity.mockReturnValue({
      entity: null,
      triples: [{ id: 'oldTripleId', source: 'Memories/old.md' } as any],
    });
    const res = await runSupersessionPass('Memories/new.md', { date: '2026-02-01' }, 'The team office has moved to Building C.');

    expect(res.applied).toBe(true);
    expect(res.stamped).toEqual(['Memories/old.md']);
    // Stamped the earlier note with the closing window + forward link.
    expect(writeNote).toHaveBeenCalledTimes(1);
    const [stampedPath, stampedContent] = writeNote.mock.calls[0];
    expect(stampedPath).toBe('Memories/old.md');
    expect(stampedContent).toContain('valid_to');
    expect(stampedContent).toContain('2026-02-01');
    expect(stampedContent).toContain('superseded_by');
    expect(stampedContent).toContain('Memories/new.md');
    // Re-indexed so DocMeta picks up the new window.
    expect(indexNote).toHaveBeenCalledWith('Memories/old.md');
  });

  it('does not stamp when there is no superseded rival', async () => {
    kgSupersede.mockReturnValue({ newId: 'n1', supersededIds: [] });
    const res = await runSupersessionPass('Memories/new.md', { date: '2026-02-01' }, 'Team office moved to Building C');
    expect(kgSupersede).toHaveBeenCalledTimes(1);
    expect(res.stamped).toEqual([]);
    expect(writeNote).not.toHaveBeenCalled();
  });

  it("one project's database choice never touches another project's", async () => {
    kgSupersede.mockReturnValue({ newId: 'n1', supersededIds: [] });
    const say = (db: string, p: string) => `We chose ${db} as our primary database. [[Projects/${p}]]`;
    await runSupersessionPass('Memories/a.md', { date: '2026-01-01' }, say('Postgres', 'atlas'));
    await runSupersessionPass('Memories/b.md', { date: '2026-02-01' }, say('SQLite', 'lumen'));
    const subjects = kgSupersede.mock.calls.map((c) => (c as unknown[])[0]);
    expect(subjects).toEqual(['atlas project', 'lumen project']);
  });

  it('a generic subject ("the server") is scoped to the project, or skipped', async () => {
    kgSupersede.mockReturnValue({ newId: 'n1', supersededIds: [] });
    const fm = { date: '2026-02-01', category: 'fact' };
    await runSupersessionPass('Memories/fact/a.md', fm, 'The server is located in Paris.');
    expect(kgSupersede).not.toHaveBeenCalled();
    await runSupersessionPass('Memories/fact/a.md', fm, 'The server is located in Paris. [[Projects/atlas]]');
    expect((kgSupersede.mock.calls[0] as unknown[])[0]).toBe('server (atlas)');
  });

  it('runs_on is recorded but closes nothing (seen live: "server-2" then "CPU")', async () => {
    kgAddTriple.mockClear();
    await runSupersessionPass('Memories/fact/b.md', { date: '2026-02-01', category: 'fact' }, 'Whisper Base runs on CPU.');
    expect(kgSupersede).not.toHaveBeenCalled();
    expect(kgAddTriple).toHaveBeenCalledWith('Whisper Base', 'runs_on', 'CPU', { validFrom: '2026-02-01', source: 'Memories/fact/b.md' });
  });

  it('never hides a note that says more than the fact that changed', async () => {
    const many = 'The team office is in Building A. Badges are blue. Parking is behind the bakery. Lunch is at noon.';
    kgSupersede.mockReturnValue({ newId: 'n1', supersededIds: ['old'] });
    kgQueryEntity.mockReturnValue({ entity: null, triples: [{ id: 'old', source: 'Memories/old.md' } as any] });
    readNote.mockResolvedValue({ content: `---\ndate: 2026-01-10\n---\n${many}`, etag: 'x' });
    const res = await runSupersessionPass('Memories/new.md', { date: '2026-02-01' }, 'The team office has moved to Building C.');
    expect(res.stamped).toEqual([]);
    expect(writeNote).not.toHaveBeenCalled();
  });
});

describe('bitemporal — note scope helpers', () => {
  it('noteProject: frontmatter first, then the only project link, else nothing', () => {
    expect(noteProject({ project: '[[Projects/Atlas]]' }, '')).toBe('atlas');
    expect(noteProject({}, 'x [[Projects/atlas]] y [[Projects/atlas|Atlas]]')).toBe('atlas');
    expect(noteProject({}, '[[Projects/atlas]] [[Projects/lumen]]')).toBeUndefined();
    expect(noteProject({}, 'no link')).toBeUndefined();
  });

  it('isSingleFactNote ignores headings and link-only lines', () => {
    expect(isSingleFactNote('# Office\n\nThe team office is in Building A, floor 3.\n\n- [[Projects/atlas]]\n')).toBe(true);
    expect(isSingleFactNote('One thing. Another thing. A third thing.')).toBe(false);
    expect(isSingleFactNote('x'.repeat(301))).toBe(false);
  });
});
