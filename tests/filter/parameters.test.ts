import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pruneFilterParams, resolveFilterViewParameters } from '../../src/filter/parameters';
import { assembleSpaceGraph } from '../../src/load-space-graph';
import { bundledSchemasDir, loadSchema } from '../../src/schema/schema';
import { createSpaceContext } from '../../src/space-context';
import { buildSpaceGraph } from '../../src/space-graph';
import type { NodeId, SpaceNode } from '../../src/types';
import { makeSpaceContext } from '../helpers/context';

const VALID_DIR = join(import.meta.dir, '../fixtures/general/valid-ost');
const SCHEMA_PATH = join(bundledSchemasDir, 'strategy_general.json');

describe('resolveFilterViewParameters', () => {
  it('resolves nodeOf options with node ids as values and disambiguates duplicate titles', async () => {
    const context = makeSpaceContext(VALID_DIR, SCHEMA_PATH);
    context.views = {
      byGoal: {
        expression: 'WHERE $matchesIfSet(id, $goal)',
        parameters: {
          goal: { nodeOf: 'goal', title: 'Goal' },
        },
      },
    };

    const dupNodes: SpaceNode[] = [
      {
        id: 'a/g1.md' as NodeId,
        type: 'goal',
        title: 'Growth',
        resolvedType: 'goal',
        schemaData: { type: 'goal', title: 'Growth' },
        resolvedParents: [],
        linkTargets: [],
        resolvedLinks: [],
        source: { file: 'a/g1.md' },
      },
      {
        id: 'b/g2.md' as NodeId,
        type: 'goal',
        title: 'Growth',
        resolvedType: 'goal',
        schemaData: { type: 'goal', title: 'Growth' },
        resolvedParents: [],
        linkTargets: [],
        resolvedLinks: [],
        source: { file: 'b/g2.md' },
      },
      {
        id: 'g3.md' as NodeId,
        type: 'goal',
        title: 'Retention',
        resolvedType: 'goal',
        schemaData: { type: 'goal', title: 'Retention' },
        resolvedParents: [],
        linkTargets: [],
        resolvedLinks: [],
        source: { file: 'g3.md' },
      },
    ];
    const graph = buildSpaceGraph(dupNodes, undefined);

    const params = resolveFilterViewParameters(context, 'byGoal', graph);
    expect(params).toEqual([
      {
        name: 'goal',
        title: 'Goal',
        options: [
          { value: 'a/g1.md', label: 'Growth (a/g1.md)' },
          { value: 'b/g2.md', label: 'Growth (b/g2.md)' },
          { value: 'g3.md', label: 'Retention' },
        ],
      },
    ]);
  });

  it('resolves valueOf options across optional type filter and flattens array fields', async () => {
    const context = makeSpaceContext(VALID_DIR, SCHEMA_PATH);
    context.views = {
      byField: {
        expression: 'WHERE $matchesIfSet(status, $status) and $matchesIfSet(tags, $tag)',
        parameters: {
          status: { valueOf: 'status', type: 'solution' },
          tag: { valueOf: 'tags' },
        },
      },
    };

    const nodes: SpaceNode[] = [
      {
        id: 's1.md' as NodeId,
        type: 'solution',
        title: 'S1',
        resolvedType: 'solution',
        schemaData: { type: 'solution', status: 'active', tags: ['web', 'core'] },
        resolvedParents: [],
        linkTargets: [],
        resolvedLinks: [],
        source: { file: 's1.md' },
      },
      {
        id: 'g1.md' as NodeId,
        type: 'goal',
        title: 'G1',
        resolvedType: 'goal',
        schemaData: { type: 'goal', status: 'archived', tags: ['core', 'ops'] },
        resolvedParents: [],
        linkTargets: [],
        resolvedLinks: [],
        source: { file: 'g1.md' },
      },
    ];
    const graph = buildSpaceGraph(nodes, undefined);

    const params = resolveFilterViewParameters(context, 'byField', graph);
    expect(params[0]).toEqual({
      name: 'status',
      title: 'status',
      options: [{ value: 'active', label: 'active' }],
    });
    expect(params[1]).toEqual({
      name: 'tag',
      title: 'tag',
      options: [
        { value: 'core', label: 'core' },
        { value: 'ops', label: 'ops' },
        { value: 'web', label: 'web' },
      ],
    });
  });

  it('throws on unknown view name or unknown node type in parameter spec', async () => {
    const context = makeSpaceContext(VALID_DIR, SCHEMA_PATH);
    const graph = await assembleSpaceGraph(context);

    context.views = {
      badType: {
        expression: 'WHERE true',
        parameters: { x: { nodeOf: 'no_such_type' } },
      },
    };
    expect(() => resolveFilterViewParameters(context, 'missing', graph)).toThrow(
      expect.objectContaining({ code: 'E_INVALID_OPTIONS' }),
    );
    expect(() => resolveFilterViewParameters(context, 'constructor', graph)).toThrow(
      expect.objectContaining({ code: 'E_INVALID_OPTIONS' }),
    );
    expect(() => resolveFilterViewParameters(context, 'badType', graph)).toThrow(
      expect.objectContaining({ code: 'E_CONFIG_INVALID' }),
    );
  });
});

