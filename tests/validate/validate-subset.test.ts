import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    expect(result.scopedNodes).toEqual({ selected: 1, total: 4 });
    expect(result.issues).toEqual([]);
    expect(result.orphans).toEqual([]);
  });

  it('reports 0 of N selected when a filter matches no nodes', async () => {
    const { context } = makeSubsetFixture();
    const result = await validateSpace(context, { filter: "WHERE resolvedType = 'nonexistent'" });

    expect(result.validCount).toBe(0);
    expect(result.scopedNodes).toEqual({ selected: 0, total: 4 });
    expect(result.issues).toEqual([]);
  });

  it('gates a selected child when a hierarchy ancestor outside the subset fails a gating rule', async () => {
    const { dir, space } = makeSubsetFixture();
    const schemaPath = join(dir, 'gating-schema.json');
    writeFileSync(
      schemaPath,
      JSON.stringify({
        $schema: META,
        $id: 'sctx://subset-gating.test',
        $metadata: {
          hierarchy: { levels: ['goal', 'task'] },
          rules: [
            {
              id: 'goal-needs-metric',
              type: 'goal',
              expression: '$exists(current.metric)',
              category: 'validation',
              severity: 'error',
              description: 'Goals need a metric',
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
            properties: {
              type: { const: 'goal' },
              title: { type: 'string' },
              status: { type: 'string' },
              metric: { type: 'string' },
            },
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
    const config: Config = { spaces: [{ name: 'subset-gating', path: space, schema: schemaPath }] };
    const context = createSpaceContext('subset-gating', config, { configDir: dir });

    const result = await validateSpace(context, { filter: "WHERE title = 'TaskB'" });

    expect(ofKind(result.issues, 'rule')).toEqual([]);
    expect(ofKind(result.issues, 'gated').map((i) => [String(i.nodeId), String(i.gatedBy)])).toEqual([
      ['TaskB.md', 'Goal.md'],
    ]);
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
