import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { heldInFull } from '../enforce/read-before-edit.js';
import { computeCoverage } from './coverage.js';
import { envelope, type Envelope, type Touch } from './event.js';
import { ObservationStore, SessionState, compactEvents, eachLine, firstReport, mergeState } from './store.js';

const meta = { session: 's', who: 'w/claude', branch: 'main', harness: 'claude-code' };
const touch = (path: string, mode: Touch['mode'], extra: Partial<Touch> = {}): Envelope => envelope(mode === 'edit' || mode === 'write' ? 'edit' : 'touch', meta, { path, mode, tool: 'Read', origin: 'main', ...extra } as Touch);

describe('the observation log stays bounded and is never read whole', () => {
  let home: string;
  let before: { home?: string; max?: string };
  beforeEach(() => {
    before = { home: process.env.CTX_HOME, max: process.env.CTX_OBSERVATION_MAX_BYTES };
    home = mkdtempSync(join(tmpdir(), 'ctx-home-'));
    process.env.CTX_HOME = home;
  });
  afterEach(() => {
    if (before.home === undefined) delete process.env.CTX_HOME; else process.env.CTX_HOME = before.home;
    if (before.max === undefined) delete process.env.CTX_OBSERVATION_MAX_BYTES; else process.env.CTX_OBSERVATION_MAX_BYTES = before.max;
  });

  it('reads lines across chunk boundaries, including a multi-byte character split between chunks', () => {
    const file = join(home, 'lines.jsonl');
    const long = 'é'.repeat(700_000); // 1.4 MB of two-byte characters: crosses the 1 MiB chunk mid-character
    appendFileSync(file, `${JSON.stringify({ a: long })}\n${JSON.stringify({ b: 1 })}\n\n{"c":2}`);
    const got: string[] = [];
    eachLine(file, (l) => got.push(l));
    expect(got.length).toBe(3);
    expect((JSON.parse(got[0]!) as { a: string }).a).toBe(long);
    expect(got[2]).toBe('{"c":2}');
  });

  it('compacts once the log passes its limit, and what the hooks read from it is unchanged', () => {
    process.env.CTX_OBSERVATION_MAX_BYTES = String(200_000);
    const root = mkdtempSync(join(tmpdir(), 'ctx-repo-'));
    const store = new ObservationStore(root, 'long');
    const rendered = 'x'.repeat(2000);
    const all: Envelope[] = [];
    const add = (e: Envelope): void => { all.push(e); store.append(e); };
    // TOK-5: the cost counters live beside the log, so compaction leaves them as they were.
    store.count('inject:tool', 40);
    store.count('saved:read', 900);
    store.count('inject:tool', 60);
    add(touch('src/old.ts', 'full'));
    add(envelope('compact', meta, { paths: ['src/old.ts'] }));
    for (let i = 0; i < 300; i++) {
      add(touch('src/a.ts', 'full'));
      add(touch('src/b.ts', 'range', { range: [1, 20] }));
      add(envelope('slice', meta, { path: 'src/a.ts', applicable: [], tokens: 500, rendered, dropped: [] }));
      add(envelope('finding', meta, { rule: 'callers-dark', message: `edit ${i}` }));
    }
    add(touch('src/c.ts', 'full', { toolUseId: 'tu-9' }));
    add(touch('src/c.ts', 'failed', { toolUseId: 'tu-9' }));
    add(touch('src/a.ts', 'edit', { tool: 'Edit' }));
    expect(statSync(store.file).size).toBeLessThanOrEqual(200_000);
    const kept = store.readAll();
    expect(kept.length).toBeLessThan(all.length);
    // The gate and coverage see the same thing.
    const w = { path: 'src/a.ts', applicable: [], mapped: true, nodes: ['src/a.ts', 'src/b.ts', 'src/old.ts'] } as unknown as Parameters<typeof computeCoverage>[1];
    expect(computeCoverage(kept, w, ['src/b.ts'], true)).toEqual(computeCoverage(all, w, ['src/b.ts'], true));
    expect([...heldInFull(kept, undefined)].sort()).toEqual(['src/a.ts']);
    // Injections compacted keep their path, not their rendered text; ones appended since keep both.
    const slices = kept.filter((e) => e.t === 'slice').map((e) => (e.p as { rendered: string }).rendered.length);
    expect(slices.length).toBeLessThan(300);
    expect(slices[0]).toBe(0);
    expect(kept.some((e) => e.t === 'compact')).toBe(true);
    expect(existsSync(`${store.file}.compacting`)).toBe(false);
    expect(store.costs()).toEqual({ 'inject:tool': { n: 2, tokens: 100 }, 'saved:read': { n: 1, tokens: 900 } });
    // The counters are not a session of their own.
    expect(ObservationStore.sessions(root).map((x) => x.session)).toEqual(['long']);
  });

  it('compaction keeps what read-before-edit and coverage need, in order', () => {
    const events = [
      touch('src/x.ts', 'full'),
      touch('src/y.ts', 'full'),
      envelope('compact', meta, { paths: [] }),
      touch('src/x.ts', 'full'),
      touch('src/x.ts', 'full'),
      touch('src/z.ts', 'full', { toolUseId: 'tu-1' }),
      touch('src/z.ts', 'failed', { toolUseId: 'tu-1' }),
      envelope('decision', meta, { id: 'd-1' }),
    ];
    const kept = compactEvents(events);
    expect([...heldInFull(kept, undefined)].sort()).toEqual([...heldInFull(events, undefined)].sort());
    expect([...heldInFull(kept, undefined)]).toEqual(['src/x.ts']);
    expect(kept.filter((e) => e.t === 'decision').length).toBe(1);
    expect(kept.filter((e) => e.t === 'touch' && (e.p as Touch).path === 'src/x.ts').length).toBe(2); // once before the compaction, once after
  });

  it('reports a hook failure once per session, whatever counts it carries', () => {
    mkdirSync(home, { recursive: true });
    expect(firstReport('s-1', 'decisions.ctx:198: bad line')).toBe(true);
    expect(firstReport('s-1', 'decisions.ctx:199: bad line')).toBe(false);
    expect(firstReport('s-2', 'decisions.ctx:198: bad line')).toBe(true);
    expect(firstReport('s-1', 'something else')).toBe(true);
  });
});

