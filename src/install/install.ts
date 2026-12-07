import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { packageRoot } from '../util/root.js';

/**
 * Installers. Each writes exactly the configuration a harness needs to load the adapter, merging
 * into files that already exist and marking every entry it owns so it can be found again.
 */

const MARK = 'context-graph';

function pluginRoot(): string {
  return packageRoot();
}

export interface InstallResult { changed: string[]; notes: string[] }

/** Codex: user-level hooks.json plus an MCP server entry in config.toml. Plugins do not reach the IDE, so this is the universal path. */
export function installCodexUser(home = homedir()): InstallResult {
  const changed: string[] = [];
  const notes: string[] = [];
  const codexDir = join(home, '.codex');
  mkdirSync(codexDir, { recursive: true });

  const hookScript = join(pluginRoot(), 'adapters', 'codex', 'scripts', 'ctx-hook');
  // The server starts with node and the bundled CLI, with no shell between: Windows runs no sh script.
  const mcpCli = join(pluginRoot(), 'adapters', 'codex', 'ctx.mjs');
  const hooksFile = join(codexDir, 'hooks.json');
  const ours = JSON.parse(readFileSync(join(pluginRoot(), 'adapters', 'codex', 'hooks', 'hooks.json'), 'utf8')) as { hooks: Record<string, unknown[]> };
  const rewritten = JSON.parse(JSON.stringify(ours).replaceAll('${PLUGIN_ROOT}/scripts/ctx-hook', hookScript)) as { hooks: Record<string, { hooks: { command?: string }[] }[]> };

  let existing: { description?: string; hooks: Record<string, { hooks: { command?: string }[] }[]> } = { hooks: {} };
  if (existsSync(hooksFile)) {
    try { existing = JSON.parse(readFileSync(hooksFile, 'utf8')); } catch { notes.push(`${hooksFile} was not valid JSON and was replaced`); }
    existing.hooks ??= {};
  }
  for (const [event, groups] of Object.entries(rewritten.hooks)) {
    const cur = (existing.hooks[event] ??= []);
    const filtered = cur.filter((g) => !g.hooks?.some((h) => h.command?.includes(MARK)));
    existing.hooks[event] = [...filtered, ...groups];
  }
  writeFileSync(hooksFile, JSON.stringify(existing, null, 2) + '\n', 'utf8');
  changed.push(hooksFile);

  const configFile = join(codexDir, 'config.toml');
  const block = `\n[mcp_servers.ctx]\ncommand = "node"\nargs = ${JSON.stringify([mcpCli, 'mcp', '--agent', 'codex'])}\n`;
  let cfg = existsSync(configFile) ? readFileSync(configFile, 'utf8') : '';
  // An entry an earlier install wrote names the sh script, which Windows can't run: it's ours to replace.
  const earlier = /^\[mcp_servers\.ctx\]\ncommand = "[^"\n]*scripts[\\/]ctx-mcp"\n/m;
  if (earlier.test(cfg)) {
    cfg = cfg.replace(earlier, block.slice(1));
    writeFileSync(configFile, cfg, 'utf8');
    changed.push(configFile);
  } else if (!/^\[mcp_servers\.ctx\]/m.test(cfg)) {
    cfg = cfg.replace(/\s*$/, '\n') + block;
    writeFileSync(configFile, cfg, 'utf8');
    changed.push(configFile);
  } else notes.push('[mcp_servers.ctx] already present in config.toml');
  notes.push('Codex requires hooks to be trusted: open a Codex session and run /hooks to review and trust them.');
  return { changed, notes };
}

/** Claude Code: hooks and MCP server in the user's settings, for use without --plugin-dir. */
export function installClaudeUser(home = homedir()): InstallResult {
  const changed: string[] = [];
  const notes: string[] = [];
  const dir = join(home, '.claude');
  mkdirSync(dir, { recursive: true });
  const settingsFile = join(dir, 'settings.json');
  const hookScript = join(pluginRoot(), 'adapters', 'claude-code', 'scripts', 'ctx-hook');
  const ours = JSON.parse(readFileSync(join(pluginRoot(), 'adapters', 'claude-code', 'hooks', 'hooks.json'), 'utf8')) as { hooks: Record<string, unknown[]> };
  const rewritten = JSON.parse(JSON.stringify(ours.hooks).replaceAll('${CLAUDE_PLUGIN_ROOT}/scripts/ctx-hook', hookScript)) as Record<string, { hooks: { command?: string }[] }[]>;

  let settings: Record<string, unknown> & { hooks?: Record<string, { hooks: { command?: string }[] }[]> } = {};
  if (existsSync(settingsFile)) {
    try { settings = JSON.parse(readFileSync(settingsFile, 'utf8')); } catch { throw new Error(`${settingsFile} is not valid JSON; not touching it`); }
  }
  settings.hooks ??= {};
  for (const [event, groups] of Object.entries(rewritten)) {
    const cur = (settings.hooks[event] ??= []);
    settings.hooks[event] = [...cur.filter((g) => !g.hooks?.some((h) => h.command?.includes(MARK))), ...groups];
  }
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  changed.push(settingsFile);
  notes.push(`MCP server: claude mcp add --scope user ctx -- node "${join(pluginRoot(), 'adapters', 'claude-code', 'ctx.mjs')}" mcp --agent claude`);
  return { changed, notes };
}

