import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const adapters = join(dirname(fileURLToPath(import.meta.url)), '../../adapters');
const harnesses = [
  { name: 'claude-code', root: '${CLAUDE_PLUGIN_ROOT}', agent: 'claude' },
  { name: 'codex', root: '${PLUGIN_ROOT}', agent: 'codex' },
];

describe("each plugin's MCP server", () => {
  // Windows runs no shebang script, so a server started through a sh script never connected
  // where no sh was on PATH (#27). node is on PATH wherever the plugin runs.
  for (const h of harnesses) {
    it(`${h.name}: starts with node and the bundled CLI, no shell between`, async () => {
      const mcp = JSON.parse(readFileSync(join(adapters, h.name, '.mcp.json'), 'utf8')) as {
        mcpServers: { ctx: { command: string; args: string[] } };
      };
      const { command, args } = mcp.mcpServers.ctx;
      expect({ command, args }).toEqual({ command: 'node', args: [`${h.root}/ctx.mjs`, 'mcp', '--agent', h.agent] });
      const resolved = args.map((a) => a.replace(h.root, join(adapters, h.name)));
      expect(existsSync(resolved[0]!)).toBe(true);
      const client = new Client({ name: 'test', version: '1' });
      await client.connect(new StdioClientTransport({ command, args: resolved, stderr: 'ignore' }));
      try {
        expect(client.getServerVersion()?.name).toBe('ctx');
      } finally {
        await client.close();
      }
    }, 30_000);
  }
});

// A value that isn't quoted ends at ": " (YAML reads a nested mapping) or " #" (a comment). A strict
// parser then refuses the frontmatter and the skill doesn't load (#27).
describe("every skill's frontmatter", () => {
  for (const h of harnesses) {
    const skills = join(adapters, h.name, 'skills');
    for (const skill of readdirSync(skills)) {
      it(`${h.name}/${skill}: is lines of key and value any YAML parser reads`, () => {
        const where = `adapters/${h.name}/skills/${skill}/SKILL.md`;
        const front = readFileSync(join(skills, skill, 'SKILL.md'), 'utf8').match(/^---\n([\s\S]*?)\n---\n/);
        expect(front, `${where} has no frontmatter`).toBeTruthy();
        const fields: Record<string, string> = {};
        for (const line of front![1]!.split('\n')) {
          const [, key, value] = line.match(/^([a-z][\w-]*): (\S.*)$/) ?? [];
          expect(key, `${where}: "${line.slice(0, 60)}" isn't a "key: value" line`).toBeTruthy();
          if (value!.startsWith('"')) {
            // A double-quoted value is read as JSON reads it: escapes and all.
            fields[key!] = JSON.parse(value!) as string;
            continue;
          }
          const at = value!.search(/: | #|:$/);
          expect(at, `${where}: ${key} isn't quoted, so YAML ends it at "${value!.slice(Math.max(0, at - 30), at + 2)}". Reword it without ": " or " #".`).toBe(-1);
          expect(value, `${where}: ${key} opens with a character YAML reads as its own`).not.toMatch(/^[[\]{}>|*&!%@`'#,?-]/);
          fields[key!] = value!;
        }
        expect(fields.name).toBe(skill);
        expect(fields.description, `${where} has no description`).toBeTruthy();
      });
    }
  }
});
