import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assembleSpaceGraph, createSpaceContext, validateSpace } from '../../../src/api';

describe('markdown numeric string coercion', () => {
  const tmpDirs: string[] = [];
  const makeDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'sctx-num-coerce-'));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  });

  it('coerces strict numeric strings on number/integer fields across frontmatter and inline fields, while leaving string and invalid values untouched', async () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, 'Vision.md'),
      `---
type: vision
status: active
summary: "42"
---

## Embedded Goal [type:: goal] [status:: active] [order:: 2.5]
`,
    );
    writeFileSync(
      join(dir, 'Goal B.md'),
      `---
type: goal
status: active
parent: "[[Vision]]"
order: "10"
---
`,
    );
    writeFileSync(
      join(dir, 'Goal A.md'),
      `---
type: goal
status: active
parent: "[[Vision]]"
order: "1"
---
`,
    );
    writeFileSync(
      join(dir, 'Opp.md'),
      `---
type: opportunity
status: active
parent: "[[Goal A]]"
impact: "4"
---
`,
    );
    writeFileSync(
      join(dir, 'Bad Order.md'),
      `---
type: goal
status: active
parent: "[[Vision]]"
order: "not-a-number"
---
`,
    );

    const context = createSpaceContext(
      'test',
      { spaces: [{ name: 'test', path: dir, schema: 'strategy_general.json' }] },
      { configDir: dir },
    );
    const result = await validateSpace(context);
    const graph = await assembleSpaceGraph(context);

    // Non-numeric string still fails schema validation
    const schemaErrors = result.issues.filter((i) => i.kind === 'schema');
    expect(schemaErrors).toHaveLength(1);
    expect(schemaErrors[0]?.nodeId as string).toBe('Bad Order.md');

    // Valid numeric strings coerced to numbers and sorted ascending
    const visionChildren = graph.hierarchyChildren.get('Vision.md' as never) ?? [];
    expect(visionChildren.map((n) => [n.title, n.schemaData.order])).toEqual([
      ['Goal A', 1],
      ['Embedded Goal', 2.5],
      ['Goal B', 10],
      ['Bad Order', 'not-a-number'],
    ]);

    // Integer field coerced; string field with digits left as string
    expect(graph.nodes.get('Opp.md' as never)?.schemaData.impact).toBe(4);
    expect(graph.nodes.get('Vision.md' as never)?.schemaData.summary).toBe('42');
  });
});
