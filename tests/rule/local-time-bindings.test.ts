import { describe, expect, it, setSystemTime } from 'bun:test';
import type { SemanticJudgeProvider } from '../../src/judge/types';
import { buildTimeBindings } from '../../src/rule/expression';
import { evaluateRules } from '../../src/rule/gating';
import type { Rule } from '../../src/schema/metadata-contract';
import { buildSpaceGraph } from '../../src/space-graph';
import type { SpaceNode } from '../../src/types';
import { evaluateFlat, makeHierarchy, makeLevel, makeParentRef, makeSpaceNode } from '../test-helpers';

/** Build a Date with fixed local calendar fields and a deterministic `getTimezoneOffset()` return value. */
function localDateWithOffset(
  year: number,
  month: number,
  day: number,
  hours: number,
  minutes: number,
  seconds: number,
  tzOffsetMinutes: number,
): Date {
  const date = new Date(year, month - 1, day, hours, minutes, seconds);
  date.getTimezoneOffset = () => tzOffsetMinutes;
  return date;
}

describe('local-time rule bindings', () => {
  describe('buildTimeBindings', () => {
    it('formats positive, negative, zero, and fractional UTC offsets', () => {
      expect(buildTimeBindings(localDateWithOffset(2026, 12, 3, 11, 5, 0, -660))).toEqual({
        today_local: '2026-12-03',
        now_local: '2026-12-03T11:05:00+11:00',
        tzOffset: '+1100',
      });

      expect(buildTimeBindings(localDateWithOffset(2026, 1, 7, 4, 9, 8, 210))).toEqual({
        today_local: '2026-01-07',
        now_local: '2026-01-07T04:09:08-03:30',
        tzOffset: '-0330',
      });

      expect(buildTimeBindings(localDateWithOffset(2026, 6, 15, 0, 0, 0, 0))).toEqual({
        today_local: '2026-06-15',
        now_local: '2026-06-15T00:00:00+00:00',
        tzOffset: '+0000',
      });
    });
  });

  describe('expression and when evaluation', () => {
    const fixedNow = localDateWithOffset(2026, 12, 3, 11, 5, 0, -660);

    const nodes: SpaceNode[] = [
      makeSpaceNode('DueYesterday', 'task', { due: '2026-12-02' }),
      makeSpaceNode('DueToday', 'task', { due: '2026-12-03' }),
      makeSpaceNode('DueTomorrow', 'task', { due: '2026-12-04' }),
    ];

    it('binds $today_local, $now_local, and $tzOffset in node and global expressions', async () => {
      const expectedMillis = Date.parse('2026-12-03T11:05:00+11:00');
      const rules: Rule[] = [
        {
          id: 'due-not-past',
          category: 'workflow',
          description: 'Task must not be overdue',
          type: 'task',
          expression: 'current.due >= $today_local',
        },
        {
          id: 'now-and-offset',
          category: 'validation',
          description: 'Local datetime and tzOffset match the run clock',
          global: true,
          expression: `$now_local = '2026-12-03T11:05:00+11:00' and $tzOffset = '+1100' and $toMillis($now_local) = ${expectedMillis} and $length($now('[Y0001]-[M01]-[D01]', $tzOffset)) = 10`,
        },
      ];

      const issues = await evaluateFlat(nodes, rules, { nowOverride: fixedNow });
      expect(issues.map((i) => [i.ruleId, i.nodeId])).toEqual([['due-not-past', 'DueYesterday']]);
    });

    it('binds $today_local, $now_local, and $tzOffset in when clauses', async () => {
      const rules: Rule[] = [
        {
          id: 'due-today-needs-owner',
          category: 'workflow',
          description: 'Tasks due today need an owner',
          type: 'task',
          when: "current.due = $today_local and $tzOffset = '+1100' and $now_local = '2026-12-03T11:05:00+11:00'",
          expression: '$exists(current.owner)',
        },
      ];

      const issues = await evaluateFlat(nodes, rules, { nowOverride: fixedNow });
      expect(issues.map((i) => [i.ruleId, i.nodeId])).toEqual([['due-today-needs-owner', 'DueToday']]);
    });

    it('does not leak cached bindings across consecutive runs with different nowOverride values', async () => {
      const rule: Rule = {
        id: 'due-not-past',
        category: 'workflow',
        description: 'Task must not be overdue',
        type: 'task',
        expression: 'current.due >= $today_local',
      };

      const firstRun = await evaluateFlat(nodes, [rule], {
        nowOverride: localDateWithOffset(2026, 12, 3, 9, 0, 0, 0),
      });
      const secondRun = await evaluateFlat(nodes, [rule], {
        nowOverride: localDateWithOffset(2026, 12, 4, 9, 0, 0, 0),
      });

      expect(firstRun.map((i) => i.nodeId as string)).toEqual(['DueYesterday']);
      expect(secondRun.map((i) => i.nodeId as string)).toEqual(['DueYesterday', 'DueToday']);
    });
  });

  describe('single-run consistency', () => {
    it('computes $today_local and $now_local once per validation run even if the clock advances mid-run', async () => {
      const startTime = new Date(2026, 11, 3, 23, 59, 59);
      const nextDay = new Date(2026, 11, 4, 0, 0, 5);
      const expected = buildTimeBindings(startTime);

      const hierarchy = makeHierarchy([makeLevel('goal'), makeLevel('task')]);
      const goal = makeSpaceNode('Goal', 'goal');
      const task = makeSpaceNode('Task', 'task', {}, undefined, [makeParentRef('Goal')]);
      const graph = buildSpaceGraph([goal, task], hierarchy);

      const rules: Rule[] = [
        {
          id: 'goal-semantic',
          category: 'coherence',
          description: 'Goal check that advances the clock between hierarchy levels',
          type: 'goal',
          semantic: {},
        },
        {
          id: 'task-sees-start-time',
          category: 'validation',
          description: 'Child level still sees the run start time',
          type: 'task',
          expression: `$today_local = '${expected.today_local}' and $now_local = '${expected.now_local}' and $tzOffset = '${expected.tzOffset}'`,
        },
        {
          id: 'task-when-sees-start-time',
          category: 'workflow',
          description: 'Child level when clause still sees the run start time',
          type: 'task',
          when: `$today_local = '${expected.today_local}'`,
          expression: 'false',
        },
      ];

      let clockAdvanced = false;
      const provider: SemanticJudgeProvider = {
        name: 'clock-advancing-mock',
        evaluate: () => Promise.reject(new Error('expected evaluateNodes')),
        evaluateNodes: async (inputs) => {
          setSystemTime(nextDay);
          clockAdvanced = true;
          return inputs.map((i) => Object.fromEntries(i.rules.map((r) => [r.id, { verdict: 'pass' }])));
        },
      };

      setSystemTime(startTime);
      try {
        const result = await evaluateRules([goal, task], rules, graph, new Map(), { judge: { provider } });
        expect(clockAdvanced).toBe(true);
        expect(result.issues.filter((i) => i.kind === 'rule').map((i) => i.ruleId)).toEqual([
          'task-when-sees-start-time',
        ]);
      } finally {
        setSystemTime();
      }
    });
  });
});
