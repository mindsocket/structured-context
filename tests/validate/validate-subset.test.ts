import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../src/config';
import { createSpaceContext } from '../../src/space-context';
import { validateSpace } from '../../src/validate';
import { ofKind } from '../helpers/issues';

const META =
  'https://raw.githubusercontent.com/mindsocket/structured-context/main/schemas/generated/latest/_structured_context_schema_meta.json';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(args: string[], cwd: string): void {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
}

/** Minimal two-level hierarchy (goal -> task) with a global rule and a per-task rule. */
function makeSubsetFixture() {
  const dir = makeTempDir('sctx-subset-');
  const schemaPath = join(dir, 'schema.json');
  writeFileSync(
    schemaPath,
    JSON.stringify({
      $schema: META,
      $id: 'sctx://subset.test',
      $metadata: {
        hierarchy: { levels: ['goal', 'task'] },
        views: {
          'by-status': {
            expression: "WHERE resolvedType='task' and $matchesIfSet(status, $status)",
            parameters: {
              status: { valueOf: 'status', type: 'task', title: 'Status' },
            },
          },
        },
        rules: [
          {
            id: 'global-fail',
            global: true,
            expression: 'false',
            category: 'validation',
            severity: 'error',
            description: 'Global rule always fails',
          },
          {
            id: 'task-active-needs-owner',
            type: 'task',
            when: "current.status = 'active'",
            expression: '$exists(current.owner)',
            category: 'validation',
            severity: 'error',
            description: 'Active tasks need an owner',
          },
        ],
      },
      oneOf: [
        {
          type: 'object',
          properties: { type: { const: 'goal' }, title: { type: 'string' }, status: { type: 'string' } },
          required: ['type', 'title', 'status'],
        },
        {
          type: 'object',
          properties: {
            type: { const: 'task' },
            title: { type: 'string' },
            status: { type: 'string' },
            parent: { type: 'string' },
            owner: { type: 'string' },
          },
          required: ['type', 'title', 'status'],
        },
      ],
    }),
  );

  const space = join(dir, 'space');
  mkdirSync(space);
  writeFileSync(join(space, 'Goal.md'), '---\ntype: goal\nstatus: active\n---\n');
  writeFileSync(join(space, 'TaskA.md'), '---\ntype: task\nstatus: active\nparent: "[[Goal]]"\nowner: Alex\n---\n');
  writeFileSync(join(space, 'TaskB.md'), '---\ntype: task\nstatus: active\nparent: "[[Goal]]"\n---\n');
  writeFileSync(join(space, 'TaskDraft.md'), '---\ntype: task\nstatus: draft\nparent: "[[Goal]]"\n---\n');

  const config: Config = { spaces: [{ name: 'subset', path: space, schema: schemaPath }] };
  const context = createSpaceContext('subset', config, { configDir: dir });
  return { dir, space, schemaPath, config, context };
}

describe('validateSpace subset scoping (--filter / --param)', () => {
  it('scopes issues, validCount, and global rules to the filtered subset while preserving parent context', async () => {
    const { context } = makeSubsetFixture();
    const result = await validateSpace(context, { filter: "WHERE title = 'TaskA'" });

    expect(result.validCount).toBe(1);
    expect(result.issues).toEqual([]);
    expect(result.orphans).toEqual([]);
  });

  it('supports named filter views with filterParams', async () => {
    const { context } = makeSubsetFixture();
    const result = await validateSpace(context, { filter: 'by-status', filterParams: { status: ['active'] } });

    expect(result.validCount).toBe(2);
    expect(ofKind(result.issues, 'rule').map((i) => [String(i.nodeId), i.ruleId])).toEqual([
      ['TaskB.md', 'task-active-needs-owner'],
    ]);
  });

  it('lists only filtered nodes as skipped by depth', async () => {
    const { context } = makeSubsetFixture();
    const result = await validateSpace(context, { filter: "WHERE status = 'draft'", depth: 1 });

    expect(result.skippedByDepth.map((s): string => s.nodeId)).toEqual(['TaskDraft.md']);
  });

  it('throws E_INVALID_OPTIONS when filterParams are supplied without filter', async () => {
    const { context } = makeSubsetFixture();
    await expect(validateSpace(context, { filterParams: { status: ['active'] } })).rejects.toMatchObject({
      code: 'E_INVALID_OPTIONS',
    });
  });
});