/**
 * Git hooks in a repository: post-commit refreshes the embedding index when enabled. It never writes the
 * graph: a decision's commit is resolved from git when it is shown, so a commit leaves the tree clean.
 * An older hook block (which rewrote decisions after each commit) is replaced.
 */
export function installGitHooks(root: string): InstallResult {
  const hooksDir = join(root, '.git', 'hooks');
  if (!existsSync(join(root, '.git'))) throw new Error(`${root} is not a git repository root`);
  mkdirSync(hooksDir, { recursive: true });
  const bundled = join(pluginRoot(), 'adapters', 'claude-code', 'ctx.mjs');
  const cli = existsSync(join(pluginRoot(), 'dist', 'cli', 'main.js')) ? join(pluginRoot(), 'dist', 'cli', 'main.js') : bundled;
  const file = join(hooksDir, 'post-commit');
  const marker = `# ${MARK}`;
  const snippet = `${marker}\nnode "${cli}" embed update --repo "$(git rev-parse --show-toplevel)" --if-enabled >/dev/null 2>&1 || true\n`;
  let content = existsSync(file) ? readFileSync(file, 'utf8') : '#!/bin/sh\n';
  if (!content.startsWith('#!')) content = '#!/bin/sh\n' + content;
  // Drop any earlier block of ours (the marker and the ctx lines after it), then add the current one.
  const lines = content.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === marker) { while (i + 1 < lines.length && /\|\| true$/.test(lines[i + 1]!) && lines[i + 1]!.includes(cli.split('/').pop()!)) i++; continue; }
    kept.push(lines[i]!);
  }
  content = kept.join('\n').replace(/\s*$/, '\n') + snippet;
  writeFileSync(file, content, 'utf8');
  chmodSync(file, 0o755);
  return { changed: [file], notes: ['post-commit: embedding refresh (when enabled); provenance is read from git, never written after a commit'] };
}

/**
 * A `ctx` command on the PATH, for a plugin install (which has none). It is a small launcher, not a copy:
 * when installed from the plugin, it runs the newest Context Graph plugin Claude Code has installed, so
 * plugin updates are picked up; installed from a clone or an npm install, it runs that copy.
 */
export function installCli(opts: { binDir?: string; script?: string; home?: string } = {}): InstallResult {
  const home = opts.home ?? homedir();
  const binDir = opts.binDir ?? process.env.CTX_BIN_DIR ?? join(home, '.local', 'bin');
  const script = resolve(opts.script ?? process.argv[1] ?? '');
  const fromPluginCache = script.includes(`${join('.claude', 'plugins', 'cache')}`);
  mkdirSync(binDir, { recursive: true });
  const file = join(binDir, 'ctx');
  const launcher = `#!/usr/bin/env node
// ${MARK}: the ctx command, written by \`ctx install cli\`. Remove this file to uninstall.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

let target = ${JSON.stringify(script)};
${fromPluginCache ? `// Installed from the plugin: follow plugin updates.
try {
  const registry = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'plugins', 'installed_plugins.json');
  const installs = Object.entries(JSON.parse(readFileSync(registry, 'utf8')).plugins ?? {})
    .filter(([k]) => k.startsWith('context-graph@')).flatMap(([, v]) => v)
    .sort((a, b) => String(b.lastUpdated ?? '').localeCompare(String(a.lastUpdated ?? '')));
  for (const i of installs) { const f = join(i.installPath ?? '', 'ctx.mjs'); if (existsSync(f)) { target = f; break; } }
} catch { /* no registry: keep the copy this was installed from */ }
` : ''}if (!existsSync(target)) { console.error('ctx: ' + target + ' is gone; run ctx install cli again from a current install'); process.exit(1); }
const r = spawnSync(process.execPath, [target, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(r.status ?? 1);
`;
  writeFileSync(file, launcher, 'utf8');
  chmodSync(file, 0o755);
  const onPath = (process.env.PATH ?? '').split(delimiter).some((d) => resolve(d) === resolve(binDir));
  const notes = [`ctx runs ${fromPluginCache ? 'the newest installed Context Graph plugin' : script}`];
  if (!onPath) notes.push(`${binDir} is not on your PATH; add it (for example: export PATH="${binDir}:$PATH" in your shell profile)`);
  return { changed: [file], notes };
}
