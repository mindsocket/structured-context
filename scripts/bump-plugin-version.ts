#!/usr/bin/env bun
/**
 * Bumps plugin/.claude-plugin/plugin.json after pushes to main.
 *
 * Usage:
 *   bun run scripts/bump-plugin-version.ts --before <sha> --after <sha>
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

interface SemVer {
  major: number;
  minor: number;
  patch: number;
}

const PLUGIN_JSON = 'plugin/.claude-plugin/plugin.json';

function parseSemver(version: string): SemVer {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) {
    throw new Error(`Invalid semver version: "${version}"`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function computeNextPluginVersion(
  pkgVersion: string,
  pluginVersion: string,
  pluginContentChanged: boolean,
): string | null {
  const pkg = parseSemver(pkgVersion);
  const plugin = parseSemver(pluginVersion);

  if (pkg.major > plugin.major || (pkg.major === plugin.major && pkg.minor > plugin.minor)) {
    return `${pkg.major}.${pkg.minor}.0`;
  }

  if (pluginContentChanged) {
    return `${plugin.major}.${plugin.minor}.${plugin.patch + 1}`;
  }

  return null;
}

function parseArgs(argv: string[]): { before: string; after: string } {
  let before = '';
  let after = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--before') {
      before = argv[++i] ?? '';
    } else if (arg === '--after') {
      after = argv[++i] ?? '';
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!before || !after) {
    throw new Error('Usage: bun run scripts/bump-plugin-version.ts --before <sha> --after <sha>');
  }
  return { before, after };
}

function listChangedFiles(before: string, after: string): string[] {
  const args = /^0+$/.test(before)
    ? ['diff-tree', '--no-commit-id', '--name-only', '-r', after]
    : ['diff', '--name-only', `${before}..${after}`];
  const output = execFileSync('git', args, { encoding: 'utf-8' }).trim();
  return output ? output.split('\n') : [];
}

if (import.meta.main) {
  const { before, after } = parseArgs(process.argv.slice(2));
  const changedFiles = listChangedFiles(before, after);
  const pluginContentChanged = changedFiles.some((file) => file.startsWith('plugin/') && file !== PLUGIN_JSON);

  const pkg = JSON.parse(readFileSync('package.json', 'utf-8')) as { version: string };
  const plugin = JSON.parse(readFileSync(PLUGIN_JSON, 'utf-8')) as { version: string };

  const nextVersion = computeNextPluginVersion(pkg.version, plugin.version, pluginContentChanged);
  if (nextVersion === null) {
    process.exit(0);
  }

  console.error(`bump-plugin-version: ${plugin.version} → ${nextVersion}`);
  plugin.version = nextVersion;
  writeFileSync(PLUGIN_JSON, `${JSON.stringify(plugin, null, 2)}\n`);
}
