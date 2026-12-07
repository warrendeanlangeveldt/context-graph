import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { ctxHome, repoHash } from '../util/paths.js';
import type { Envelope, Touch } from './event.js';

/** Past this size a session's log is compacted on the next append. CTX_OBSERVATION_MAX_BYTES overrides it. */
export const DEFAULT_MAX_LOG_BYTES = 32 * 1024 * 1024;
/** Findings kept when a log is compacted: the most recent. */
const FINDINGS_KEPT = 500;

/**
 * Append-only per-session observation log under the user's ctx home (design spec §8.3). It is read line by
 * line, never as one string, and compacted once it passes a size: a lead session can run for days, and a
 * log read whole on every tool call gets slower each call until Node can't hold it at all.
 */
export class ObservationStore {
  readonly dir: string;
  readonly file: string;

  constructor(readonly root: string, readonly session: string) {
    this.dir = join(ctxHome(), 'observations', repoHash(root));
    this.file = join(this.dir, `${sanitize(session)}.jsonl`);
  }

  append(env: Envelope): void {
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.file, JSON.stringify(env) + '\n', 'utf8');
    let size = 0;
    try { size = statSync(this.file).size; } catch { return; }
    if (size > maxLogBytes()) this.compact();
  }

  readAll(): Envelope[] {
    const out: Envelope[] = [];
    eachLine(this.file, (line) => {
      try { out.push(JSON.parse(line) as Envelope); } catch { /* a torn line from a concurrent writer; skip */ }
    });
    return out;
  }

  /**
   * Rewrites the log as what readers still need, in order: each distinct touch or edit once (its last
   * occurrence, so the strongest mode per path and the last direct read stay where they were), the last
   * compaction, the session and decision events, the last coverage record and injection per path without
   * its rendered text, and the latest findings. One hook compacts at a time; lines appended while it runs
   * are carried over before the rename.
   */
  compact(): void {
    const lock = `${this.file}.compacting`;
    let fd: number;
    try { fd = openSync(lock, 'wx'); } catch {
      // A lock left by a hook that died mid-compaction is cleared, so the next append can compact.
      try { if (Date.now() - statSync(lock).mtimeMs > 60_000) unlinkSync(lock); } catch { /* gone */ }
      return;
    }
    try {
      let end = 0;
      try { end = statSync(this.file).size; } catch { return; }
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, '', 'utf8');
      let batch: string[] = [];
      const flush = (): void => { if (batch.length) { appendFileSync(tmp, batch.join(''), 'utf8'); batch = []; } };
      // Streamed, three passes, so a log of any size compacts in bounded memory.
      compactStream((fn) => eachLine(this.file, (line) => {
        try { fn(JSON.parse(line) as Envelope); } catch { /* torn */ }
      }, 0, end), (e) => { batch.push(JSON.stringify(e) + '\n'); if (batch.length >= 2000) flush(); });
      flush();
      // What other hooks appended while this one compacted is kept, whole lines only.
      const now = statSync(this.file).size;
      if (now > end) {
        const tail: string[] = [];
        eachLine(this.file, (l) => tail.push(l), end);
        if (tail.length) appendFileSync(tmp, tail.map((l) => l + '\n').join(''), 'utf8');
      }
      renameSync(tmp, this.file);
    } finally {
      closeSync(fd);
      try { unlinkSync(lock); } catch { /* already gone */ }
    }
  }

  /** This session's running cost counters (TOK-5), beside its log; compaction never touches them. */
  get costFile(): string { return this.file.replace(/\.jsonl$/, '.cost.json'); }

  /**
   * Adds to one of the session's cost counters: what Context Graph put in an agent's context, the steps it
   * asked an agent to take, and the reads a card saved. Kept apart from the log so `ctx status` reads a few
   * numbers per session, and so they survive compaction.
   */
  count(key: CostKey, tokens = 0, n = 1): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      let now: CostCounters = {};
      try { now = JSON.parse(readFileSync(this.costFile, 'utf8')) as CostCounters; } catch { now = {}; }
      const c = now[key] ?? { n: 0, tokens: 0 };
      now[key] = { n: c.n + n, tokens: c.tokens + tokens };
      const tmp = `${this.costFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      writeFileSync(tmp, JSON.stringify(now), 'utf8');
      renameSync(tmp, this.costFile);
    } catch { /* a count is never worth failing a hook for */ }
  }

  costs(): CostCounters {
    try { return JSON.parse(readFileSync(this.costFile, 'utf8')) as CostCounters; } catch { return {}; }
  }

  static sessions(root: string): { session: string; file: string; mtime: Date; size: number }[] {
    const dir = join(ctxHome(), 'observations', repoHash(root));
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => {
        const st = statSync(join(dir, f));
        return { session: f.replace(/\.jsonl$/, ''), file: join(dir, f), mtime: st.mtime, size: st.size };
      })
      .sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
  }
}

/**
 * What the cost counters count (TOK-5). `inject:*`: tokens a hook put in an agent's context, by event.
 * `step:*`: model steps Context Graph asked an agent for: a decision or card it recorded (with the tokens it
 * wrote), an edit refused until it read more, a turn end held. `saved:read`: a full read a fresh card stood
 * in for, with the file's tokens. `background:*`: decisions and cards the card writer recorded, no agent step.
 */
export type CostKey =
  | 'inject:session' | 'inject:tool' | 'inject:prompt' | 'inject:stop'
  | 'step:record' | 'step:card' | 'step:refusal' | 'step:block'
  | 'saved:read' | 'background:record' | 'background:card';
export type CostCounters = Partial<Record<CostKey, { n: number; tokens: number }>>;

export interface PendingEntry {
  path: string;
  symbol?: string;
  constraints: string[];
  since: string;
  /** Legacy: the decision id that was next when the edit was noted (numeric ids only). */
  sinceId?: string;
  /** Decisions already on this path when the edit was noted: any other decision on it settles the entry, whoever records it. */
  known?: string[];
  /** The tool call that first noted this edit; if that call fails, the edit never happened. */
  toolUseId?: string;
  /**
   * Noted before the tool ran. It becomes real only when the same call completes: another hook may refuse
   * the call, and then no edit happened. Unconfirmed entries are dropped when the turn ends.
   */
  provisional?: boolean;
}

/** A file this agent edited, which owes its card until the card matches the file's content. */
export interface CardOwed { path: string; since: string }

export interface SessionStateData {
  pending: Record<string, PendingEntry>;
  blocks: number;
  lastPendingKey: string;
  arm: 'on' | 'off';
  /** Whether the arm was decided for this session; random assignment happens once. */
  armSet?: boolean;
  /** The session has been told a graph exists; set at start, or on the first hook after a mid-session bootstrap. */
  graphAnnounced?: boolean;
  /** Modules whose card this session has already seen, by id. */
  modulesAnnounced?: string[];
  /** Files whose decision history this session has been shown, by path. */
  filesAnnounced?: string[];
  /** The context last injected before an edit of each file, by path, as a hash: the same again isn't. */
  slicesShown?: Record<string, string>;
  /** The pending set this session has already been nudged about, so the ask is not repeated on every tool call. */
  nudgedKey?: string;
  /** Ancestor pids of the hook process, so the MCP server and shell commands under the same harness can find this session. */
  pids?: number[];
  /** Where the harness's shell currently is, when it keeps its working directory between calls. */
  shellCwd?: string;
  delegations: Record<string, { agentType?: string; since: string }>;
  /** Tool calls whose reads were recorded when the call started, so completion does not record them twice. */
  readsRecorded?: string[];
  /** Files edited by this agent whose card is not yet written or brought up to date. */
  cardsOwed?: Record<string, CardOwed>;
  /** The agent committed with decisions owed: the next tool call asks for them, once (TOK-3). */
  askAfterCommit?: boolean;
}

/**
 * Small mutable state for the recorder: pending nodes, the Stop loop guard, and what has been shown.
 * One file per agent: the main session's, and one per subagent. Parallel agents each have their own
 * context window, so each is owed its own cards and histories, owes its own decisions, and never
 * overwrites another's state. A subagent takes the session's arm, which is decided once.
 */
export class SessionState {
  readonly file: string;
  data: SessionStateData;
  /** The state as this hook loaded it, so a save writes back only what this hook changed. */
  private loaded: Record<string, unknown>;

  constructor(readonly root: string, readonly session: string, readonly agent?: string) {
    const dir = join(ctxHome(), 'state', repoHash(root));
    this.file = join(dir, `${sanitize(session)}${agent ? `@${sanitize(agent)}` : ''}.json`);
    this.data = { pending: {}, blocks: 0, lastPendingKey: '', arm: 'on', delegations: {} };
    const load = (file: string): Partial<SessionStateData> | undefined => {
      if (!existsSync(file)) return undefined;
      try { return JSON.parse(readFileSync(file, 'utf8')) as Partial<SessionStateData>; } catch { return undefined; }
    };
    const own = load(this.file);
    if (own) this.data = { ...this.data, ...own };
    else if (agent) {
      const main = load(join(dir, `${sanitize(session)}.json`));
      if (main?.armSet) { this.data.arm = main.arm ?? 'on'; this.data.armSet = true; }
    }
    this.loaded = JSON.parse(JSON.stringify(this.data)) as Record<string, unknown>;
  }

  /**
   * Writes back what this hook changed since it loaded, onto the state as it is now. A session's hooks run
   * at once (an asynchronous completion hook beside the next call's, the lead's beside its lanes'), so a
   * whole-file write would undo another hook's change: a flag saying the graph was announced, or a file
   * whose history was shown, and the session would be told again. The file is replaced in one rename, so
   * no hook ever reads half of it.
   */
  save(): void {
    mkdirSync(join(this.file, '..'), { recursive: true });
    let now: Record<string, unknown> = {};
    try { now = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, unknown>; } catch { now = {}; }
    // A key the file doesn't have yet (a new file, a default) stands as this hook loaded it.
    const merged = mergeState(this.loaded, this.data as unknown as Record<string, unknown>, { ...this.loaded, ...now });
    const tmp = `${this.file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
    renameSync(tmp, this.file);
    this.data = merged as unknown as SessionStateData;
    this.loaded = JSON.parse(JSON.stringify(merged)) as Record<string, unknown>;
  }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A three-way merge of session state: `base` as this hook loaded it, `mine` as it leaves it, `theirs` as it
 * is on disk now. What this hook left unchanged keeps the disk's value. A list takes the disk's, less what
 * this hook removed, plus what it added; a map does the same key by key; anything else takes this hook's.
 */