describe('validateSpace --changed-since', () => {
  function initGitSpace(extraFiles?: Record<string, string>) {
    const fixture = makeSubsetFixture();
    for (const [name, content] of Object.entries(extraFiles ?? {})) {
      writeFileSync(join(fixture.space, name), content);
    }
    git(['init', '-b', 'main'], fixture.dir);
    git(['config', 'user.email', 'test@example.com'], fixture.dir);
    git(['config', 'user.name', 'Test'], fixture.dir);
    git(['add', '.'], fixture.dir);
    git(['commit', '-m', 'initial'], fixture.dir);
    return fixture;
  }

  it('validates only modified tracked files and untracked new files while keeping committed context', async () => {
    const { space, context } = initGitSpace();
    // Baseline already has TaskB.md failing task-active-needs-owner; leave TaskB untouched.
    // Modify TaskDraft.md (valid) and add an untracked invalid TaskNew.md.
    writeFileSync(join(space, 'TaskDraft.md'), '---\ntype: task\nstatus: draft\nparent: "[[Goal]]"\n---\nUpdated.\n');
    writeFileSync(join(space, 'TaskNew.md'), '---\ntype: task\nstatus: active\nparent: "[[Goal]]"\n---\n');

    const result = await validateSpace(context, { changedSince: 'HEAD' });

    expect(result.validCount).toBe(2);
    expect(ofKind(result.issues, 'rule').map((i) => [String(i.nodeId), i.ruleId])).toEqual([
      ['TaskNew.md', 'task-active-needs-owner'],
    ]);
    expect(ofKind(result.issues, 'broken-link')).toEqual([]);
  });

  it('returns an empty clean result when no files changed since ref', async () => {
    const { context } = initGitSpace();
    const result = await validateSpace(context, { changedSince: 'HEAD' });

    expect(result.validCount).toBe(0);
    expect(result.issues).toEqual([]);
  });

  it('includes parse issues only for changed files', async () => {
    const { space, context } = initGitSpace({ 'BrokenOld.md': '---\ntype: [unclosed\n---\n' });
    writeFileSync(join(space, 'BrokenNew.md'), '---\ntype: [unclosed\n---\n');

    const result = await validateSpace(context, { changedSince: 'HEAD' });

    expect(ofKind(result.issues, 'parse').map((i) => i.source.file)).toEqual(['BrokenNew.md']);
  });

  it('intersects changedSince with filter when both are provided', async () => {
    const { space, context } = initGitSpace();
    writeFileSync(join(space, 'TaskDraft.md'), '---\ntype: task\nstatus: draft\nparent: "[[Goal]]"\n---\nUpdated.\n');
    writeFileSync(join(space, 'TaskNew.md'), '---\ntype: task\nstatus: active\nparent: "[[Goal]]"\n---\n');

    const result = await validateSpace(context, {
      changedSince: 'HEAD',
      filter: "WHERE status = 'active'",
    });

    expect(result.validCount).toBe(1);
    expect(ofKind(result.issues, 'rule').map((i) => [String(i.nodeId), i.ruleId])).toEqual([
      ['TaskNew.md', 'task-active-needs-owner'],
    ]);
  });

  it('rejects an option-like ref instead of passing it to git', async () => {
    const { context } = initGitSpace();
    const outFile = join(makeTempDir('sctx-ref-'), 'out.txt');
    await expect(validateSpace(context, { changedSince: `--output=${outFile}` })).rejects.toMatchObject({
      code: 'E_INVALID_OPTIONS',
    });
    expect(existsSync(outFile)).toBe(false);
  });

  it('throws E_INVALID_OPTIONS for an unknown git ref or a non-git directory', async () => {
    const gitFixture = initGitSpace();
    await expect(validateSpace(gitFixture.context, { changedSince: 'no-such-ref-xyz' })).rejects.toMatchObject({
      code: 'E_INVALID_OPTIONS',
    });

    const nonGitFixture = makeSubsetFixture();
    await expect(validateSpace(nonGitFixture.context, { changedSince: 'HEAD' })).rejects.toMatchObject({
      code: 'E_INVALID_OPTIONS',
    });
  });
});
