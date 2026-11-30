import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Config, loadConfig, setConfigPath } from '../../src/config';
import type { SemanticJudgeProvider } from '../../src/judge/types';
import { readSpace } from '../../src/read/read-space';
import { createSpaceContext } from '../../src/space-context';
import type { FileValidationResult } from '../../src/types';
import { validateFile, validateNodes, validateSpace } from '../../src/validate';
import { ofKind } from '../helpers/issues';

const META =
  'https://raw.githubusercontent.com/mindsocket/structured-context/main/schemas/generated/latest/_structured_context_schema_meta.json';

describe('config validation.severity overrides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sctx-severity-overrides-'));
  afterAll(() => {
    setConfigPath(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  const schemaPath = join(dir, 'schema.json');
  writeFileSync(
    schemaPath,
    JSON.stringify({
      $schema: META,
      $id: 'sctx://severity-overrides.test',
      $metadata: {
        hierarchy: {
          levels: [{ type: 'goal' }, { type: 'task' }],
        },
        rules: [
          {
            id: 'goal-must-have-owner',
            category: 'validation',
            description: 'Goal must declare owner',
            type: 'goal',
            expression: '$exists(current.owner)',
          },
          {
            id: 'task-has-estimate',
            category: 'workflow',
            description: 'Task should have an estimate',
            type: 'task',
            expression: '$exists(current.estimate)',
          },
          {
            id: 'goal-quality',
            category: 'coherence',
            description: 'Goal should be clear',
            type: 'goal',
            semantic: {
              verdicts: {
                clear: 'Goal is clear.',
                vague: 'Goal is vague.',
                unbounded: 'Goal has no scope.',
              },
              severity: {
                vague: 'warning',
                unbounded: 'error',
              },
            },
          },
          {
            id: 'task-tone',
            category: 'coherence',
            description: 'Task tone check',
            type: 'task',
            semantic: true,
          },
        ],
      },
      oneOf: [
        {
          type: 'object',
          properties: { type: { const: 'goal' }, title: { type: 'string' }, owner: { type: 'string' } },
          required: ['type', 'title'],
        },
        {
          type: 'object',
          properties: {
            type: { const: 'task' },
            title: { type: 'string' },
            parent: { type: 'string' },
            estimate: { type: 'number' },
          },
          required: ['type', 'title'],
        },
      ],
    }),
  );

  const space = join(dir, 'space');
  mkdirSync(space, { recursive: true });
  writeFileSync(join(space, 'Untyped.md'), 'Plain markdown without frontmatter.\n');
  writeFileSync(join(space, 'OtherSchema.md'), ['---', 'type: opportunity', '---', ''].join('\n'));
  writeFileSync(join(space, 'Goal.md'), ['---', 'type: goal', '---', 'See [[MissingContent]].\n'].join('\n'));
  writeFileSync(join(space, 'Task.md'), ['---', 'type: task', 'parent: "[[Goal]]"', '---', ''].join('\n'));

  it('overrides non-rule checks (no-type, invalid-type, content-link) in both validateSpace and validateFile', async () => {
    const config: Config = {
      spaces: [
        {
          name: 'kb',
          path: space,
          schema: schemaPath,
          validation: {
            severity: {
              'no-type': 'info',
              'invalid-type': 'info',
              'content-link': 'ignore',
              rules: {
                'goal-must-have-owner': 'ignore',
                'task-has-estimate': 'ignore',
              },
            },
          },
        },
      ],
    };

    const ctx = createSpaceContext('kb', config, { configDir: dir });
    const result = await validateSpace(ctx);

    const parseIssues = ofKind(result.issues, 'parse');
    expect(parseIssues).toHaveLength(1);
    expect(parseIssues[0]?.severity).toBe('info');

    const schemaIssues = ofKind(result.issues, 'schema');
    expect(schemaIssues).toHaveLength(1);
    expect(schemaIssues[0]?.severity).toBe('info');

    expect(ofKind(result.issues, 'content-link')).toHaveLength(0);
    expect(result.issues.filter((i) => i.severity === 'error')).toHaveLength(0);

    // validateFile applies the same parse and schema overrides
    const untypedFile = (await validateFile(join(space, 'Untyped.md'), ctx)) as FileValidationResult;
    expect(untypedFile.issues[0]?.severity).toBe('info');
    expect(untypedFile.errorCount).toBe(0);

    const otherFile = (await validateFile(join(space, 'OtherSchema.md'), ctx)) as FileValidationResult;
    expect(otherFile.issues[0]?.severity).toBe('info');
    expect(otherFile.errorCount).toBe(0);
  });

  it('overrides deterministic rule severities and updates cascade gating accordingly', async () => {
    // Baseline: goal-must-have-owner (error) gates Task.md's task-has-estimate rule
    const baseConfig: Config = { spaces: [{ name: 'kb', path: space, schema: schemaPath }] };
    const baseResult = await validateSpace(createSpaceContext('kb', baseConfig, { configDir: dir }));
    expect(ofKind(baseResult.issues, 'gated').map((i) => String(i.nodeId))).toEqual(['Task.md']);

    // Lowering goal-must-have-owner to warning stops gating, and raising task-has-estimate to error fails Task.md
    const overrideConfig: Config = {
      spaces: [
        {
          name: 'kb',
          path: space,
          schema: schemaPath,
          validation: {
            severity: {
              rules: {
                'goal-must-have-owner': 'warning',
                'task-has-estimate': 'error',
              },
            },
          },
        },
      ],
    };

    const result = await validateSpace(createSpaceContext('kb', overrideConfig, { configDir: dir }));
    expect(ofKind(result.issues, 'gated')).toHaveLength(0);
    const ruleIssues = ofKind(result.issues, 'rule');
    expect(ruleIssues.find((i) => i.ruleId === 'goal-must-have-owner')?.severity).toBe('warning');
    expect(ruleIssues.find((i) => i.ruleId === 'task-has-estimate')?.severity).toBe('error');
  });

  it('merges semantic rule verdict overrides and runs ignored semantic rules without reporting', async () => {
    const judgedRuleIds: string[] = [];
    const provider: SemanticJudgeProvider = {
      name: 'stub',
      async evaluate(input) {
        const out: Record<string, { verdict: string; evidence: string }> = {};
        for (const rule of input.rules) {
          judgedRuleIds.push(rule.id);
          out[rule.id] =
            rule.id === 'goal-quality'
              ? { verdict: 'unbounded', evidence: 'No boundary stated.' }
              : { verdict: 'fail', evidence: 'Too informal.' };
        }
        return out;
      },
    };

    const config: Config = {
      spaces: [
        {
          name: 'kb',
          path: space,
          schema: schemaPath,
          validation: {
            severity: {
              rules: {
                'goal-must-have-owner': 'warning',
                'goal-quality': { unbounded: 'info' },
                'task-tone': 'ignore',
              },
            },
          },
        },
      ],
    };

    const ctx = createSpaceContext('kb', config, { configDir: dir });
    const read = await readSpace(ctx);
    const result = await validateNodes(ctx, read.nodes, read, { judge: { provider } });

    const goalQuality = ofKind(result.issues, 'rule').find((i) => i.ruleId === 'goal-quality');
    expect(goalQuality?.verdict).toBe('unbounded');
    expect(goalQuality?.severity).toBe('info');

    // task-tone ran (verdict recorded by judge) but was not reported
    expect(judgedRuleIds).toContain('task-tone');
    expect(ofKind(result.issues, 'rule').find((i) => i.ruleId === 'task-tone')).toBeUndefined();
  });

  it('validates per-space validation.severity config via loadConfig', () => {
    const cfgPath = join(dir, 'sctx.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        spaces: [
          {
            name: 'kb',
            path: space,
            schema: schemaPath,
            validation: { severity: { 'invalid-type': 'warning', rules: { r1: { bad: 'ignore' } } } },
          },
        ],
      }),
    );
    setConfigPath(cfgPath);
    const loaded = loadConfig();
    expect(loaded.spaces[0]?.validation?.severity?.['invalid-type']).toBe('warning');
    expect(loaded.spaces[0]?.validation?.severity?.rules?.r1).toEqual({ bad: 'ignore' });
  });
});
