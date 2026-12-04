import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { packageRoot } from '../util/root.js';
import { installClaudeUser, installCodexUser } from './install.js';

// Windows runs no sh script, so a user-level server is started with node and the bundled CLI (#27).
describe('the user-level installers start the MCP server with node', () => {
  const codexCli = join(packageRoot(), 'adapters', 'codex', 'ctx.mjs');
  const entry = `[mcp_servers.ctx]\ncommand = "node"\nargs = ${JSON.stringify([codexCli, 'mcp', '--agent', 'codex'])}\n`;

  it('Codex: config.toml gets a node entry for the bundled CLI', () => {
    const home = mkdtempSync(join(tmpdir(), 'ctx-install-'));
    installCodexUser(home);
    expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf8')).toContain(entry);
  });

  it("Codex: an earlier install's entry for the sh script is replaced, and the rest of the file kept", () => {
    const home = mkdtempSync(join(tmpdir(), 'ctx-install-'));
    mkdirSync(join(home, '.codex'));
    const file = join(home, '.codex', 'config.toml');
    writeFileSync(file, `model = "x"\n\n[mcp_servers.ctx]\ncommand = "/old/adapters/codex/scripts/ctx-mcp"\n\n[mcp_servers.other]\ncommand = "o"\n`);
    expect(installCodexUser(home).changed).toContain(file);
    expect(readFileSync(file, 'utf8')).toBe(`model = "x"\n\n${entry}\n[mcp_servers.other]\ncommand = "o"\n`);
  });

  it("Codex: an entry the person wrote themselves is left alone", () => {
    const home = mkdtempSync(join(tmpdir(), 'ctx-install-'));
    mkdirSync(join(home, '.codex'));
    const file = join(home, '.codex', 'config.toml');
    writeFileSync(file, `[mcp_servers.ctx]\ncommand = "my-ctx"\n`);
    expect(installCodexUser(home).notes).toContain('[mcp_servers.ctx] already present in config.toml');
    expect(readFileSync(file, 'utf8')).toBe(`[mcp_servers.ctx]\ncommand = "my-ctx"\n`);
  });

  it('Claude Code: the note registers node with the bundled CLI', () => {
    const home = mkdtempSync(join(tmpdir(), 'ctx-install-'));
    const cli = join(packageRoot(), 'adapters', 'claude-code', 'ctx.mjs');
    expect(installClaudeUser(home).notes).toContain(`MCP server: claude mcp add --scope user ctx -- node "${cli}" mcp --agent claude`);
  });
});
