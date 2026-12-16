import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { type Config, createSpaceContext, generateSchemaTypes, loadSchema, readSpace } from '../../src/api';
import { typesSchema } from '../../src/commands/schemas';
import { bundledSchemasDir } from '../../src/schema/schema';
import type { SchemaWithMetadata } from '../../src/types';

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

function makeCustomSchemaDir(): { dir: string; schemaPath: string } {
  const dir = makeTempDir('sctx-typegen-');
  const schemaPath = join(dir, 'work_items.json');
  writeFileSync(
    schemaPath,
    JSON.stringify({
      $schema: META,
      $id: 'sctx://work_items',
      title: 'Work Items',
      $metadata: {
        hierarchy: { levels: ['epic', 'task'] },
        aliases: { story: 'task' },
      },
      oneOf: [{ $ref: '#/$defs/epic' }, { $ref: '#/$defs/task' }],
      $defs: {
        priority_level: {
          type: 'string',
          enum: ['low', 'high'],
        },
        reference: {
          type: 'object',
          description: 'Pointer with */ comment edge case',
          properties: {
            kind: { type: 'string', enum: ['url', 'ticket'] },
            'external-id': { type: 'string' },
          },
          required: ['kind', 'external-id'],
          additionalProperties: false,
        },
        epic: {
          type: 'object',
          allOf: [
            { $ref: 'sctx://core/_sctx_base#/$defs/baseNodeProps' },
            {
              properties: {
                type: { const: 'epic' },
                priority: { $ref: '#/$defs/priority_level' },
                status: { type: 'string', enum: ['draft', 'active', 'done'] },
              },
              required: ['type', 'status'],
            },
            {
              if: { properties: { status: { const: 'done' } } },
              // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword
              then: { required: ['priority'] },
            },
            { not: { required: ['forbidden'] } },
          ],
          unevaluatedProperties: false,
        },
        task: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['task', 'story'] },
            ref: { $ref: '#/$defs/reference' },
            labels: { type: 'array', items: { type: 'string' } },
          },
          required: ['type'],
        },
      },
    }),
  );
  return { dir, schemaPath };
}

