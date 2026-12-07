import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Graph } from '../graph/graph.js';
import { parseText } from '../graph/parse.js';
import type { DRecord } from '../graph/records.js';
import { roundTripProblem } from '../graph/write.js';
import { SessionState } from '../observe/store.js';
import { RecordError, Recorder } from './recorder.js';

const GRAPH = `
M config/**   L:config
M src/**      L:app
M **          L:repo
L L:repo Repository
L L:config Configuration
L L:app Application
C C:safe Nothing secret leaves the machine
E L:config in L:repo
E L:app in L:repo
K G config.no-secrets-in-tree L:repo no secrets are committed to the tree
K G app.events L:app state changes go through events
`;

describe('every decision record accepts reads back as the same decision', () => {
  let dir: string;
  const prevHome = process.env.CTX_HOME;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ctx-graph-'));
    process.env.CTX_HOME = mkdtempSync(join(tmpdir(), 'ctx-home-'));
    writeFileSync(join(dir, 'graph.ctx'), GRAPH);
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.CTX_HOME; else process.env.CTX_HOME = prevHome;
  });

  const recorder = (): { g: Graph; r: Recorder } => {
    const g = Graph.load(dir);
    return { g, r: new Recorder(g, new SessionState(dir, 's1')) };
  };
  const base = { who: 'tester/claude', branch: 'lane/one' };

  const shapes: { name: string; node: string; serves: string; overrides?: string; text: string }[] = [
    { name: 'a file serving a rule id with a dot', node: 'config/env.ts', serves: 'config.no-secrets-in-tree', text: 'reads the key from the environment, never from a file' },
    { name: 'a symbol', node: 'src/bus.ts#publish', serves: 'app.events', text: 'publish is the only writer' },
    { name: 'a module', node: 'L:config', serves: 'config.no-secrets-in-tree', text: 'the whole module loads secrets at runtime' },
    { name: 'a concept', node: 'src/bus.ts', serves: 'C:safe', text: 'payloads are redacted before they are logged' },
    { name: 'a concept named without its prefix', node: 'src/bus.ts', serves: 'safe', text: 'payloads are redacted' },
    { name: 'an override', node: 'src/legacy.ts', serves: 'C:safe', overrides: 'app.events', text: 'the legacy path writes state directly until it is retired' },
    { name: 'text with extra whitespace and arrows in it', node: 'src/a.ts', serves: 'app.events', text: '  keeps ->K and !K   out of the\nfields  ' },
  ];

  for (const s of shapes) {
    it(`${s.name}`, () => {
      const { r } = recorder();
      const out = r.record({ ...base, node: s.node, serves: s.serves, text: s.text, ...(s.overrides ? { overrides: s.overrides } : {}) });
      const lines = readFileSync(join(dir, 'decisions.ctx'), 'utf8').trim().split('\n');
      const back = parseText(lines[lines.length - 1]!)[0] as DRecord;
      const { line: _a, file: _b, ...wrote } = out.decision;
      const { line: _c, file: _d, ...read } = back;
      expect(read).toEqual(wrote);
      // And a fresh load of the graph holds it.
      const again = Graph.load(dir);
      expect(again.loadFindings).toEqual([]);
      expect(again.decisions.get(out.decision.id)?.node).toBe(out.decision.node);
    });
  }

  it('refuses the repository root as a node, and says which module to use instead', () => {
    const { r } = recorder();
    for (const node of ['', '.', '  ']) {
      expect(() => r.record({ ...base, node, serves: 'config.no-secrets-in-tree', text: 'x' })).toThrow(RecordError);
    }
    try { r.record({ ...base, node: '', serves: 'config.no-secrets-in-tree', text: 'x' }); } catch (e) {
      expect((e as Error).message).toContain('record it on the module config.no-secrets-in-tree is attached to: L:repo');
    }
    expect(() => readFileSync(join(dir, 'decisions.ctx'), 'utf8')).toThrow();
  });

  it('refuses a node with a space and text that would read back as an override', () => {
    const { r } = recorder();
    expect(() => r.record({ ...base, node: 'src/my file.ts', serves: 'app.events', text: 'x' })).toThrow(/contains a space/);
    expect(() => r.record({ ...base, node: 'src/a.ts', serves: 'app.events', text: '!important: kept' })).toThrow(/reads back the same/);
  });

  it('writes a who or branch with spaces as one field', () => {
    const { r } = recorder();
    const out = r.record({ who: 'jo smith/claude', branch: 'my branch', node: 'src/a.ts', serves: 'app.events', text: 'x' });
    expect(out.decision.who).toBe('jo-smith/claude');
    expect(out.decision.branch).toBe('my-branch');
    expect(Graph.load(dir).loadFindings).toEqual([]);
  });

  it('the writer itself never appends a line it could not read back', () => {
    const bad: DRecord = { kind: 'D', id: 'd-1', date: '2026-12-07', who: 'w/claude', sha: '-', branch: 'main', node: '', serves: 'config.no-secrets-in-tree', text: 'x', line: 0 };
    expect(roundTripProblem(bad)).toMatch(/decision must carry -> after the node, got config.no-secrets-in-tree/);
  });

  it('a graph whose decisions file has a bad line loads, skips it, and reports it as a finding', () => {
    writeFileSync(join(dir, 'decisions.ctx'), 'D d-0001 2026-12-07 w/claude - main src/a.ts ->K app.events kept\n');
    appendFileSync(join(dir, 'decisions.ctx'), 'D d-0002 2026-12-07 w/claude - main  ->K config.no-secrets-in-tree written with an empty node\n');
    const g = Graph.load(dir);
    expect(g.decisions.has('d-0001')).toBe(true);
    expect(g.decisions.has('d-0002')).toBe(false);
    expect(g.validate()).toEqual(expect.arrayContaining([expect.objectContaining({ rule: 'parse', level: 'error', line: 2 })]));
  });
});
