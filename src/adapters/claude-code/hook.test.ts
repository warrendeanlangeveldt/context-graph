import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CoverageRecord } from '../../observe/coverage.js';
import type { Envelope } from '../../observe/event.js';
import { ObservationStore } from '../../observe/store.js';
import { repoHash } from '../../util/paths.js';
import { runClaudeHook, type HookInput } from './hook.js';

const GRAPH = `
M api/src/core/orch/** L:orch
M api/src/core/**      L:core
L L:orch Orchestration
L L:core Engine
C C:pure Engine never depends on impls
E L:orch in L:core
E L:core impl C:pure
K G orch.events L:orch state via events only
K E boundary.core L:core never imports impls test:api/boundary.test.ts
A bb api/src/core/orch/bb.ts
`;

const BB = `import { helper } from '../helper.js';

export class Blackboard {
  applyEvent(e: string): void {
    helper(e);
  }
}
`;

describe('Claude Code hook adapter, end to end on a temporary repository', () => {
  let repo: string;
  let home: string;
  const prev = { CTX_HOME: process.env.CTX_HOME, CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR, CTX_GRAPH_DIR: process.env.CTX_GRAPH_DIR };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'ctx-repo-'));
    home = mkdtempSync(join(tmpdir(), 'ctx-home-'));
    process.env.CTX_HOME = home;
    process.env.CLAUDE_PROJECT_DIR = repo;
    delete process.env.CTX_GRAPH_DIR;
    execFileSync('git', ['init', '-q', '-b', 'feature/test'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repo });
    mkdirSync(join(repo, 'api/src/core/orch'), { recursive: true });
    mkdirSync(join(repo, '.ctx'));
    writeFileSync(join(repo, '.ctx/graph.ctx'), GRAPH);
    // These cases are about slices, histories, cards and decisions as they are asked for at the turn end
    // (demand = "block") and the module card (hydrate_on_touch off); the read-before-edit loop and the
    // background defaults have their own suites.
    writeFileSync(join(repo, '.ctx/config.toml'), '[record]\ndemand = "block"\n[slice]\nhydrate_on_touch = false\n[enforce]\nread_before_edit = "off"\ndependencies = "off"\ncards = "off"\n');
    writeFileSync(join(repo, '.ctx/decisions.ctx'), 'D d-0001 2026-09-08 w/claude aaaaaaa main api/src/core/orch/bb.ts ->K orch.events applyEvent takes the event, never the workspace, so a replay cannot double-apply\n');
    writeFileSync(join(repo, 'api/boundary.test.ts'), '');
    writeFileSync(join(repo, 'api/src/core/orch/bb.ts'), BB);
    writeFileSync(join(repo, 'api/src/core/helper.ts'), 'export const helper = (e: string): void => {};\n');
    writeFileSync(join(repo, 'api/src/core/caller.ts'), "import { Blackboard } from './orch/bb.js';\nnew Blackboard();\n");
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  const base = (): Pick<HookInput, 'session_id' | 'cwd'> => ({ session_id: 'sess-1', cwd: repo });
  const events = (): Envelope[] => new ObservationStore(repo, 'sess-1').readAll();

  it('notes the hook process ancestry once, so the MCP server and shell commands can find the session', async () => {
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    const state = JSON.parse(readFileSync(join(home, 'state', repoHash(repo), 'sess-1.json'), 'utf8')) as { pids?: number[] };
    expect(state.pids?.[0]).toBe(process.ppid);
  });

  it('follows a shell that keeps its directory between calls, believes the harness when it resets it, and prefers a path that exists', async () => {
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'cd api' }, tool_response: { stdout: '' } });
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'cat src/core/helper.ts' }, tool_response: { stdout: 'x' } });
    // Written from the shell's view, but the file only exists against the session root: the one that exists wins.
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'head -3 api/src/core/caller.ts' }, tool_response: { stdout: 'x' } });
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' }, tool_response: { stdout: `${repo}/api\nShell cwd was reset to ${repo}` } });
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'cat api/src/core/helper.ts' }, tool_response: { stdout: 'x' } });
    const paths = events().filter((e) => e.t === 'touch').map((e) => (e.p as { path: string }).path);
    expect(paths).toEqual(['api/src/core/helper.ts', 'api/src/core/caller.ts', 'api/src/core/helper.ts']);
  });

  it('a shell edit that fails owes nothing, and one the harness reports as non-zero counts as failed too', async () => {
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    const script = "python3 - <<'PY'\np='api/src/core/orch/bb.ts'\ns=open(p).read()\nopen(p,'w').write(s)\nPY";
    await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'tu-1', tool_input: { command: script } });
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_use_id: 'tu-1', tool_input: { command: script }, tool_response: { stderr: 'FileNotFoundError' } });
    const stop1 = await runClaudeHook({ ...base(), hook_event_name: 'Stop', stop_hook_active: false });
    expect(stop1.stdout).toBeUndefined();
    await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'tu-2', tool_input: { command: script } });
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'tu-2', tool_input: { command: script }, tool_response: { exit_code: 1, stderr: 'boom' } });
    expect(events().filter((e) => e.t === 'edit')).toEqual([]);
    expect(events().filter((e) => (e.p as { mode?: string }).mode === 'failed').length).toBeGreaterThan(0);
    const stop2 = await runClaudeHook({ ...base(), hook_event_name: 'Stop', stop_hook_active: false });
    expect(stop2.stdout).toBeUndefined();
  });

  it('keeps paths outside the repository as sightings, never edits, and ignores /dev/null', async () => {
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: `cat ${repo}/api/src/core/helper.ts > /dev/null; cat /etc/hosts > /private/tmp/scratch/notes.txt` } });
    const seen = events().filter((e) => e.t === 'touch' || e.t === 'edit').map((e) => ({ t: e.t, ...(e.p as { path: string; mode: string }) }));
    expect(seen.some((x) => x.path === '/dev/null')).toBe(false);
    expect(seen.find((x) => x.path === 'api/src/core/helper.ts')?.mode).toBe('full');
    expect(seen.find((x) => x.path === '/private/tmp/scratch/notes.txt')).toMatchObject({ t: 'touch', mode: 'external' });
    expect(seen.find((x) => x.path === '/etc/hosts')).toMatchObject({ t: 'touch', mode: 'external' });
  });

  it('asks for the owed decision on the next tool call, and only holds the turn if it never comes', async () => {
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts'), old_string: 'helper(e);', new_string: 'helper(e); this.n++;' } });
    // The next tool call carries the ask, without blocking anything.
    const next = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } });
    const text = (JSON.parse(next.stdout!) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    expect(text).toContain('owes a decision');
    expect(text).toContain('api/src/core/orch/bb.ts#Blackboard  [orch.events, boundary.core]');
    // Not repeated on every call thereafter.
    const after = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm run build' } });
    expect(after.stdout ?? '').not.toContain('owes a decision');
    // Ignored, so the turn end still asks, and says it is the demand rather than a failure.
    const stop = await runClaudeHook({ ...base(), hook_event_name: 'Stop', stop_hook_active: false });
    const reason = (JSON.parse(stop.stdout!) as { decision: string; reason: string }).reason;
    expect(reason.split('\n')[0]).toBe('Context Graph is asking for a decision before this turn ends. This is the demand working, not a failure.');
  });

  it('with the demand off, the gap is recorded as a finding and the turn is never held', async () => {
    writeFileSync(join(repo, '.ctx/config.toml'), '[record]\ndemand = false\n[enforce]\nread_before_edit = "off"\ndependencies = "off"\ncards = "off"\n');
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts'), old_string: 'helper(e);', new_string: 'helper(e); this.n++;' } });
    const next = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } });
    expect(next.stdout ?? '').not.toContain('owes a decision');
    const stop = await runClaudeHook({ ...base(), hook_event_name: 'Stop', stop_hook_active: false });
    expect(stop.stdout).toBeUndefined();
    expect(events().some((e) => e.t === 'finding' && (e.p as { rule: string }).rule === 'no-decision')).toBe(true);
  });

  it('hands a file its recorded decisions before a read puts its text in context, once, and only when it has any', async () => {
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    const read = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts') } });
    const out = (JSON.parse(read.stdout!) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    expect(out).toContain('read bb');
    expect(out).toContain('decided  d-0001 09-08 w/claude  applyEvent takes the event, never the workspace');
    // The module card rides along the first time too; the history is the file-specific half.
    expect(out).toContain('module L:orch');
    const ev = events().find((e) => e.t === 'history');
    expect((ev!.p as { path: string; decisions: string[] })).toMatchObject({ path: 'api/src/core/orch/bb.ts', decisions: ['d-0001'] });

    // Read it again: nothing. Read a file with no decisions: nothing.
    const again = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts') } });
    expect(again.stdout).toBeUndefined();
    const plain = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(repo, 'api/src/core/helper.ts') } });
    expect(JSON.parse(plain.stdout!).hookSpecificOutput.additionalContext).not.toContain('read ');
    // A repository-wide grep has no one file to answer for.
    expect(events().filter((e) => e.t === 'history')).toHaveLength(1);
    await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'applyEvent' } });
    expect(events().filter((e) => e.t === 'history')).toHaveLength(1);
  });

  it('does not repeat the history inside the slice when the same call is an edit', async () => {
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    const pre = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts'), old_string: 'helper(e);', new_string: 'helper(e); this.n++;' } });
    const out = (JSON.parse(pre.stdout!) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    expect(out).toContain('last   d-0001');
    expect(out).not.toContain('read bb');
    expect(events().filter((e) => e.t === 'history')).toHaveLength(0);
  });

  it('hands over a module card the first time the session reads or greps under a module, once per module', async () => {
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    const grep = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'applyEvent', path: join(repo, 'api/src/core/orch') } });
    const card = (JSON.parse(grep.stdout!) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    expect(card.split('\n')[0]).toBe('module L:orch  Orchestration  in L:core  impl C:pure');
    expect(card).toContain('[G orch.events]');
    expect(card).toContain('  inherits 1 rule from L:core: boundary.core');
    expect(card).toContain('hydrate L:orch for callers, history, and what this session already holds');
    // Same module again: no second card, though the file's own history still arrives once.
    const again = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts') } });
    const againText = (JSON.parse(again.stdout!) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    expect(againText).toContain('read bb');
    expect(againText).not.toContain('module L:');
    const core = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(repo, 'api/src/core/helper.ts') } });
    expect((JSON.parse(core.stdout!) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext.split('\n')[0]).toBe('module L:core  Engine  impl C:pure');
    const cards = events().filter((e) => e.t === 'card').map((e) => (e.p as { module: string }).module);
    expect(cards).toEqual(['L:orch', 'L:core']);
    // An edit's slice covers its module, so no card follows for it.
    const pre = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts'), old_string: 'x', new_string: 'y' } });
    expect((JSON.parse(pre.stdout!) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext).not.toContain('module L:');
  });

  it('announces a graph that appears after the session started, once', async () => {
    const graphText = readFileSync(join(repo, '.ctx/graph.ctx'), 'utf8');
    rmSync(join(repo, '.ctx'), { recursive: true });
    const start = await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    expect(start.stdout).toContain('no graph for this repository');
    mkdirSync(join(repo, '.ctx'));
    writeFileSync(join(repo, '.ctx/graph.ctx'), graphText);
    const first = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } });
    const out = JSON.parse(first.stdout!) as { hookSpecificOutput: { additionalContext: string } };
    expect(out.hookSpecificOutput.additionalContext).toContain('Context Graph became active during this session');
    expect(out.hookSpecificOutput.additionalContext).toContain('bb = api/src/core/orch/bb.ts');
    const second = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(second.stdout).toBeUndefined();
  });

  it('gives an agent a file\'s context once while it is the same, and again after compaction', async () => {
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts') } });
    const edit = () => runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts'), old_string: 'helper(e);', new_string: 'helper(e); this.count++;' } });
    const context = (r: { stdout?: string }) => (r.stdout ? (JSON.parse(r.stdout) as { hookSpecificOutput: { additionalContext?: string } }).hookSpecificOutput.additionalContext ?? '' : '');
    expect(context(await edit())).toContain('[G orch.events]');
    expect(context(await edit())).not.toContain('[G orch.events]');
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'compact', source: 'compact' });
    expect(context(await edit())).toContain('[G orch.events]');
  });

  it('injects a slice before an edit, observes the edit with coverage, then demands a decision at Stop', async () => {
    const start = await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    expect(start.stdout).toMatch(/Context Graph \S+ is active/);
    expect(start.stdout).toContain('bb = api/src/core/orch/bb.ts');

    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'grep -rn applyEvent api/src' } });
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts'), offset: 3, limit: 4 } });

    const pre = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts'), old_string: 'helper(e);', new_string: 'helper(e); this.count++;' } });
    expect(pre.stdout).toBeDefined();
    const out = JSON.parse(pre.stdout!) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(out.hookSpecificOutput.additionalContext.split('\n')[0]).toBe('edit bb#Blackboard');
    expect(out.hookSpecificOutput.additionalContext).toContain('[E boundary.core]');
    expect(out.hookSpecificOutput.additionalContext).toContain('[G orch.events]');

    writeFileSync(join(repo, 'api/src/core/orch/bb.ts'), BB.replace('helper(e);', 'helper(e); this.count++;'));
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts'), old_string: 'helper(e);', new_string: 'helper(e); this.count++;' } });

    const evs = events();
    expect(evs.map((e) => e.t)).toEqual(['session', 'touch', 'touch', 'slice', 'edit', 'coverage', 'finding']);
    const cov = evs.find((e) => e.t === 'coverage')!.p as CoverageRecord;
    expect(cov.path).toBe('api/src/core/orch/bb.ts');
    expect(cov.slice_injected).toBe(true);
    expect(cov.loaded['api/src/core/orch/bb.ts']).toBe('edit');
    expect(cov.loaded['api/src']).toBe('grep');
    expect(cov.callers).toEqual(['api/src/core/caller.ts']);
    expect(cov.callers_loaded).toBe(0);
    expect(cov.applicable).toContain('orch.events');
    expect((evs.find((e) => e.t === 'finding')!.p as { rule: string }).rule).toBe('callers-dark');

    const stop1 = await runClaudeHook({ ...base(), hook_event_name: 'Stop' });
    const blocked = JSON.parse(stop1.stdout!) as { decision: string; reason: string };
    expect(blocked.decision).toBe('block');
    expect(blocked.reason).toContain('api/src/core/orch/bb.ts');
    expect(blocked.reason).toContain('orch.events');
  });

  it('records shell-driven edits and stays quiet in observe-only mode', async () => {
    writeFileSync(join(repo, '.ctx/config.toml'), '[slice]\nenabled = false\nhydrate_on_touch = false\n[enforce]\nread_before_edit = "off"\ndependencies = "off"\ncards = "off"\n');
    const start = await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    expect(start.stdout).toContain('observe-only');
    const pre = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts'), old_string: 'x', new_string: 'y' } });
    expect(pre.stdout).toBeUndefined();
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: "sed -i '' 's/helper/helper2/' api/src/core/orch/bb.ts" } });
    const evs = events();
    expect(evs.filter((e) => e.t === 'edit')).toHaveLength(1);
    expect(evs.some((e) => e.t === 'coverage')).toBe(true);
    const stop = await runClaudeHook({ ...base(), hook_event_name: 'Stop' });
    expect(stop.stdout).toBeUndefined();
  });

  it('attributes subagent touches and emits compaction', async () => {
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: join(repo, 'api/src/core/helper.ts') } });
    await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: join(repo, 'api/src/core/caller.ts') }, agent_id: 'agent-9', agent_type: 'Explore' });
    await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'compact' });
    const evs = events();
    const sub = evs.find((e) => e.t === 'touch' && (e.p as { origin: string }).origin === 'subagent');
    expect(sub).toBeDefined();
    const compact = evs.find((e) => e.t === 'compact')!.p as { paths: string[] };
    expect(compact.paths).toEqual(['api/src/core/helper.ts']);
    expect(evs.filter((e) => e.t === 'session').map((e) => (e.p as { kind: string }).kind)).toEqual(['start']);
  });
  it('keeps working on a session whose observation log has passed its limit, and brings the log back under it', async () => {
    const prevMax = process.env.CTX_OBSERVATION_MAX_BYTES;
    process.env.CTX_OBSERVATION_MAX_BYTES = String(1_000_000);
    try {
      await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
      await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts') } });
      // Days of a lead session: the same injections over and over, past the limit.
      const store = new ObservationStore(repo, 'sess-1');
      const line = JSON.stringify({ t: 'slice', ts: '2026-12-07T00:00:00Z', session: 'sess-1', who: 'w/claude', branch: 'main', harness: 'claude-code', p: { path: 'api/src/core/helper.ts', applicable: [], tokens: 900, rendered: 'x'.repeat(4000), dropped: [] } }) + '\n';
      appendFileSync(store.file, line.repeat(400));
      expect(statSync(store.file).size).toBeGreaterThan(1_000_000);
      const r = await runClaudeHook({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts'), old_string: 'helper(e);', new_string: 'helper(e); this.n++;' } });
      expect(r.exitCode).toBe(0);
      expect(statSync(store.file).size).toBeLessThan(1_000_000);
      const evs = events();
      const cov = evs.filter((e) => e.t === 'coverage').pop()!.p as CoverageRecord;
      expect(cov.path).toBe('api/src/core/orch/bb.ts');
      // The read from before the flood survives compaction.
      expect(evs.some((e) => e.t === 'touch' && (e.p as { path: string }).path === 'api/src/core/orch/bb.ts' && (e.p as { mode: string }).mode === 'full')).toBe(true);
    } finally {
      if (prevMax === undefined) delete process.env.CTX_OBSERVATION_MAX_BYTES; else process.env.CTX_OBSERVATION_MAX_BYTES = prevMax;
    }
  });
  it('a decisions file with a line it cannot read still serves every hook, and says so once per session', async () => {
    appendFileSync(join(repo, '.ctx/decisions.ctx'), 'D d-0002 2026-12-07 w/claude - main  ->K orch.events written with an empty node\n');
    const first = await runClaudeHook({ ...base(), hook_event_name: 'SessionStart', start_reason: 'startup' });
    expect(first.stdout).toMatch(/Context Graph \S+ is active/);
    expect(first.stderr).toContain('decisions.ctx:2: decision must carry -> after the node');
    const read = await runClaudeHook({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(repo, 'api/src/core/orch/bb.ts') } });
    // The good decision on the same file is still served; the notice is not repeated.
    expect(read.stdout).toContain('d-0001');
    expect(read.stderr).toBeUndefined();
  });
  it('asks for decisions on the real file when a tool names it from the root while the session is in a folder, and never for tool state', async () => {
    appendFileSync(join(repo, '.ctx/graph.ctx'), 'M .claude/** L:core\n');
    mkdirSync(join(repo, '.claude/state/lane-a'), { recursive: true });
    writeFileSync(join(repo, '.claude/code-kit.json'), '{}');
    writeFileSync(join(repo, '.claude/state/lane-a/spec-check.md'), '| req | status |\n');
    const inFolder = { ...base(), cwd: join(repo, 'api/src/core/orch') };
    await runClaudeHook({ ...inFolder, hook_event_name: 'SessionStart', start_reason: 'startup' });
    // Named from the project root, while the session sits in the file's own folder.
    const edit = { tool_name: 'Edit', tool_input: { file_path: 'api/src/core/orch/bb.ts', old_string: 'helper(e);', new_string: 'helper(e); this.n++;' } };
    await runClaudeHook({ ...inFolder, hook_event_name: 'PreToolUse', tool_use_id: 'tu-1', ...edit });
    await runClaudeHook({ ...inFolder, hook_event_name: 'PostToolUse', tool_use_id: 'tu-1', ...edit });
    // A lane's bookkeeping, written by the shell and by the edit tools.
    const state = { tool_name: 'Write', tool_input: { file_path: join(repo, '.claude/state/lane-a/spec-check.md'), content: '| req | done |\n' } };
    const pre = await runClaudeHook({ ...inFolder, hook_event_name: 'PreToolUse', tool_use_id: 'tu-2', ...state });
    expect(pre.stdout ?? '').not.toContain('spec-check.md');
    await runClaudeHook({ ...inFolder, hook_event_name: 'PostToolUse', tool_use_id: 'tu-2', ...state });
    await runClaudeHook({ ...inFolder, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: `echo done > ${join(repo, '.claude/state/lane-a/report.md')}` }, tool_response: { stdout: '' } });
    const stop = await runClaudeHook({ ...inFolder, hook_event_name: 'Stop', stop_hook_active: false });
    const reason = (JSON.parse(stop.stdout!) as { reason: string }).reason;
    expect(reason).toContain('  api/src/core/orch/bb.ts');
    expect(reason).not.toContain('orch/api/src');
    expect(reason).not.toContain('.claude/state');
  });
});
