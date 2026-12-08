import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../../src/config';
import { readSpace, refreshReadResult } from '../../../src/read/read-space';
import { SCHEMA_META_ID } from '../../../src/schema/metadata-contract';
import { createSpaceContext } from '../../../src/space-context';
import { validateSpace } from '../../../src/validate';

describe('built-in JSON/JSONL parse plugin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sctx-json-plugin-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const schemaContent = JSON.stringify({
    $schema: SCHEMA_META_ID,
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
    `// JSON5 comments and trailing commas are supported\n{ type: 'task', title: 'Single JSON Task', parent: '[[RootGoal]]', }\n`,
  );
  writeFileSync(
    join(mixedDir, 'batch.json5'),
    `[
      // JSON5 array of nodes
      { id: 'task-a', type: 'task', title: 'Batch A', parent: '[[RootGoal]]', content: 'Body text', },
      { title: 'Missing type item', },
    ]`,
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

  it('ignores JSON/JSON5/JSONL files unless plugins.json is configured on the space', async () => {
    const result = await readSpace(makeCtx(mixedDir));
    expect(result.source).toBe('sctx-markdown');
    expect(result.nodes.map((n) => n.title)).toEqual(['RootGoal']);
  });

  it('merges markdown, JSON, JSON5, and JSONL nodes when plugins.json is configured and resolves cross-format links', async () => {
    const result = await readSpace(makeCtx(mixedDir, { json: {} }));
    expect(result.source).toBe('sctx-markdown, sctx-json');

    const titles = result.nodes.map((n) => n.title).sort();
    expect(titles).toEqual(['Batch A', 'Line Four', 'Line One', 'RootGoal', 'Single JSON Task']);

    // Cross-format links resolve between JSON/JSON5/JSONL nodes and markdown/JSON targets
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
      expect.objectContaining({ type: 'no-type', severity: 'warning', source: { file: 'batch.json5', line: 1 } }),
    );
  });

  it('reads a single .jsonl file space directly when configured', async () => {
    const result = await readSpace(makeCtx(join(mixedDir, 'stream.jsonl'), { json: {} }));
    expect(result.source).toBe('sctx-json');
    expect(result.nodes.map((n) => n.title)).toEqual(['Line One', 'Line Four']);
  });

  it('supports plugins.json.path pointing to a separate directory', async () => {
    const mdDir = join(dir, 'md-only');
    const dataDir = join(dir, 'external-data');
    mkdirSync(mdDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(mdDir, 'Goal.md'), ['---', 'type: goal', '---', ''].join('\n'));
    writeFileSync(
      join(dataDir, 'tasks.jsonl'),
      `${JSON.stringify({ type: 'task', title: 'External Task', parent: '[[Goal]]' })}\n`,
    );

    const result = await readSpace(makeCtx(mdDir, { json: { path: 'external-data' } }));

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

  it('wraps bare edge-field strings as wikilinks so format: "wikilink" validates JSON records while rejecting bare markdown links', async () => {
    const wlDir = join(dir, 'wikilink-check');
    mkdirSync(wlDir, { recursive: true });
    const wlSchema = join(wlDir, 'schema.json');
    writeFileSync(
      wlSchema,
      JSON.stringify({
        $schema: SCHEMA_META_ID,
        $id: 'sctx://json-wikilink.test',
        $metadata: {
          hierarchy: { levels: ['goal', 'task'] },
          relationships: [{ parent: 'tag', type: 'task', field: 'tags', multiple: true }],
        },
        oneOf: [
          {
            type: 'object',
            properties: { type: { const: 'goal' }, title: { type: 'string' } },
            required: ['type', 'title'],
          },
          {
            type: 'object',
            properties: { type: { const: 'tag' }, title: { type: 'string' } },
            required: ['type', 'title'],
          },
          {
            type: 'object',
            properties: {
              type: { const: 'task' },
              title: { type: 'string' },
              parent: { type: 'string', format: 'wikilink' },
              tags: { type: 'array', items: { type: 'string', format: 'wikilink' } },
            },
            required: ['type', 'title'],
          },
        ],
      }),
    );

    writeFileSync(join(wlDir, 'Goal.md'), ['---', 'type: goal', '---', ''].join('\n'));
    writeFileSync(join(wlDir, 'BadMd.md'), ['---', 'type: task', 'parent: Goal', '---', ''].join('\n'));
    writeFileSync(
      join(wlDir, 'items.jsonl'),
      [
        JSON.stringify({ id: 'tag:1', type: 'tag', title: 'Tag One' }),
        JSON.stringify({ id: 'task:ok', type: 'task', title: 'Bare JSON Task', parent: 'Goal', tags: ['tag:1'] }),
        JSON.stringify({ id: 'task:empty', type: 'task', title: 'Whitespace Parent', parent: '   ' }),
      ].join('\n'),
    );

    const ctx = createSpaceContext(
      'wl',
      { spaces: [{ name: 'wl', path: wlDir, schema: wlSchema, plugins: { json: {} } }] },
      { configDir: dir },
    );
    const result = await validateSpace(ctx);

    const schemaIssueNodes = result.issues.filter((i) => i.kind === 'schema').map((i) => String(i.nodeId));
    expect(schemaIssueNodes).toEqual(['BadMd.md', 'task:empty']);
    expect(result.issues.filter((i) => String(i.nodeId) === 'task:ok')).toEqual([]);
  });
});