describe('assembleSpaceGraph with parameterised filter views', () => {
  it('always evaluates parameterised filter views with empty arrays for unset parameters, and narrows when set', async () => {
    const context = makeSpaceContext(VALID_DIR, SCHEMA_PATH);
    const full = await assembleSpaceGraph(context);
    // Pick a goal that actually has child opportunities (directory traversal order varies across filesystems).
    const targetGoal = [...full.nodes.values()].find(
      (n) => n.resolvedType === 'goal' && (full.children.get(n.id) ?? []).some((c) => c.resolvedType === 'opportunity'),
    );
    if (!targetGoal) throw new Error('Expected a goal with a child opportunity in valid-ost fixture');

    context.views = {
      goalSlice: {
        expression:
          "SELECT ancestors, descendants WHERE resolvedType='opportunity' and $matchesIfSet(ancestors[resolvedType='goal'].id, $goal) and $matchesIfSet(status, $status)",
        parameters: {
          goal: { nodeOf: 'goal' },
          status: { valueOf: 'status', type: 'opportunity' },
        },
      },
    };

    // Omitting filterParams or passing empty arrays still evaluates non-parameterised predicates and SELECT.
    const unset = await assembleSpaceGraph(context, { filter: 'goalSlice' });
    const unsetEmpty = await assembleSpaceGraph(context, { filter: 'goalSlice', filterParams: { goal: [] } });
    expect([...unset.nodes.keys()]).toEqual([...unsetEmpty.nodes.keys()]);
    expect(unset.nodes.size).toBeGreaterThan(0);
    expect(unset.nodes.size).toBeLessThan(full.nodes.size);
    expect(unset.nodes.has(targetGoal.id)).toBe(true);

    // Setting only $goal leaves $status inactive via $matchesIfSet.
    const sliced = await assembleSpaceGraph(context, {
      filter: 'goalSlice',
      filterParams: { goal: [targetGoal.id] },
    });
    expect(sliced.nodes.has(targetGoal.id)).toBe(true);
    expect(sliced.nodes.size).toBeLessThan(unset.nodes.size);

    // Stale/unknown values match nothing without throwing.
    const stale = await assembleSpaceGraph(context, {
      filter: 'goalSlice',
      filterParams: { goal: ['deleted-goal.md'] },
    });
    expect(stale.nodes.size).toBe(0);
  });

  it('fails loudly on undeclared parameters, inline expressions, or missing filter', async () => {
    const context = makeSpaceContext(VALID_DIR, SCHEMA_PATH);
    context.views = {
      simple: { expression: "WHERE resolvedType='goal'" },
      withGoal: { expression: 'WHERE $matchesIfSet(id, $goal)', parameters: { goal: { nodeOf: 'goal' } } },
    };

    await expect(
      assembleSpaceGraph(context, { filter: 'simple', filterParams: { goal: ['x'] } }),
    ).rejects.toMatchObject({ code: 'E_INVALID_OPTIONS' });

    await expect(
      assembleSpaceGraph(context, { filter: "WHERE resolvedType='goal'", filterParams: { goal: ['x'] } }),
    ).rejects.toMatchObject({ code: 'E_INVALID_OPTIONS' });

    await expect(assembleSpaceGraph(context, { filterParams: { goal: ['x'] } })).rejects.toMatchObject({
      code: 'E_INVALID_OPTIONS',
    });
    await expect(
      assembleSpaceGraph(context, { filter: 'withGoal', filterParams: { constructor: ['x'] } }),
    ).rejects.toMatchObject({ code: 'E_INVALID_OPTIONS' });

    context.views.reserved = {
      expression: 'WHERE $matchesIfSet(id, $count)',
      parameters: { count: { nodeOf: 'goal' } },
    };
    await expect(
      assembleSpaceGraph(context, { filter: 'reserved', filterParams: { count: ['x'] } }),
    ).rejects.toMatchObject({ code: 'E_CONFIG_INVALID' });

    context.views.selectOnly = {
      expression: 'SELECT ancestors',
      parameters: { goal: { nodeOf: 'goal' } },
    };
    await expect(assembleSpaceGraph(context, { filter: 'selectOnly' })).rejects.toMatchObject({
      code: 'E_CONFIG_INVALID',
    });
  });

  it('resolves schema $metadata.views, lets space config override them, and validates parameter types at load time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sctx-schema-views-'));
    try {
      const schemaPath = join(dir, 'schema.json');
      writeFileSync(
        schemaPath,
        JSON.stringify({
          $id: 'sctx://schema-views',
          $metadata: {
            hierarchy: { levels: ['goal', 'task'] },
            views: {
              byGoal: {
                expression: 'WHERE $matchesIfSet(id, $goal)',
                parameters: { goal: { nodeOf: 'goal', title: 'Goal' } },
              },
              onlySchema: { expression: "WHERE resolvedType='goal'" },
            },
          },
          oneOf: [
            { type: 'object', properties: { type: { const: 'goal' }, title: { type: 'string' } }, required: ['type'] },
            { type: 'object', properties: { type: { const: 'task' }, title: { type: 'string' } }, required: ['type'] },
          ],
        }),
      );
      writeFileSync(join(dir, 'g1.md'), '---\ntype: goal\ntitle: Launch\n---\n');
      writeFileSync(join(dir, 't1.md'), '---\ntype: task\ntitle: Ship\n---\n');

      const context = makeSpaceContext(dir, schemaPath);
      const full = await assembleSpaceGraph(context);

      // Schema-defined view resolves without any space config `views`.
      const params = resolveFilterViewParameters(context, 'byGoal', full);
      expect(params.map((p) => p.name)).toEqual(['goal']);
      const filtered = await assembleSpaceGraph(context, { filter: 'byGoal', filterParams: { goal: ['g1.md'] } });
      expect([...filtered.nodes.keys()]).toEqual(['g1.md' as NodeId]);

      // Space config view overrides the schema view of the same name when reconciled by createSpaceContext.
      const overriddenContext = createSpaceContext(
        'test',
        {
          spaces: [
            {
              name: 'test',
              path: dir,
              schema: schemaPath,
              views: {
                byGoal: { expression: "WHERE resolvedType='task'" },
                onlySpace: { expression: "WHERE resolvedType='goal'" },
              },
            },
          ],
        },
        { configDir: dir },
      );
      expect(Object.keys(overriddenContext.views).sort()).toEqual(['byGoal', 'onlySchema', 'onlySpace']);
      const overridden = await assembleSpaceGraph(overriddenContext, { filter: 'byGoal' });
      expect([...overridden.nodes.keys()]).toEqual(['t1.md' as NodeId]);

      // Invalid parameter nodeOf type in $metadata.views fails at schema load time.
      const badSchemaPath = join(dir, 'bad-schema.json');
      writeFileSync(
        badSchemaPath,
        JSON.stringify({
          $id: 'sctx://bad-schema-views',
          $metadata: {
            views: {
              broken: {
                expression: 'WHERE true',
                parameters: { x: { nodeOf: 'no_such_type' } },
              },
            },
          },
          oneOf: [{ type: 'object', properties: { type: { const: 'goal' } }, required: ['type'] }],
        }),
      );
      expect(() => loadSchema(badSchemaPath)).toThrow(/no_such_type/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('pruneFilterParams', () => {
  const params = [
    {
      name: 'goal',
      title: 'Goal',
      options: [
        { value: 'g1.md', label: 'Launch' },
        { value: 'g2.md', label: 'Grow' },
      ],
    },
    {
      name: 'status',
      title: 'Status',
      options: [{ value: 'active', label: 'active' }],
    },
  ];

  it('drops removed parameter names and stale values while preserving valid selections', () => {
    expect(
      pruneFilterParams(params, {
        goal: ['g1.md', 'deleted.md'],
        status: ['archived'],
        removedParam: ['x'],
      }),
    ).toEqual({ goal: ['g1.md'] });
    expect(pruneFilterParams(params, undefined)).toEqual({});
  });
});