export function mergeState(base: Record<string, unknown>, mine: Record<string, unknown>, theirs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...theirs };
  for (const key of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    const b = base[key];
    const m = mine[key];
    if (same(b, m)) continue;
    const t = theirs[key];
    if (Array.isArray(m) && (Array.isArray(t) || t === undefined)) {
      const before = Array.isArray(b) ? b : [];
      const removed = before.filter((x) => !m.some((y) => same(x, y)));
      const added = m.filter((x) => !before.some((y) => same(x, y)));
      const kept = (Array.isArray(t) ? t : []).filter((x) => !removed.some((y) => same(x, y)));
      out[key] = [...kept, ...added.filter((x) => !kept.some((y) => same(x, y)))];
    } else if (isRecord(m) && (isRecord(t) || t === undefined)) {
      out[key] = mergeState(isRecord(b) ? b : {}, m, isRecord(t) ? t : {});
    } else if (m === undefined) delete out[key];
    else out[key] = m;
  }
  return out;
}

function sanitize(s: string): string {
  return s.replace(/[^A-Za-z0-9_.-]/g, '_');
}

/**
 * Whether `message` is new for this session, noting it if so. A hook that fails fails open, and says so
 * once per session for each distinct failure: the same error on every tool call buries the agent's work
 * and tells it nothing new. Digits are ignored, so a count or a size that changes doesn't make it new.
 */
