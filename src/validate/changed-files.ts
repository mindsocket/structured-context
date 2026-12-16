import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import type { SpaceConfig } from '../config';
import { SctxError } from '../errors';

function runGit(args: string[], cwd: string): { ok: true; stdout: string } | { ok: false; message: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) {
    return { ok: false, message: result.error.message };
  }
  if (result.status !== 0) {
    return { ok: false, message: (result.stderr || result.stdout).trim() || `git exited with status ${result.status}` };
  }
  return { ok: true, stdout: result.stdout };
}

/**
 * Space-relative file paths (matching `SourceLocation.file`) that changed since `ref` in git,
 * including staged, unstaged, and untracked non-ignored files.
 */
export function resolveChangedSpaceFiles(space: SpaceConfig, ref: string): Set<string> {
  if (/^https?:\/\//i.test(space.path)) {
    throw new SctxError('E_INVALID_OPTIONS', 'Changed-file scoping requires a local filesystem space.');
  }

  const rawSpace = resolve(space.path);
  if (!existsSync(rawSpace)) {
    throw new SctxError('E_SPACE_NOT_FOUND', `Space path does not exist: ${space.path}`);
  }
  // Canonicalize symlinks (e.g. macOS /var -> /private/var) so paths match git's toplevel.
  const absSpace = realpathSync(rawSpace);
  const isFile = statSync(absSpace).isFile();
  const cwd = isFile ? dirname(absSpace) : absSpace;

  const rootRes = runGit(['rev-parse', '--show-toplevel'], cwd);
  if (!rootRes.ok) {
    throw new SctxError(
      'E_INVALID_OPTIONS',
      `Cannot resolve changed files: "${space.path}" is not in a git repository (${rootRes.message}).`,
    );
  }
  const repoRoot = rootRes.stdout.trim();

  const commitRes = runGit(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], repoRoot);
  if (!commitRes.ok) {
    throw new SctxError('E_INVALID_OPTIONS', `Invalid git ref "${ref}": not a commit.`);
  }

  const diffRes = runGit(['diff', '--name-only', '-z', commitRes.stdout.trim(), '--'], repoRoot);
  if (!diffRes.ok) {
    throw new SctxError('E_INVALID_OPTIONS', `Failed to diff against "${ref}": ${diffRes.message}`);
  }

  const untrackedRes = runGit(['ls-files', '--others', '--exclude-standard', '-z'], repoRoot);
  if (!untrackedRes.ok) {
    throw new SctxError('E_INVALID_OPTIONS', `Failed to list untracked files: ${untrackedRes.message}`);
  }

  const repoPaths = [...diffRes.stdout.split('\0').filter(Boolean), ...untrackedRes.stdout.split('\0').filter(Boolean)];

  const changed = new Set<string>();
  const spaceFileName = isFile ? basename(absSpace) : undefined;
  for (const repoPath of repoPaths) {
    const absFile = resolve(repoRoot, repoPath);
    if (isFile) {
      if (absFile === absSpace && spaceFileName) changed.add(spaceFileName);
    } else {
      const rel = relative(absSpace, absFile);
      if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) {
        changed.add(rel.replace(/\\/g, '/'));
      }
    }
  }
  return changed;
}
