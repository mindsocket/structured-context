import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../../src/config';
import { readSpace, refreshReadResult } from '../../../src/read/read-space';
import { createSpaceContext } from '../../../src/space-context';

const META =
  'https://raw.githubusercontent.com/mindsocket/structured-context/main/schemas/generated/latest/_structured_context_schema_meta.json';

describe('built-in JSON/JSONL parse plugin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sctx-json-plugin-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const schemaContent = JSON.stringify({
    $schema: META,
    $id: 'sctx://json-plugin.test',
    $metadata: {
      hierarchy: {
        levels: [{ type: 'goal' }, { type: 'task' }],
      },
    },
    oneOf: [
      {
        type: 'object',
        properties: { type: { const: 'goal' }, title: { type: 'string' } },
        required: ['type', 'title'],
      },
      {
        type: 'object',
        properties: {
          type: { const: 'task' },
          title: { type: 'string' },
          parent: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['type', 'title'],
      },
    ],
  });

  const mixedDir = join(dir, 'mixed');
  mkdirSync(mixedDir, { recursive: true });
  // Place schema inside the space directory to verify it is skipped as a node file.
  const schemaPath = join(mixedDir, 'schema.json');
  writeFileSync(schemaPath, schemaContent);

  writeFileSync(join(mixedDir, 'RootGoal.md'), ['---', 'type: goal', '---', ''].join('\n'));
  writeFileSync(
    join(mixedDir, 'single.json'),
    JSON.stringify({ type: 'task', title: 'Single JSON Task', parent: '[[RootGoal]]' }),
  );
  writeFileSync(
    join(mixedDir, 'batch.json'),
    JSON.stringify([
      { id: 'task-a', type: 'task', title: 'Batch A', parent: '[[RootGoal]]', content: 'Body text' },
      { title: 'Missing type item' },
    ]),
  );
  writeFileSync(
    join(mixedDir, 'stream.jsonl'),
    [
      JSON.stringify({ id: 'line-1', type: 'task', title: 'Line One', parent: '[[RootGoal]]' }),
      '',
      '{ invalid json',
      JSON.stringify({ type: 'task', title: 'Line Four', parent: '[[single]]' }),
    ].join('\n'),
  );

  const makeCtx = (path: string, plugins?: Record<string, Record<string, unknown>>) => {
    const config: Config = {
      spaces: [{ name: 'test', path, schema: schemaPath, ...(plugins ? { plugins } : {}) }],
    };
    return createSpaceContext('test', config, { configDir: dir });
  };

  it('ignores JSON/JSONL files unless plugins.json is configured on the space', async () => {
    const result = await readSpace(makeCtx(mixedDir));
    expect(result.source).toBe('sctx-markdown');
    expect(result.nodes.map((n) => n.title)).toEqual(['RootGoal']);
  });

  it('merges markdown, JSON, and JSONL nodes when plugins.json is configured and resolves cross-format links', async () => {
    const result = await readSpace(makeCtx(mixedDir, { json: {} }));
    expect(result.source).toBe('sctx-markdown, sctx-json');

    const titles = result.nodes.map((n) => n.title).sort();
    expect(titles).toEqual(['Batch A', 'Line Four', 'Line One', 'RootGoal', 'Single JSON Task']);

    // Cross-format links resolve between JSON/JSONL nodes and markdown/JSON targets
    const singleTask = result.nodes.find((n) => n.title === 'Single JSON Task');
    expect(singleTask?.resolvedParents.map((p) => String(p.id))).toEqual(['RootGoal.md']);

    const lineFour = result.nodes.find((n) => n.title === 'Line Four');
    expect(lineFour?.resolvedParents.map((p) => String(p.id))).toEqual(['single.json']);

    const batchA = result.nodes.find((n) => String(n.id) === 'task-a');
    expect(batchA?.content).toBe('Body text');

    // Parse issues report invalid JSONL line numbers and missing-type items
    expect(result.parseIssues).toContainEqual(
      expect.objectContaining({ type: 'parse', severity: 'error', source: { file: 'stream.jsonl', line: 3 } }),
    );
    expect(result.parseIssues).toContainEqual(
      expect.objectContaining({ type: 'no-type', severity: 'warning', source: { file: 'batch.json', line: 1 } }),
    );
  });

  it('reads a single .jsonl file space directly when configured', async () => {
    const result = await readSpace(makeCtx(join(mixedDir, 'stream.jsonl'), { json: {} }));
    expect(result.source).toBe('sctx-json');
    expect(result.nodes.map((n) => n.title)).toEqual(['Line One', 'Line Four']);
  });

  it('supports path, include, and fieldMap options', async () => {
    const mdDir = join(dir, 'md-only');
    const dataDir = join(dir, 'external-data');
    mkdirSync(mdDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(mdDir, 'Goal.md'), ['---', 'type: goal', '---', ''].join('\n'));
    writeFileSync(
      join(dataDir, 'keep.jsonl'),
      `${JSON.stringify({ kind: 'task', title: 'External Task', parent: '[[Goal]]' })}\n`,
    );
    writeFileSync(join(dataDir, 'skip.json'), JSON.stringify({ kind: 'task', title: 'Ignored JSON' }));

    const result = await readSpace(
      makeCtx(mdDir, {
        json: {
          path: 'external-data',
          include: ['**/*.jsonl'],
          fieldMap: { kind: 'type' },
        },
      }),
    );

    expect(result.nodes.map((n) => n.title).sort()).toEqual(['External Task', 'Goal']);
    const task = result.nodes.find((n) => n.title === 'External Task');
    expect(task?.resolvedParents.map((p) => String(p.id))).toEqual(['Goal.md']);
  });

  it('updates and deletes JSON nodes during incremental refresh', async () => {
    const watchDir = join(dir, 'watch');
    mkdirSync(watchDir, { recursive: true });
    writeFileSync(join(watchDir, 'Goal.md'), ['---', 'type: goal', '---', ''].join('\n'));
    writeFileSync(join(watchDir, 'tasks.jsonl'), `${JSON.stringify({ id: 't1', type: 'task', title: 'First' })}\n`);

    const ctx = makeCtx(watchDir, { json: {} });
    const initial = await readSpace(ctx);
    expect(initial.nodes.map((n) => n.title).sort()).toEqual(['First', 'Goal']);

    writeFileSync(join(watchDir, 'tasks.jsonl'), `${JSON.stringify({ id: 't1', type: 'task', title: 'Updated' })}\n`);
    const updated = await refreshReadResult(ctx, initial, ['tasks.jsonl']);
    expect(updated.nodes.map((n) => n.title).sort()).toEqual(['Goal', 'Updated']);

    unlinkSync(join(watchDir, 'tasks.jsonl'));
    const deleted = await refreshReadResult(ctx, updated, ['tasks.jsonl']);
    expect(deleted.nodes.map((n) => n.title)).toEqual(['Goal']);
  });
});
