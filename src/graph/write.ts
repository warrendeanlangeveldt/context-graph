import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { parseLine } from './parse.js';
import type { GraphRecord } from './records.js';

/**
 * Why `r` can't be written so the parser reads the same record back, or undefined when it can. Fields are
 * separated by spaces, so an empty field or one with a space in it moves every field after it.
 */
export function roundTripProblem(r: GraphRecord): string | undefined {
  const line = formatRecord(r);
  if (/[\r\n]/.test(line)) return 'it would span more than one line';
  let back: GraphRecord | null;
  try { back = parseLine(line, 1); } catch (e) {
    return `the parser would reject it (${(e as Error).message.replace(/^<memory>:1: /, '')})`;
  }
  if (!back) return 'it would read back as a blank line or a comment';
  const again = formatRecord(back);
  if (again !== line) return `it would read back as a different record: ${again}`;
  return undefined;
}

/** Serialise a record in the canonical form the parser reads back. */
export function formatRecord(r: GraphRecord): string {
  switch (r.kind) {
    case 'M': return `M ${r.glob} ${r.logical}`;
    case 'L': return `L ${r.id} ${r.name}`;
    case 'C': return `C ${r.id} ${r.name}${r.adr ? ` adr:${r.adr}` : ''}${r.since ? ` since:${r.since}` : ''}${r.proposed ? ' proposed' : ''}`;
    case 'E': return `E ${r.from} ${r.rel} ${r.to}${r.since ? ` since:${r.since}` : ''}${r.proposed ? ' proposed' : ''}`;
    case 'K': return `K ${r.mode} ${r.id} ${r.attachedTo} ${r.text}${r.test ? ` test:${r.test}` : ''}${r.rule ? ` rule:${r.rule}` : ''}${r.from ? ` from:${r.from}` : ''}${r.since ? ` since:${r.since}` : ''}`;
    case 'D': {
      const arrow = r.serves.startsWith('C:') ? `->C ${r.serves.slice(2)}` : `->K ${r.serves}`;
      const bang = r.overrides ? ` !K ${r.overrides}` : '';
      return `D ${r.id} ${r.date} ${r.who} ${r.sha} ${r.branch} ${r.node} ${arrow}${bang} ${r.text}`;
    }
    case 'S': return `S ${r.newId} ${r.oldId}`;
    case 'Z': return `Z ${r.target} ${r.date} ${r.who}${r.succ ? ` succ:${r.succ}` : ''} ${r.reason}`;
    case 'A': return `A ${r.alias} ${r.node}`;
    case 'R': return `R ${r.role} ${r.heuristic}`;
    case 'F': return `F ${r.path} ${r.hash} ${r.date} ${r.who} ${r.text}${r.req?.length ? ` req:${r.req.join(',')}` : ''}`;
  }
}

/** Append a record on its own line, adding a newline first if the file does not end with one. */
export function appendRecord(file: string, r: GraphRecord): void {
  const problem = roundTripProblem(r);
  if (problem) throw new Error(`refusing to write a ${r.kind} record that ${file} couldn't read back: ${problem}`);
  let prefix = '';
  if (existsSync(file)) {
    const cur = readFileSync(file, 'utf8');
    if (cur.length > 0 && !cur.endsWith('\n')) prefix = '\n';
  }
  appendFileSync(file, prefix + formatRecord(r) + '\n', 'utf8');
}