describe('generateSchemaTypes', () => {
  it('emits BaseNodeProps, helper types, enum tuples, closed/open node types, and discriminated SpaceNode union', () => {
    const { schemaPath } = makeCustomSchemaDir();
    const loaded = loadSchema(schemaPath);
    const code = generateSchemaTypes(loaded, { sourceLabel: 'schema/work_items.json' });

    expect(code).toContain('// Generated from schema/work_items.json. Do not edit by hand.');
    expect(code).not.toContain('Not in the SpaceNode union');
    expect(code).toContain("import type { SpaceNode } from 'structured-context/api';");

    // BaseNodeProps emitted as a closed mixin type (no index signature)
    expect(code).toContain('export type BaseNodeProps = {\n  title: string;');
    const baseBlock = code.slice(
      code.indexOf('export type BaseNodeProps'),
      code.indexOf('export const PRIORITY_LEVEL'),
    );
    expect(baseBlock).not.toContain('[key: string]: unknown');

    // Helper enum def and object def with sanitized JSDoc and quoted non-identifier key
    expect(code).toContain("export const PRIORITY_LEVEL_VALUES = ['low', 'high'] as const;");
    expect(code).toContain('export type PriorityLevel = (typeof PRIORITY_LEVEL_VALUES)[number];');
    expect(code).toContain('/** Pointer with * / comment edge case */');
    expect(code).toContain("export const REFERENCE_KIND_VALUES = ['url', 'ticket'] as const;");
    expect(code).toContain("  'external-id': string;");

    // Closed node (unevaluatedProperties: false) omits baseNodeProps fields and index signature;
    // conditional `if`/`then` keeps `priority` optional.
    expect(code).toContain("export const EPIC_STATUS_VALUES = ['draft', 'active', 'done'] as const;");
    const epicStart = code.indexOf('export type EpicData = {');
    const epicEnd = code.indexOf('};', epicStart) + 2;
    const epicBlock = code.slice(epicStart, epicEnd);
    expect(epicBlock).toContain("  type: 'epic';");
    expect(epicBlock).toContain('  priority?: PriorityLevel;');
    expect(epicBlock).toContain('  status: (typeof EPIC_STATUS_VALUES)[number];');
    expect(epicBlock).not.toContain('title:');
    expect(epicBlock).not.toContain('[key: string]: unknown');

    // Open node (no additionalProperties/unevaluatedProperties: false) keeps index signature
    const taskStart = code.indexOf('export type TaskData = {');
    const taskEnd = code.indexOf('};', taskStart) + 2;
    const taskBlock = code.slice(taskStart, taskEnd);
    expect(taskBlock).toContain("  type: 'task' | 'story';");
    expect(taskBlock).toContain('  ref?: Reference;');
    expect(taskBlock).toContain('  labels?: string[];');
    expect(taskBlock).toContain('  [key: string]: unknown;');

    // Discriminated union uses generic SpaceNode; resolvedType excludes the `story` alias, raw type keeps it
    expect(code).toContain("export type EpicSpaceNode = SpaceNode<BaseNodeProps & EpicData, 'epic'>;");
    expect(code).toContain("export type TaskSpaceNode = SpaceNode<TaskData, 'task', 'task' | 'story'>;");
    expect(code).toContain('export type WorkItemsSpaceNode = EpicSpaceNode | TaskSpaceNode;');

    // Deterministic output across repeated runs
    expect(generateSchemaTypes(loaded, { sourceLabel: 'schema/work_items.json' })).toBe(code);
  });

  it('resolves external oneOf $refs in bundled schemas (strategy_general.json)', () => {
    const loaded = loadSchema(join(bundledSchemasDir, 'strategy_general.json'));
    const code = generateSchemaTypes(loaded);

    expect(code).toContain('export type BaseNodeProps = {');
    expect(code).toContain('export type GoalData = {');
    expect(code).toContain(
      "export type GoalSpaceNode = SpaceNode<BaseNodeProps & GoalData, 'goal', 'goal' | 'outcome'>;",
    );
    expect(code).toContain('export type StrategyAndOpportunityLadderSpaceNode =');
  });

  it('throws E_SCHEMA_INVALID when an external $ref is missing from the registry', () => {
    const schema: SchemaWithMetadata = {
      $id: 'sctx://test/broken',
      oneOf: [{ $ref: 'sctx://missing/partial#/$defs/item' }],
      metadata: {},
    };
    expect(() => generateSchemaTypes({ schema, schemaRefRegistry: new Map() })).toThrow(
      expect.objectContaining({ code: 'E_SCHEMA_INVALID' }),
    );
  });

  it('throws E_SCHEMA_INVALID for a schema without a root oneOf (okf.json)', () => {
    const loaded = loadSchema(join(bundledSchemasDir, 'okf.json'));
    expect(() => generateSchemaTypes(loaded)).toThrow(expect.objectContaining({ code: 'E_SCHEMA_INVALID' }));
  });

  it('throws E_SCHEMA_INVALID naming both refs when distinct node defs share a $defs key', () => {
    const itemSchema = (type: string) => ({
      $defs: { item: { type: 'object', properties: { type: { const: type } }, required: ['type'] } },
    });
    const schema: SchemaWithMetadata = {
      $id: 'sctx://test/collide',
      oneOf: [{ $ref: 'sctx://a#/$defs/item' }, { $ref: 'sctx://b#/$defs/item' }],
      metadata: {},
    };
    const schemaRefRegistry = new Map([
      ['sctx://a', itemSchema('bug')],
      ['sctx://b', itemSchema('feature')],
    ]);
    expect(() => generateSchemaTypes({ schema, schemaRefRegistry })).toThrow(
      expect.objectContaining({
        code: 'E_SCHEMA_INVALID',
        message: expect.stringMatching(/sctx:\/\/a#\/\$defs\/item.*sctx:\/\/b#\/\$defs\/item/),
      }),
    );
  });

  it('throws E_SCHEMA_INVALID when the union name or an enum tuple would be declared twice', () => {
    const titleClash: SchemaWithMetadata = {
      $id: 'sctx://test/title-clash',
      title: 'Task',
      oneOf: [{ $ref: '#/$defs/task' }],
      $defs: { task: { type: 'object', properties: { type: { const: 'task' } }, required: ['type'] } },
      metadata: {},
    };
    const enumClash: SchemaWithMetadata = {
      $id: 'sctx://test/enum-clash',
      oneOf: [{ $ref: '#/$defs/goal' }],
      $defs: {
        goal_status: { type: 'string', enum: ['open', 'done'] },
        goal: {
          type: 'object',
          properties: { type: { const: 'goal' }, status: { type: 'string', enum: ['a', 'b'] } },
          required: ['type'],
        },
      },
      metadata: {},
    };
    for (const schema of [titleClash, enumClash]) {
      expect(() => generateSchemaTypes({ schema, schemaRefRegistry: new Map() })).toThrow(
        expect.objectContaining({ code: 'E_SCHEMA_INVALID' }),
      );
    }
  });

  it('emits a node def once when the root oneOf references it twice', () => {
    const schema: SchemaWithMetadata = {
      $id: 'sctx://test/repeat',
      title: 'Repeat',
      oneOf: [{ $ref: '#/$defs/note' }, { $ref: '#/$defs/note' }],
      $defs: { note: { type: 'object', properties: { type: { const: 'note' } }, required: ['type'] } },
      metadata: {},
    };
    const code = generateSchemaTypes({ schema, schemaRefRegistry: new Map() });
    expect(code.match(/export type NoteData = /g)).toHaveLength(1);
    expect(code).toContain('export type RepeatSpaceNode = NoteSpaceNode;');
  });

  it('names node types left out of the SpaceNode union in the header', () => {
    const schema: SchemaWithMetadata = {
      $id: 'sctx://test/untyped',
      title: 'Mixed',
      oneOf: [{ $ref: '#/$defs/note' }, { $ref: '#/$defs/loose' }],
      $defs: {
        note: { type: 'object', properties: { type: { const: 'note' } }, required: ['type'] },
        loose: { type: 'object', properties: { type: { type: 'string' } }, required: ['type'] },
      },
      metadata: {},
    };
    const code = generateSchemaTypes({ schema, schemaRefRegistry: new Map() });

    expect(code).toContain('// Not in the SpaceNode union (no string const or enum for `type`): LooseData.');
    expect(code).toContain('export type LooseData = {');
    expect(code).toContain('export type MixedSpaceNode = NoteSpaceNode;');
  });
});

describe('generated SpaceNode union with readSpace<TNode>', () => {
  const repoRoot = resolve(import.meta.dir, '../..');

  const consumerSource = `import type { WorkItemsSpaceNode } from './types';

export function summarize(nodes: WorkItemsSpaceNode[]): string[] {
  return nodes.map((node) => {
    switch (node.resolvedType) {
      case 'epic':
        return \`epic:\${node.schemaData.title}:\${node.schemaData.status}:\${node.schemaData.priority}\`;
      case 'task':
        return \`task:\${node.type === 'story' ? 'alias' : 'canonical'}:\${node.schemaData.labels?.join(',')}\`;
    }
  });
}

export function isStory(node: WorkItemsSpaceNode): boolean {
  // @ts-expect-error resolvedType never holds a type alias
  return node.resolvedType === 'story';
}
`;

  function typeCheck(files: string[]): string[] {
    const program = ts.createProgram(files, {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      noUncheckedIndexedAccess: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.Preserve,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      verbatimModuleSyntax: true,
      types: ['bun'],
      typeRoots: [join(repoRoot, 'node_modules', '@types')],
      paths: { 'structured-context/api': [join(repoRoot, 'src', 'api.ts')] },
    });
    return files.flatMap((file) =>
      ts
        .getPreEmitDiagnostics(program, program.getSourceFile(file))
        .map((d) => `${file}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`),
    );
  }

  it('type-checks a consumer that narrows schemaData by resolvedType, and matches runtime nodes', async () => {
    const { dir, schemaPath } = makeCustomSchemaDir();
    const typesPath = join(dir, 'types.ts');
    const consumerPath = join(dir, 'consumer.ts');
    writeFileSync(typesPath, generateSchemaTypes(loadSchema(schemaPath)));
    writeFileSync(consumerPath, consumerSource);

    expect(typeCheck([typesPath, consumerPath])).toEqual([]);

    const spaceDir = join(dir, 'space');
    mkdirSync(spaceDir);
    writeFileSync(join(spaceDir, 'Launch.md'), '---\ntype: epic\nstatus: active\npriority: high\n---\n');
    writeFileSync(join(spaceDir, 'Ship.md'), '---\ntype: story\nlabels:\n  - core\n---\n');
    const config: Config = { spaces: [{ name: 'work', path: spaceDir, schema: schemaPath }] };
    const { nodes } = await readSpace(createSpaceContext('work', config, { configDir: dir }));

    const consumer = (await import(consumerPath)) as { summarize: (nodes: unknown[]) => string[] };
    expect(consumer.summarize(nodes).sort()).toEqual(['epic:Launch:active:high', 'task:alias:core']);
  });
});

describe('typesSchema CLI command (--output)', () => {
  it('writes generated types to --output consistently across working directories', async () => {
    const { dir } = makeCustomSchemaDir();
    const subDir = join(dir, 'pkg');
    mkdirSync(subDir);
    const outFromRoot = join(dir, 'generated', 'types-root.ts');
    const outFromSub = join(dir, 'generated', 'types-sub.ts');
    const originalCwd = process.cwd();
    try {
      process.chdir(dir);
      await typesSchema('./work_items.json', { output: outFromRoot });
      process.chdir(subDir);
      await typesSchema('../work_items.json', { output: outFromSub });
    } finally {
      process.chdir(originalCwd);
    }

    const fromRoot = readFileSync(outFromRoot, 'utf-8');
    expect(fromRoot).toContain('export type WorkItemsSpaceNode = EpicSpaceNode | TaskSpaceNode;');
    expect(readFileSync(outFromSub, 'utf-8')).toBe(fromRoot);
  });
});
