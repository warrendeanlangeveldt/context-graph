import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toRepoRelative } from './paths.js';

describe('a tool path normalised to the repository root once', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-paths-'));
  mkdirSync(join(root, 'apps/web/src/a'), { recursive: true });
  writeFileSync(join(root, 'apps/web/src/a/Old.tsx'), '');
  writeFileSync(join(root, 'apps/web/src/a/Local.tsx'), '');
  const cwd = join(root, 'apps/web/src/a');

  it('takes a path relative to the session folder from there', () => {
    expect(toRepoRelative(root, 'Local.tsx', cwd)).toBe('apps/web/src/a/Local.tsx');
    expect(toRepoRelative(root, 'New.tsx', cwd)).toBe('apps/web/src/a/New.tsx');
  });

  it('does not double a path that is already relative to the root, whether the file exists yet or not', () => {
    expect(toRepoRelative(root, 'apps/web/src/a/Old.tsx', cwd)).toBe('apps/web/src/a/Old.tsx');
    expect(toRepoRelative(root, 'apps/web/src/a/File.tsx', cwd)).toBe('apps/web/src/a/File.tsx');
    expect(toRepoRelative(root, './apps/web/src/a/File.tsx', cwd)).toBe('apps/web/src/a/File.tsx');
  });

  it('leaves absolute paths and paths outside the repository as they were', () => {
    expect(toRepoRelative(root, join(root, 'apps/web/src/a/Old.tsx'), cwd)).toBe('apps/web/src/a/Old.tsx');
    expect(toRepoRelative(root, '/etc/hosts', cwd)).toBe('/etc/hosts');
  });
});
