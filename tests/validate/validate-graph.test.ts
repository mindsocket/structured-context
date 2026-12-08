import { describe, expect, it } from 'bun:test';
import { resolveGraphEdges } from '../../src/read/resolve-graph-edges';
import { resolveNodeType } from '../../src/schema/schema';
import type { BaseNode, NodeId, SchemaMetadata, SpaceNode } from '../../src/types';
import { validateGraph, validateHierarchyStructure } from '../../src/validate/validate-graph';
import { makeHierarchy, makeLevel, makeNode, makeParentRef, withHierarchy } from '../test-helpers';

describe('validateGraph - selfRef field reference validation', () => {
  describe('fieldOn: child (default)', () => {
    const metaSelfRef: SchemaMetadata = {
      ...withHierarchy([makeLevel('mission'), makeLevel('goal', { selfRef: true })], { allowSkipLevels: false }),
    };
    const metaNoSelfRef: SchemaMetadata = {
      ...withHierarchy([makeLevel('mission'), makeLevel('goal')], { allowSkipLevels: false }),
    };

    it('allows goal.parent pointing to a goal when selfRef is true', () => {
      const baseNodes: BaseNode[] = [
        makeNode('Mission 1', 'mission'),
        makeNode('Goal 1', 'goal', { parent: '[[Mission 1]]' }),
        makeNode('Sub Goal', 'goal', { parent: '[[Goal 1]]' }),
      ];
      const { nodes, unresolvedRefs } = resolveGraphEdges(baseNodes, metaSelfRef);
      const issues = validateGraph(nodes, metaSelfRef, unresolvedRefs);
      expect(issues).toHaveLength(0);
    });

    it('reports violation for goal.parent pointing to a goal when selfRef is false', () => {
      const baseNodes: BaseNode[] = [
        makeNode('Goal 1', 'goal'),
        makeNode('Sub Goal', 'goal', { parent: '[[Goal 1]]' }),
      ];
      const { nodes, unresolvedRefs } = resolveGraphEdges(baseNodes, metaNoSelfRef);
      const issues = validateGraph(nodes, metaNoSelfRef, unresolvedRefs);
      expect(issues).toHaveLength(1);
      expect(issues[0]?.message).toContain('goal "Sub Goal" cannot have goal "Goal 1" as parent');
    });
  });

  describe('fieldOn: parent', () => {
    const meta: SchemaMetadata = {
      ...withHierarchy(
        [
          makeLevel('mission'),
          makeLevel('goal', { selfRef: true, fieldOn: 'parent', field: 'subgoals', multiple: true }),
        ],
        { allowSkipLevels: false },
      ),
    };

    it('allows goal.subgoals pointing to goals (self-ref)', () => {
      const baseNodes: BaseNode[] = [
        makeNode('Mission 1', 'mission', { subgoals: ['[[Goal 1]]', '[[Goal 2]]'] }),
        makeNode('Goal 1', 'goal', { subgoals: ['[[Goal 2]]'] }),
        makeNode('Goal 2', 'goal'),
      ];
      const { nodes, unresolvedRefs } = resolveGraphEdges(baseNodes, meta);
      const issues = validateGraph(nodes, meta, unresolvedRefs);
      expect(issues).toHaveLength(0);
    });

    it('reports violation for goal.subgoals pointing to a non-goal', () => {
      const baseNodes: BaseNode[] = [
        makeNode('Mission 1', 'mission'),
        makeNode('Goal 1', 'goal', { subgoals: ['[[Mission 1]]'] }),
      ];
      const { nodes, unresolvedRefs } = resolveGraphEdges(baseNodes, meta);
      const issues = validateGraph(nodes, meta, unresolvedRefs);
      expect(issues).toHaveLength(1);
      expect(issues[0]?.message).toContain('expected goal');
    });

    it('validates child types for level-0 selfRef with fieldOn: parent', () => {
      const rootSelfRefMeta: SchemaMetadata = {
        ...withHierarchy(
          [
            makeLevel('mission', { selfRef: true, fieldOn: 'parent', field: 'submissions', multiple: true }),
            makeLevel('goal'),
          ],
          { allowSkipLevels: false },
        ),
      };
      const baseNodes: BaseNode[] = [
        makeNode('Mission 1', 'mission', { submissions: ['[[Mission 2]]', '[[Goal 1]]'] }),
        makeNode('Mission 2', 'mission'),
        makeNode('Goal 1', 'goal'),
      ];
      const { nodes, unresolvedRefs } = resolveGraphEdges(baseNodes, rootSelfRefMeta);
      const issues = validateGraph(nodes, rootSelfRefMeta, unresolvedRefs);
      expect(issues).toHaveLength(1);
      expect(issues[0]?.message).toContain('expected mission');
    });
  });
});

