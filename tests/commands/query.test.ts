import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { type QueryOptions, query, queryNodes } from '../../src/commands/query';
import { SctxError } from '../../src/errors';
import { makeSpaceContext } from '../helpers/context';

const VALID_DIR = join(import.meta.dir, '../fixtures/general/valid-ost');
const OPPORTUNITIES_AND_ANCESTORS = "SELECT ancestors WHERE resolvedType='opportunity'";

function makeContext() {
  const context = makeSpaceContext(VALID_DIR);
  context.views = {
    ...context.views,
    'opportunity-titles': { expression: OPPORTUNITIES_AND_ANCESTORS, fields: ['opportunity.title'] },
  };
  return context;
}

async function captureQuery(options: QueryOptions): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (msg: string) => lines.push(msg);
  try {
    await query(makeContext(), options);
  } finally {
    console.log = original;
  }
  return lines;
}

async function queryRows(options: QueryOptions): Promise<Record<string, unknown>[]> {
  return (await captureQuery(options)).map((line) => JSON.parse(line));
}

describe('queryNodes', () => {
  it('returns only nodes matching the filter', async () => {
    const context = makeContext();
    const all = await queryNodes(context);
    const { nodes } = await queryNodes(context, { filter: "resolvedType='goal'" });
    expect(nodes.length).toBeGreaterThan(0);
    expect(nodes.length).toBeLessThan(all.nodes.length);
    for (const node of nodes) expect(node.resolvedType).toBe('goal');
  });
});

describe('query jsonl rows', () => {
  it('prints one row per node with id, resolvedType and parent ids, and all fields by default', async () => {
    const rows = await queryRows({ filter: OPPORTUNITIES_AND_ANCESTORS });
    const opportunity = rows.find((r) => r.id === 'Technical Skills.md');
    expect(opportunity).toMatchObject({
      id: 'Technical Skills.md',
      resolvedType: 'opportunity',
      resolvedParentIds: ['Career Growth.md'],
      title: 'Technical Skills',
      priority: expect.anything(),
    });
    expect(opportunity).not.toHaveProperty('type');
    expect(rows.find((r) => r.id === 'Personal Vision.md')).not.toHaveProperty('resolvedParentIds');
  });

  it('applies a bare field to every row and a type.field to rows of that type only', async () => {
    const rows = await queryRows({ filter: OPPORTUNITIES_AND_ANCESTORS, fields: ['status', 'goal.priority'] });
    const goal = rows.find((r) => r.resolvedType === 'goal');
    const opportunity = rows.find((r) => r.id === 'Technical Skills.md');
    expect(Object.keys(goal ?? {})).toEqual(['id', 'resolvedType', 'resolvedParentIds', 'status', 'priority']);
    expect(Object.keys(opportunity ?? {})).toEqual(['id', 'resolvedType', 'resolvedParentIds', 'status']);
  });

  it('keeps related nodes as their own rows rather than joining their fields', async () => {
    const rows = await queryRows({ filter: OPPORTUNITIES_AND_ANCESTORS, fields: ['goal.title'] });
    expect(rows.find((r) => r.resolvedType === 'goal')).toMatchObject({ title: 'Career Growth' });
    expect(rows.find((r) => r.id === 'Technical Skills.md')).toEqual({
      id: 'Technical Skills.md',
      resolvedType: 'opportunity',
      resolvedParentIds: ['Career Growth.md'],
    });
  });

  it("uses the named filter view's fields, and --fields overrides them", async () => {
    const fromView = await queryRows({ filter: 'opportunity-titles' });
    expect(fromView.find((r) => r.id === 'Technical Skills.md')).toHaveProperty('title', 'Technical Skills');
    expect(fromView.find((r) => r.resolvedType === 'goal')).not.toHaveProperty('title');

    const overridden = await queryRows({ filter: 'opportunity-titles', fields: ['goal.title'] });
    expect(overridden.find((r) => r.id === 'Technical Skills.md')).not.toHaveProperty('title');
    expect(overridden.find((r) => r.resolvedType === 'goal')).toHaveProperty('title', 'Career Growth');
  });

  it('rejects unknown fields and types before any output', async () => {
    for (const fields of [['nonexistent'], ['goal.nonexistent'], ['nonexistent.title']]) {
      await expect(captureQuery({ fields })).rejects.toBeInstanceOf(SctxError);
    }
  });
});

describe('query json and graph formats', () => {
  it('prints the full parsed record as json', async () => {
    const parsed = JSON.parse((await captureQuery({ format: 'json' })).join('\n'));
    expect(parsed.nodes.length).toBeGreaterThan(0);
    expect(parsed).toHaveProperty('diagnostics');
    expect(parsed.nodes[0]).toHaveProperty('resolvedParents');
  });

  it('rejects --fields with a format other than jsonl, and an unknown format', async () => {
    await expect(captureQuery({ format: 'graph', fields: ['title'] })).rejects.toBeInstanceOf(SctxError);
    await expect(captureQuery({ format: 'xml' })).rejects.toBeInstanceOf(SctxError);
  });

  it('leaves view fields out of the space graph format', async () => {
    const parsed = JSON.parse((await captureQuery({ format: 'graph' })).join('\n'));
    expect(parsed.views['opportunity-titles']).toEqual({ expression: OPPORTUNITIES_AND_ANCESTORS });
  });
});
