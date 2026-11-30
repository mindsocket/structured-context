import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWatchSession } from '../../src/commands/validate';

type WatchValidateOptions = NonNullable<Parameters<typeof createWatchSession>[1]>;

import type { Config } from '../../src/config';
import { createSpaceContext } from '../../src/space-context';
import type { ReadSpaceResult } from '../../src/types';

const tempDirs: string[] = [];

function makeSpace() {
  const root = mkdtempSync(join(tmpdir(), 'sctx-watch-'));
  tempDirs.push(root);
  const spaceDir = join(root, 'space');
  mkdirSync(spaceDir, { recursive: true });
  writeFileSync(join(spaceDir, 'vision.md'), '---\ntype: vision\ntitle: V1\nstatus: active\n---\n', 'utf-8');
  const config: Config = {
    spaces: [{ name: 'test', path: spaceDir, schema: 'strategy_general.json' }],
  };
  return { spaceDir, context: createSpaceContext('test', config, { configDir: root }) };
}

function fakeReadResult(tag: string): ReadSpaceResult {
  return {
    nodes: [],
    parseIssues: [],
    unresolvedRefs: [],
    unresolvedContentLinks: [],
    diagnostics: { tag },
    source: 'fake',
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('createWatchSession', () => {
  test('forwards all validate options on initial run and file changes', async () => {
    const { spaceDir, context } = makeSpace();
    const seenOptions: WatchValidateOptions[] = [];
    const options: WatchValidateOptions = {
      json: true,
      semantic: 'openrouter-jev',
      cacheMode: 'only',
      depth: 2,
      includeGated: true,
      ruleFilter: ['severity=error'],
    };

    const session = createWatchSession(context, options, {
      read: async () => fakeReadResult('initial'),
      refresh: async (_ctx, _prev, files) => fakeReadResult(`refreshed:${files.join(',')}`),
      runValidate: async (_ctx, opts) => {
        seenOptions.push(opts ?? {});
        return 0;
      },
    });

    await session.runInitial();
    await session.handleChange(join(spaceDir, 'vision.md'), 'changed');

    expect(seenOptions).toHaveLength(2);
    for (const opts of seenOptions) {
      expect(opts.json).toBe(true);
      expect(opts.semantic).toBe('openrouter-jev');
      expect(opts.cacheMode).toBe('only');
      expect(opts.depth).toBe(2);
      expect(opts.includeGated).toBe(true);
      expect(opts.ruleFilter).toEqual(['severity=error']);
    }
    expect(seenOptions[0]!.readResult?.diagnostics.tag).toBe('initial');
    expect(seenOptions[1]!.readResult?.diagnostics.tag).toBe('refreshed:vision.md');
  });

  test('serializes concurrent file change events so refreshReadResult does not race', async () => {
    const { spaceDir, context } = makeSpace();
    const refreshLog: Array<{ prevTag: string; files: string[] }> = [];
    let releaseFirstRefresh!: () => void;
    const firstRefreshPaused = new Promise<void>((resolve) => {
      releaseFirstRefresh = resolve;
    });

    const session = createWatchSession(
      context,
      {},
      {
        read: async () => fakeReadResult('v0'),
        refresh: async (_ctx, prev, files) => {
          const prevTag = String(prev.diagnostics.tag);
          refreshLog.push({ prevTag, files });
          if (refreshLog.length === 1) {
            await firstRefreshPaused;
          }
          return fakeReadResult(`${prevTag}->${files.join(',')}`);
        },
        runValidate: async () => 0,
      },
    );

    await session.runInitial();

    // Fire unlink + add simultaneously (rename)
    const first = session.handleChange(join(spaceDir, 'old.md'), 'removed');
    const second = session.handleChange(join(spaceDir, 'new.md'), 'added');

    // Let microtasks flush; second refresh must not have started while first is in flight
    await Promise.resolve();
    expect(refreshLog).toEqual([{ prevTag: 'v0', files: ['old.md'] }]);

    releaseFirstRefresh();
    await Promise.all([first, second]);

    // Second refresh must see the result produced by the first refresh, not stale v0
    expect(refreshLog).toEqual([
      { prevTag: 'v0', files: ['old.md'] },
      { prevTag: 'v0->old.md', files: ['new.md'] },
    ]);
  });
});