describe('validate-graph', () => {
  const typeAliases = { outcome: 'goal' };

  const buildNode = (title: string, type: string, parentTitle?: string): SpaceNode => ({
    id: title as NodeId,
    title,
    type,
    schemaData: { title, type, status: 'active' },
    linkTargets: [title],
    resolvedParents: parentTitle ? [makeParentRef(parentTitle)] : [],
    resolvedType: resolveNodeType(type, typeAliases),
    resolvedLinks: [],
  });

  describe('hierarchy with selfRef', () => {
    const hierarchy = ['vision', 'mission', 'goal', 'opportunity', 'solution', 'experiment'];
    const metadata: SchemaMetadata = {
      ...withHierarchy(
        hierarchy.map((t) => makeLevel(t, { selfRef: ['goal', 'opportunity', 'solution'].includes(t) })),
        { allowSkipLevels: false },
      ),
      typeAliases,
    };

    it('passes when node has immediate parent in hierarchy', () => {
      const nodes: SpaceNode[] = [
        buildNode('My Vision', 'vision'),
        buildNode('My Mission', 'mission', 'My Vision'),
        buildNode('My Goal', 'goal', 'My Mission'),
      ];

      const issues = validateHierarchyStructure(nodes, metadata);
      expect(issues).toHaveLength(0);
    });

    it('passes when node has same-type parent if selfRef is true for that type', () => {
      const nodes: SpaceNode[] = [
        buildNode('Main Goal', 'goal'),
        buildNode('Sub Goal', 'goal', 'Main Goal'),
        buildNode('My Outcome', 'outcome', 'Sub Goal'),
        buildNode('Opportunity 1', 'opportunity', 'My Outcome'),
      ];

      const issues = validateHierarchyStructure(nodes, metadata);
      expect(issues).toHaveLength(0);
    });

    it('fails when node has same-type parent if selfRef is false for that type', () => {
      const nodes: SpaceNode[] = [buildNode('Mission 1', 'mission'), buildNode('Mission 2', 'mission', 'Mission 1')];

      const issues = validateHierarchyStructure(nodes, metadata);
      expect(issues).toHaveLength(1);
      expect(issues[0]?.nodeType).toBe('mission');
      expect(issues[0]?.parentType).toBe('mission');
      expect(issues[0]?.message).toContain('mission "Mission 2" cannot have mission "Mission 1" as parent');
    });

    it('fails when node skips hierarchy level', () => {
      const nodes: SpaceNode[] = [
        buildNode('My Vision', 'vision'),
        buildNode('My Goal', 'goal', 'My Vision'), // Skips mission
      ];

      const issues = validateHierarchyStructure(nodes, metadata);
      expect(issues).toHaveLength(1);
      expect(issues[0]?.nodeType).toBe('goal');
      expect(issues[0]?.parentType).toBe('vision');
      expect(issues[0]?.message).toContain('goal "My Goal" cannot have vision "My Vision" as parent');
    });

    it('fails when solution has goal as parent', () => {
      const nodes: SpaceNode[] = [buildNode('My Goal', 'goal'), buildNode('My Solution', 'solution', 'My Goal')];

      const issues = validateHierarchyStructure(nodes, metadata);
      expect(issues).toHaveLength(1);
      expect(issues[0]?.nodeType).toBe('solution');
      expect(issues[0]?.parentType).toBe('goal');
    });
  });

  describe('hierarchy with allowSkipLevels', () => {
    const hierarchy = ['vision', 'mission', 'goal', 'opportunity', 'solution', 'experiment'];
    const metadata: SchemaMetadata = {
      ...withHierarchy(
        hierarchy.map((t) => makeLevel(t, { selfRef: ['goal', 'opportunity', 'solution'].includes(t) })),
        { allowSkipLevels: true },
      ),
      typeAliases: {},
    };

    it('allows skipping hierarchy levels when allowSkipLevels is true', () => {
      const nodes: SpaceNode[] = [
        buildNode('My Vision', 'vision'),
        buildNode('My Solution', 'solution', 'My Vision'), // Skips mission, goal, outcome, opportunity
      ];

      const issues = validateHierarchyStructure(nodes, metadata);
      expect(issues).toHaveLength(0);
    });

    it('still requires parent to be above child in hierarchy', () => {
      const nodes: SpaceNode[] = [
        buildNode('My Goal', 'goal'),
        buildNode('My Vision', 'vision', 'My Goal'), // Vision under goal - backwards
      ];

      const issues = validateHierarchyStructure(nodes, metadata);
      expect(issues).toHaveLength(1);
      expect(issues[0]?.nodeType).toBe('vision');
      expect(issues[0]?.parentType).toBe('goal');
    });
  });

  describe('edge cases', () => {
    const hierarchy = ['vision', 'mission', 'goal', 'opportunity', 'solution', 'experiment'];
    const metadata: SchemaMetadata = {
      ...withHierarchy(
        hierarchy.map((t) => makeLevel(t, { selfRef: ['goal', 'opportunity', 'solution'].includes(t) })),
        { allowSkipLevels: false },
      ),
      typeAliases: {},
    };

    it('skips nodes not in hierarchy', () => {
      const nodes: SpaceNode[] = [buildNode('Dashboard', 'dashboard'), buildNode('Some Node', 'custom_type')];

      const issues = validateHierarchyStructure(nodes, metadata);
      expect(issues).toHaveLength(0);
    });

    it('skips nodes without a parent', () => {
      const nodes: SpaceNode[] = [buildNode('My Vision', 'vision'), buildNode('Orphan Goal', 'goal')];

      const issues = validateHierarchyStructure(nodes, metadata);
      expect(issues).toHaveLength(0);
    });

    it('skips nodes when parent node is not found', () => {
      // Missing parent references are already reported by the validate command.
      // Hierarchy validation only checks type relationships, so it skips nodes
      // whose parent cannot be found to avoid double-reporting.
      const nodes: SpaceNode[] = [buildNode('My Goal', 'goal', 'Nonexistent Parent')];

      const issues = validateHierarchyStructure(nodes, metadata);
      expect(issues).toHaveLength(0);
    });

    it('handles empty nodes array', () => {
      const issues = validateHierarchyStructure([], metadata);
      expect(issues).toHaveLength(0);
    });
  });

  describe('violation format', () => {
    const hierarchy = ['vision', 'mission', 'goal'];
    const metadata: SchemaMetadata = {
      ...withHierarchy(
        hierarchy.map((t) => makeLevel(t)),
        { allowSkipLevels: false },
      ),
      typeAliases: {},
    };

    it('includes all required fields in violation', () => {
      const nodes: SpaceNode[] = [buildNode('My Vision', 'vision'), buildNode('My Goal', 'goal', 'My Vision')];

      const issues = validateHierarchyStructure(nodes, metadata);
      expect(issues).toHaveLength(1);

      const v = issues[0]!;
      expect(v.nodeId as string).toBe('My Goal');
      expect(v.nodeType).toBe('goal');
      expect(v.nodeTitle).toBe('My Goal');
      expect(v.parentType).toBe('vision');
      expect(v.parentTitle).toBe('My Vision');
      expect(v.message).toBe('Invalid parent: goal "My Goal" cannot have vision "My Vision" as parent');
    });
  });
});