describe('session state shared by a session’s hooks', () => {
  let home: string;
  let before: string | undefined;
  beforeEach(() => {
    before = process.env.CTX_HOME;
    home = mkdtempSync(join(tmpdir(), 'ctx-home-'));
    process.env.CTX_HOME = home;
  });
  afterEach(() => {
    if (before === undefined) delete process.env.CTX_HOME;
    else process.env.CTX_HOME = before;
  });

  it('keeps what each of two hooks running at once changed', () => {
    const root = mkdtempSync(join(tmpdir(), 'ctx-repo-'));
    // Both load the state before either saves, as a PreToolUse hook and the last call's PostToolUse do.
    const pre = new SessionState(root, 's-1');
    const post = new SessionState(root, 's-1');
    pre.data.graphAnnounced = true;
    pre.data.filesAnnounced = ['src/a.ts'];
    pre.save();
    post.data.filesAnnounced = ['src/b.ts'];
    post.data.readsRecorded = ['tu-1'];
    post.save();
    const now = new SessionState(root, 's-1');
    expect(now.data.graphAnnounced).toBe(true);
    expect(now.data.filesAnnounced).toEqual(['src/a.ts', 'src/b.ts']);
    expect(now.data.readsRecorded).toEqual(['tu-1']);
  });

  it('leaves no partial or temporary files behind', () => {
    const root = mkdtempSync(join(tmpdir(), 'ctx-repo-'));
    const s = new SessionState(root, 's-2');
    s.data.graphAnnounced = true;
    s.save();
    const dir = join(s.file, '..');
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('merges three ways: unchanged keeps the disk, lists and maps add and remove, scalars take the change', () => {
    const base = { blocks: 1, arm: 'on', list: ['a', 'b'], map: { x: 1, y: 2 }, flag: false };
    const mine = { blocks: 2, arm: 'on', list: ['b', 'c'], map: { x: 1, z: 3 }, flag: false };
    const theirs = { blocks: 1, arm: 'off', list: ['a', 'b', 'd'], map: { x: 9, y: 2, w: 4 }, flag: true };
    expect(mergeState(base, mine, theirs)).toEqual({
      blocks: 2,
      arm: 'off',
      list: ['b', 'd', 'c'],
      map: { x: 9, w: 4, z: 3 },
      flag: true,
    });
  });
});
