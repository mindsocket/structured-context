import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../src/config';
import { readSpace, refreshReadResult } from '../../src/read/read-space';
import { createSpaceContext } from '../../src/space-context';
import { validateNodes, validateSpace } from '../../src/validate';
import { ofKind } from '../helpers/issues';

const META =
  'https://raw.githubusercontent.com/mindsocket/structured-context/main/schemas/generated/latest/_structured_context_schema_meta.json';

describe('structured issue locations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sctx-issue-locations-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const schemaPath = join(dir, 'schema.json');
  writeFileSync(
    schemaPath,
    JSON.stringify({
      $schema: META,
      $id: 'sctx://issue-locations.test',
      $metadata: {
        hierarchy: {
          levels: [{ type: 'goal' }, { type: 'task' }],
        },
      },
      oneOf: [
        {
          type: 'object',
          properties: {
            type: { const: 'goal' },
            title: { type: 'string' },
          },
          required: ['type', 'title'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            type: { const: 'task' },
            title: { type: 'string' },
            status: { enum: ['open', 'done'] },
            parent: { type: 'string' },
            meta: {
              type: 'object',
              properties: {
                priority: { type: 'integer' },
              },
            },
            tags: {
              type: 'array',
              items: { type: 'string' },
            },
          },
          required: ['type', 'title', 'status'],
          additionalProperties: false,
        },
      ],
    }),
  );

  const space = join(dir, 'space');
  mkdirSync(space, { recursive: true });

  writeFileSync(join(space, 'Goal.md'), ['---', 'record_type: goal', '---', ''].join('\n'));

  writeFileSync(
    join(space, 'BadStatus.md'),
    ['---', 'record_type: task', '"record_status": invalid', 'parent: "[[Missing]]"', '---', ''].join('\n'),
  );

  writeFileSync(
    join(space, 'BadNested.md'),
    ['---', 'record_type: task', 'record_status: open', 'meta: { priority: "high" }', '---', ''].join('\n'),
  );

  writeFileSync(
    join(space, 'BadTag.md'),
    ['---', 'record_type: task', 'record_status: open', 'tags:', '  - ok', '  - 42', '---', ''].join('\n'),
  );

  writeFileSync(
    join(space, 'ExtraKey.md'),
    ['---', 'record_type: task', 'record_status: open', 'extra_key: nope', '---', ''].join('\n'),
  );

  writeFileSync(
    join(space, 'MissingRequired.md'),
    ['---', 'record_type: task', 'parent: "[[BadStatus]]"', '---', ''].join('\n'),
  );

  writeFileSync(join(space, 'UnknownType.md'), ['---', '# comment', 'record_type: mystery', '---', ''].join('\n'));

  const config: Config = {
    spaces: [
      {
        name: 'loc',
        path: space,
        schema: schemaPath,
        plugins: {
          markdown: {
            fieldMap: {
              record_type: 'type',
              record_status: 'status',
            },
          },
        },
      },
    ],
  };

  it('populates field, sourceKey, and 1-based line across schema, broken-link, and hierarchy issues', async () => {
    const ctx = createSpaceContext('loc', config, { configDir: dir });
    const result = await validateSpace(ctx);

    const schemaByNode = (id: string) => ofKind(result.issues, 'schema').filter((i) => String(i.nodeId) === id);

    // Unknown type with fieldMap reversal and comment line before it
    const unknownIssues = schemaByNode('UnknownType.md');
    expect(unknownIssues).toHaveLength(1);
    expect(unknownIssues[0]?.location).toEqual({ field: '/type', sourceKey: 'record_type', line: 3 });

    // Quoted fieldMap key, flow-style nested key, array item, and additionalProperties
    expect(schemaByNode('BadStatus.md')[0]?.location).toEqual({
      field: '/status',
      sourceKey: 'record_status',
      line: 3,
    });
    expect(schemaByNode('BadNested.md')[0]?.location).toEqual({
      field: '/meta/priority',
      sourceKey: 'priority',
      line: 4,
    });
    expect(schemaByNode('BadTag.md')[0]?.location).toEqual({
      field: '/tags/1',
      sourceKey: 'tags',
      line: 6,
    });
    expect(schemaByNode('ExtraKey.md')[0]?.location).toEqual({
      field: '/extra_key',
      sourceKey: 'extra_key',
      line: 4,
    });

    // Missing required field has field pointer without line/sourceKey
    expect(schemaByNode('MissingRequired.md')[0]?.location).toEqual({ field: '/status' });

    // Broken link carries parent field location
    const broken = ofKind(result.issues, 'broken-link').find((i) => String(i.nodeId) === 'BadStatus.md');
    expect(broken?.location).toEqual({ field: '/parent', sourceKey: 'parent', line: 4 });

    // Hierarchy violation carries parent field location and source
    const hierarchy = ofKind(result.issues, 'hierarchy').find((i) => String(i.nodeId) === 'MissingRequired.md');
    expect(hierarchy?.location).toEqual({ field: '/parent', sourceKey: 'parent', line: 3 });
    expect(hierarchy?.source).toEqual({ file: 'MissingRequired.md', line: 1 });
  });

  it('updates fieldSources on incremental refresh', async () => {
    const ctx = createSpaceContext('loc', config, { configDir: dir });
    const initial = await readSpace(ctx);

    writeFileSync(
      join(space, 'UnknownType.md'),
      ['---', '# line 2', '# line 3', 'record_type: mystery', '---', ''].join('\n'),
    );

    const refreshed = await refreshReadResult(ctx, initial, ['UnknownType.md']);
    const result = await validateNodes(ctx, refreshed.nodes, refreshed);
    const issue = ofKind(result.issues, 'schema').find((i) => String(i.nodeId) === 'UnknownType.md');
    expect(issue?.location).toEqual({ field: '/type', sourceKey: 'record_type', line: 4 });
  });
});