describe('validateHierarchyStructure - multiple hierarchies', () => {
  // "work" forbids skipping levels; "skills" allows it.
  const work = makeHierarchy([makeLevel('goal'), makeLevel('project'), makeLevel('task')], { name: 'work' });
  const skills = makeHierarchy([makeLevel('area'), makeLevel('skill'), makeLevel('technique')], {
    name: 'skills',
    allowSkipLevels: true,
  });
  const metadata: SchemaMetadata = { hierarchy: work, hierarchies: [work, skills] };

  const validate = (baseNodes: BaseNode[]) => {
    const { nodes } = resolveGraphEdges(baseNodes, metadata);
    return { nodes, issues: validateHierarchyStructure(nodes, metadata) };
  };

  it('tags each hierarchy edge with its hierarchy name', () => {
    const { nodes } = validate([
      makeNode('Ship', 'goal'),
      makeNode('Launch', 'project', { parent: '[[Ship]]' }),
      makeNode('Engineering', 'area'),
      makeNode('Testing', 'skill', { parent: '[[Engineering]]' }),
    ]);
    const edges = nodes.flatMap((n) => n.resolvedParents.map((r) => [n.title, r.hierarchy]));
    expect(edges).toEqual([
      ['Launch', 'work'],
      ['Testing', 'skills'],
    ]);
  });

  it("checks skip levels against each hierarchy's own setting", () => {
    const { issues } = validate([
      makeNode('Ship', 'goal'),
      makeNode('Write docs', 'task', { parent: '[[Ship]]' }),
      makeNode('Engineering', 'area'),
      makeNode('Mocking', 'technique', { parent: '[[Engineering]]' }),
    ]);
    expect(issues.map((v) => v.message)).toEqual([
      'Invalid parent: task "Write docs" cannot have goal "Ship" as parent',
    ]);
  });

  it('rejects a parent from another hierarchy', () => {
    const { issues } = validate([
      makeNode('Engineering', 'area'),
      makeNode('Launch', 'project', { parent: '[[Engineering]]' }),
    ]);
    expect(issues.map((v) => v.message)).toEqual([
      'Invalid parent: project "Launch" cannot have area "Engineering" as parent',
    ]);
  });

  it('rejects a parent whose type is outside every hierarchy', () => {
    const { issues } = validate([
      makeNode('Signal X', 'signal'),
      makeNode('Launch', 'project', { parent: '[[Signal X]]' }),
    ]);
    expect(issues.map((v) => v.message)).toEqual([
      'Invalid parent: project "Launch" cannot have signal "Signal X" as parent',
    ]);
  });
});