export function firstReport(session: string, message: string): boolean {
  const dir = join(ctxHome(), 'hook-errors');
  const file = join(dir, `${sanitize(session || 'unknown')}.json`);
  const key = message.replace(/\d+/g, '#').slice(0, 300);
  let seen: string[] = [];
  try { seen = JSON.parse(readFileSync(file, 'utf8')) as string[]; } catch { seen = []; }
  if (seen.includes(key)) return false;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify([...seen, key]), 'utf8');
  } catch { /* can't note it: report it anyway */ }
  return true;
}

function maxLogBytes(): number {
  const n = Number(process.env.CTX_OBSERVATION_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_LOG_BYTES;
}

/** Calls `fn` with each non-empty line of `file` from byte `start` to `end`, a chunk at a time. */
export function eachLine(file: string, fn: (line: string) => void, start = 0, end = Infinity): void {
  let fd: number;
  try { fd = openSync(file, 'r'); } catch { return; }
  try {
    const buf = Buffer.alloc(1 << 20);
    const dec = new StringDecoder('utf8');
    let pos = start;
    let rest = '';
    for (;;) {
      const want = Math.min(buf.length, end - pos);
      if (want <= 0) break;
      const n = readSync(fd, buf, 0, want, pos);
      if (n <= 0) break;
      pos += n;
      const lines = (rest + dec.write(buf.subarray(0, n))).split('\n');
      rest = lines.pop() ?? '';
      for (const l of lines) if (l.trim()) fn(l);
    }
    rest += dec.end();
    // A last line without its newline may still be being written; one that parses is whole.
    if (rest.trim()) fn(rest);
  } finally {
    closeSync(fd);
  }
}

/**
 * What a compacted log keeps of `events`, in their order. Readers ask which paths an agent touched and how
 * (read-before-edit, coverage), since the last compaction; whether a slice was injected for a path; the
 * last coverage per path (the gate); sessions and decisions (the mod, the benchmark); and recent findings.
 * A read whose call failed never reached the context, so it is kept as a failed touch.
 */
export function compactEvents(events: Envelope[]): Envelope[] {
  const out: Envelope[] = [];
  compactStream((fn) => events.forEach(fn), (e) => out.push(e));
  return out;
}

/**
 * `compactEvents` over a source read three times: what failed and where the last compaction is, the last
 * occurrence of each kept key, then the events to keep. Memory grows with distinct paths, not log size.
 */
export function compactStream(source: (fn: (e: Envelope) => void) => void, emit: (e: Envelope) => void): void {
  const failed = new Set<string>();
  let lastCompact = -1;
  let findingsTotal = 0;
  let i = 0;
  source((e) => {
    if (e.t === 'compact') lastCompact = i;
    if (e.t === 'finding') findingsTotal++;
    if ((e.t === 'touch' || e.t === 'edit') && (e.p as Touch).mode === 'failed' && (e.p as Touch).toolUseId) failed.add((e.p as Touch).toolUseId!);
    i++;
  });
  const shape = (e: Envelope, at: number): { key?: string; e: Envelope } => {
    if (e.t === 'touch' || e.t === 'edit') {
      let t = e.p as Touch;
      if (t.toolUseId && failed.has(t.toolUseId)) {
        const { toolUseId: _gone, ...rest } = t;
        t = { ...rest, mode: 'failed' };
        e = { ...e, p: t };
      }
      return { e, key: [e.t, t.agent ?? '', t.origin, t.path, t.mode, t.range?.join(':') ?? '', at > lastCompact ? 'after' : 'before'].join('|') };
    }
    if (e.t === 'compact') return { e, key: 'compact' };
    if (e.t === 'coverage') return { e, key: `coverage|${(e.p as { path: string }).path}` };
    if (e.t === 'slice' || e.t === 'card' || e.t === 'history') {
      const p = e.p as { path?: string; module?: string };
      return { e: { ...e, p: { ...p, rendered: '' } }, key: `${e.t}|${p.path ?? ''}|${p.module ?? ''}` };
    }
    return { e };
  };
  const last = new Map<string, number>();
  i = 0;
  source((e) => { const { key } = shape(e, i); if (key !== undefined) last.set(key, i); i++; });
  i = 0;
  let findings = 0;
  source((raw) => {
    const at = i++;
    const { key, e } = shape(raw, at);
    if (key !== undefined) { if (last.get(key) === at) emit(e); return; }
    if (e.t === 'finding' && ++findings <= findingsTotal - FINDINGS_KEPT) return;
    emit(e);
  });
}
