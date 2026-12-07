import type { RepoContext } from '../core/context.js';
import { ObservationStore, type CostCounters, type CostKey } from '../observe/store.js';
import { latestSession, openFromArgs, str, type Args } from './main.js';

/**
 * `ctx status` (TOK-5, docs/specs/11-tokens.md): what Context Graph cost a session against what it saved,
 * from the counters the hooks, the MCP server and the CLI keep as they act. Spent: every token a hook put
 * in an agent's context, and every decision and card an agent wrote because it was asked. Saved: each full
 * read a fresh card stood in for, at the file's size. The steps it asked for (edits refused until a read,
 * turn ends held) are counted beside the tokens: each costs a model turn, which no count of tokens shows.
 */
export interface CostReport {
  sessions: string[];
  injected: { total: number; session: number; tool: number; prompt: number; stop: number };
  written: { decisions: number; cards: number; tokens: number };
  steps: { refusals: number; blocks: number; records: number; cards: number };
  saved: { reads: number; tokens: number };
  background: { decisions: number; cards: number };
  /** Saved minus spent, in tokens: above zero, Context Graph paid for itself. */
  net: number;
}

export function costReport(ctx: RepoContext, sessions: string[]): CostReport {
  const sum: CostCounters = {};
  for (const s of sessions) {
    const c = new ObservationStore(ctx.root, s).costs();
    for (const [k, v] of Object.entries(c) as [CostKey, { n: number; tokens: number }][]) {
      const now = sum[k] ?? { n: 0, tokens: 0 };
      sum[k] = { n: now.n + v.n, tokens: now.tokens + v.tokens };
    }
  }
  const t = (k: CostKey): number => sum[k]?.tokens ?? 0;
  const n = (k: CostKey): number => sum[k]?.n ?? 0;
  const injected = { session: t('inject:session'), tool: t('inject:tool'), prompt: t('inject:prompt'), stop: t('inject:stop'), total: 0 };
  injected.total = injected.session + injected.tool + injected.prompt + injected.stop;
  const written = { decisions: n('step:record'), cards: n('step:card'), tokens: t('step:record') + t('step:card') };
  const saved = { reads: n('saved:read'), tokens: t('saved:read') };
  return {
    sessions,
    injected,
    written,
    steps: { refusals: n('step:refusal'), blocks: n('step:block'), records: n('step:record'), cards: n('step:card') },
    saved,
    background: { decisions: n('background:record'), cards: n('background:card') },
    net: saved.tokens - injected.total - written.tokens,
  };
}

const num = (x: number): string => x.toLocaleString('en-US');

export function formatCost(r: CostReport, label: string): string {
  const spent = r.injected.total + r.written.tokens;
  return [
    `Context Graph's cost, ${label}`,
    `  put in agents' context  ${num(r.injected.total)} tokens (session start ${num(r.injected.session)}, before tool calls ${num(r.injected.tool)}, prompts ${num(r.injected.prompt)}, turn ends ${num(r.injected.stop)})`,
    `  written by agents       ${num(r.written.tokens)} tokens: ${r.written.decisions} decision(s), ${r.written.cards} card(s)`,
    `  steps asked for         ${r.steps.refusals} edit(s) refused until a read, ${r.steps.blocks} turn end(s) held`,
    `  saved                   ${num(r.saved.tokens)} tokens: ${r.saved.reads} full read(s) a fresh card stood in for`,
    `  in the background       ${r.background.decisions} decision(s) and ${r.background.cards} card(s) by the card writer, on its own requests`,
    `  net                     ${r.net >= 0 ? 'saved' : 'cost'} ${num(Math.abs(r.net))} tokens (${num(r.saved.tokens)} saved, ${num(spent)} spent)`,
  ].join('\n');
}

export async function run(args: Args, env: { json: boolean }): Promise<number> {
  const ctx = openFromArgs(args);
  const all = args.flags.all === true;
  const one = str(args.flags.session) ?? latestSession(ctx.root);
  const sessions = all ? ObservationStore.sessions(ctx.root).map((s) => s.session) : one ? [one] : [];
  if (!sessions.length) { console.log(env.json ? JSON.stringify(null) : '(no sessions)'); return 0; }
  const r = costReport(ctx, sessions);
  console.log(env.json ? JSON.stringify(r, null, 2) : formatCost(r, all ? `across ${sessions.length} session(s)` : `session ${sessions[0]}`));
  return 0;
}
