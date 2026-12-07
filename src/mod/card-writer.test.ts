import { describe, expect, it } from 'vitest';
// @ts-expect-error: the mod is plain JavaScript beside the bundled CLI, outside the TypeScript build
import { cardPrompt, readCardReply } from '../../adapters/claude-code/hooks/mod/card-writer.mjs';

describe('the card writer drafts the decisions a change owes (TOK-2)', () => {
  const rules = [{ id: 'src.pure', mode: 'G', text: 'no side effects at import' }];
  const card = 'Counts a from b for the booking form; relies on b; d imports it.';

  it('asks for the decision with the card, only when the file owes one', () => {
    const prompt = cardPrompt({ path: 'src/a.ts', text: 'export const a = 1;', diff: '+export const a = 1;', rules });
    expect(prompt).toContain('- src.pure: no side effects at import');
    expect(prompt).toContain('DECISION SERVES <rule id>: <why, one sentence>');
    expect(prompt).toContain('DECISION UNSURE');
    expect(cardPrompt({ path: 'src/a.ts', text: 'x' })).not.toContain('DECISION');
  });

  it('reads a decision the change keeps; an override, a guess or a thin reason stays the agent\'s', () => {
    expect(readCardReply(`${card}\nDECISION SERVES src.pure: a stays a constant, so importing it does nothing`, rules))
      .toEqual({ card, decision: { serves: 'src.pure', text: 'a stays a constant, so importing it does nothing' } });
    expect(readCardReply(`${card}\nDECISION UNSURE`, rules)).toEqual({ card });
    expect(readCardReply(`${card}\nDECISION SERVES src.other: a stays a constant here`, rules)).toEqual({ card });
    expect(readCardReply(`${card}\nDECISION SERVES src.pure: ok`, rules)).toEqual({ card });
    // Without rules asked about, a reply is read as before.
    expect(readCardReply(card)).toEqual({ card });
  });
});
