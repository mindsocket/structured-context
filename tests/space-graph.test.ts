import { describe, expect, it } from 'bun:test';
import { buildSpaceGraph } from '../src/space-graph';
import type { NodeId, SpaceNode } from '../src/types';
import { makeHierarchy, makeLevel, makeParentRef } from './test-helpers';

const levels = [makeLevel('goal'), makeLevel('opportunity'), makeLevel('solution')];

function makeNode(title: string, type: string): SpaceNode {
  return {
    id: title as NodeId,
    title,
    type,
    schemaData: { title, type },
    linkTargets: [title],
    resolvedType: type,
    resolvedParents: [],
    resolvedLinks: [],
  };
}

describe('buildSpaceGraph', () => {
  describe('nodes map', () => {
    it('builds a map of all nodes keyed by title', () => {
      const goal = makeNode('My Goal', 'goal');
      const graph = buildSpaceGraph([goal], makeHierarchy(levels));
      expect(graph.nodes.get('My Goal' as NodeId)).toBe(goal);
      expect(graph.nodes.size).toBe(1);
    });

    it('preserves insertion order', () => {
      const goal = makeNode('My Goal', 'goal');
      const opp = makeNode('An Opportunity', 'opportunity');
      const graph = buildSpaceGraph([goal, opp], makeHierarchy(levels));
      expect([...graph.nodes.keys()] as string[]).toEqual(['My Goal', 'An Opportunity']);
    });
  });

  describe('classification', () => {
    it('classifies root-type nodes with no parents as hierarchyRoot', () => {
      const goal = makeNode('My Goal', 'goal');
      const graph = buildSpaceGraph([goal], makeHierarchy(levels));
      expect(graph.hierarchyRoots).toContain(goal);
    });

    it('classifies non-root hierarchy nodes with no parents as orphan', () => {
      const opp = makeNode('Orphaned Opp', 'opportunity');
      const graph = buildSpaceGraph([opp], makeHierarchy(levels));
      expect(graph.orphans).toContain(opp);
    });

    it('classifies non-root hierarchy nodes with valid parents as hierarchyChild', () => {
      const goal = makeNode('My Goal', 'goal');
      const opp = makeNode('An Opportunity', 'opportunity');
      opp.resolvedParents = [makeParentRef('My Goal')];
      const graph = buildSpaceGraph([goal, opp], makeHierarchy(levels));
      expect(graph.hierarchyChildren.get('My Goal' as NodeId)).toContain(opp);
    });

    it('classifies nodes with dangling hierarchy parents as orphan', () => {
      const opp = makeNode('Orphaned Opp', 'opportunity');
      opp.resolvedParents = [makeParentRef('Missing Goal')];
      const graph = buildSpaceGraph([opp], makeHierarchy(levels));
      expect(graph.orphans).toContain(opp);
    });

    it('classifies nodes not in hierarchy levels as nonHierarchy', () => {
      const dashboard = makeNode('My Dashboard', 'dashboard');
      const graph = buildSpaceGraph([dashboard], makeHierarchy(levels));
      expect(graph.nonHierarchy).toContain(dashboard);
    });

    it('handles empty node list', () => {
      const graph = buildSpaceGraph([], makeHierarchy(levels));
      expect(graph.hierarchyRoots).toHaveLength(0);
      expect(graph.orphans).toHaveLength(0);
      expect(graph.nonHierarchy).toHaveLength(0);
      expect(graph.nodes.size).toBe(0);
    });
  });

  describe('hierarchyChildren', () => {
    it('maps parent to hierarchy children only', () => {
      const goal = makeNode('My Goal', 'goal');
      const opp = makeNode('An Opportunity', 'opportunity');
      opp.resolvedParents = [makeParentRef('My Goal', { kind: 'hierarchy' })];
      const graph = buildSpaceGraph([goal, opp], makeHierarchy(levels));
      expect(graph.hierarchyChildren.get('My Goal' as NodeId)).toContain(opp);
    });

    it('excludes relationship edges from hierarchyChildren', () => {
      const goal = makeNode('My Goal', 'goal');
      const opp = makeNode('An Opportunity', 'opportunity');
      opp.resolvedParents = [makeParentRef('My Goal', { kind: 'relationship' })];
      const graph = buildSpaceGraph([goal, opp], makeHierarchy(levels));
      expect(graph.hierarchyChildren.get('My Goal' as NodeId)).toHaveLength(0);
    });

    it('initialises empty array for leaf nodes', () => {
      const leaf = makeNode('Leaf', 'solution');
      const graph = buildSpaceGraph([leaf], makeHierarchy(levels));
      expect(graph.hierarchyChildren.get('Leaf' as NodeId)).toEqual([]);
    });
  });

  describe('children (all edges)', () => {
    it('includes both hierarchy and relationship children', () => {
      const goal = makeNode('My Goal', 'goal');
      const opp = makeNode('An Opportunity', 'opportunity');
      const assumption = makeNode('An Assumption', 'assumption');
      opp.resolvedParents = [makeParentRef('My Goal', { kind: 'hierarchy' })];
      assumption.resolvedParents = [makeParentRef('My Goal', { kind: 'relationship', field: 'assumptions' })];
      const graph = buildSpaceGraph([goal, opp, assumption], makeHierarchy(levels));
      const children = graph.children.get('My Goal' as NodeId) ?? [];
      expect(children).toContain(opp);
      expect(children).toContain(assumption);
    });

    it('populates children map for parents not in the node set', () => {
      const opp = makeNode('An Opportunity', 'opportunity');
      opp.resolvedParents = [makeParentRef('Missing Goal')];
      const graph = buildSpaceGraph([opp], makeHierarchy(levels));
      expect(graph.children.get('Missing Goal' as NodeId)).toContain(opp);
    });
  });

  describe('parentEdges and childEdges', () => {
    it('indexes each resolvedParents entry as a typed edge in both directions', () => {
      const goal = makeNode('My Goal', 'goal');
      const opp = makeNode('An Opportunity', 'opportunity');
      opp.resolvedParents = [
        makeParentRef('My Goal'),
        makeParentRef('My Goal', { kind: 'relationship', field: 'related' }),
      ];
      const graph = buildSpaceGraph([goal, opp], makeHierarchy(levels));

      const edges = graph.parentEdges.get('An Opportunity' as NodeId);
      expect(edges as unknown).toEqual([
        {
          parent: 'My Goal',
          child: 'An Opportunity',
          field: 'parent',
          kind: 'hierarchy',
          hierarchy: 'main',
          selfRef: false,
          fieldOn: 'child',
        },
        {
          parent: 'My Goal',
          child: 'An Opportunity',
          field: 'related',
          kind: 'relationship',
          selfRef: false,
          fieldOn: 'child',
        },
      ]);
      expect(graph.childEdges.get('My Goal' as NodeId)).toEqual(edges!);
      expect(graph.parentEdges.get('My Goal' as NodeId)).toEqual([]);
      expect(graph.childEdges.get('An Opportunity' as NodeId)).toEqual([]);
    });

    it('keeps edges to parents not in the node set', () => {
      const opp = makeNode('An Opportunity', 'opportunity');
      opp.resolvedParents = [makeParentRef('Missing Goal')];
      const graph = buildSpaceGraph([opp], makeHierarchy(levels));
      expect(graph.parentEdges.get('An Opportunity' as NodeId)?.[0]?.parent).toBe('Missing Goal' as NodeId);
      expect(graph.childEdges.get('Missing Goal' as NodeId)?.[0]?.child).toBe('An Opportunity' as NodeId);
    });
  });

  describe('hierarchyIds', () => {
    it('includes hierarchy roots and their descendants', () => {
      const goal = makeNode('My Goal', 'goal');
      const opp = makeNode('An Opportunity', 'opportunity');
      opp.resolvedParents = [makeParentRef('My Goal')];
      const graph = buildSpaceGraph([goal, opp], makeHierarchy(levels));
      expect(graph.hierarchyIds.has('My Goal' as NodeId)).toBe(true);
      expect(graph.hierarchyIds.has('An Opportunity' as NodeId)).toBe(true);
    });

    it('includes orphans', () => {
      const opp = makeNode('Orphaned Opp', 'opportunity');
      const graph = buildSpaceGraph([opp], makeHierarchy(levels));
      expect(graph.hierarchyIds.has('Orphaned Opp' as NodeId)).toBe(true);
    });

    it('excludes non-hierarchy nodes', () => {
      const dashboard = makeNode('My Dashboard', 'dashboard');
      const graph = buildSpaceGraph([dashboard], makeHierarchy(levels));
      expect(graph.hierarchyIds.has('My Dashboard' as NodeId)).toBe(false);
    });
  });

  describe('hierarchy', () => {
    it('stores the hierarchy used to build the graph', () => {
      const hierarchy = makeHierarchy(levels);
      const graph = buildSpaceGraph([], hierarchy);
      expect(graph.hierarchy).toBe(hierarchy);
    });
  });

  describe('sibling ordering via reserved order field', () => {
    const withOrder = (title: string, type: string, order?: unknown) => {
      const node = makeNode(title, type);
      if (order !== undefined) (node.schemaData as Record<string, unknown>).order = order;
      return node;
    };

    it('sorts children, childEdges, and roots ascending by numeric order with unordered and non-numeric nodes at the end', () => {
      const rootB = withOrder('Goal B', 'goal', 2);
      const rootUnordered = withOrder('Goal U', 'goal');
      const rootA = withOrder('Goal A', 'goal', 1);

      const childUnordered = withOrder('Opp Unordered', 'opportunity');
      const childThird = withOrder('Opp 3', 'opportunity', 30);
      const childNonNumeric = withOrder('Opp Str', 'opportunity', '1');
      const childFirst = withOrder('Opp 1', 'opportunity', 1);
      const childSecond = withOrder('Opp 2', 'opportunity', 2);
      for (const c of [childUnordered, childThird, childNonNumeric, childFirst, childSecond]) {
        c.resolvedParents = [makeParentRef('Goal A')];
      }

      const graph = buildSpaceGraph(
        [rootB, rootUnordered, rootA, childUnordered, childThird, childNonNumeric, childFirst, childSecond],
        makeHierarchy(levels),
      );

      expect(graph.hierarchyRoots.map((n) => n.title)).toEqual(['Goal A', 'Goal B', 'Goal U']);
      expect(graph.hierarchyChildren.get('Goal A' as NodeId)?.map((n) => n.title)).toEqual([
        'Opp 1',
        'Opp 2',
        'Opp 3',
        'Opp Unordered',
        'Opp Str',
      ]);
      expect(graph.children.get('Goal A' as NodeId)?.map((n) => n.title)).toEqual([
        'Opp 1',
        'Opp 2',
        'Opp 3',
        'Opp Unordered',
        'Opp Str',
      ]);
      expect(graph.childEdges.get('Goal A' as NodeId)?.map((e) => String(e.child))).toEqual([
        'Opp 1',
        'Opp 2',
        'Opp 3',
        'Opp Unordered',
        'Opp Str',
      ]);
      // graph.nodes preserves insertion order
      expect([...graph.nodes.keys()].slice(0, 3).map(String)).toEqual(['Goal B', 'Goal U', 'Goal A']);
    });

    it('applies a node’s single order value under each of its parents and preserves tie order', () => {
      const goal1 = withOrder('Goal 1', 'goal', 1);
      const goal2 = withOrder('Goal 2', 'goal', 2);
      const shared = withOrder('Shared', 'opportunity', 1);
      const other1 = withOrder('Other 1', 'opportunity', 5);
      const other2 = withOrder('Other 2', 'opportunity', 1);
      shared.resolvedParents = [makeParentRef('Goal 1'), makeParentRef('Goal 2')];
      other1.resolvedParents = [makeParentRef('Goal 1')];
      other2.resolvedParents = [makeParentRef('Goal 2')];

      const graph = buildSpaceGraph([goal1, goal2, other1, other2, shared], makeHierarchy(levels));

      expect(graph.hierarchyChildren.get('Goal 1' as NodeId)?.map((n) => n.title)).toEqual(['Shared', 'Other 1']);
      expect(graph.hierarchyChildren.get('Goal 2' as NodeId)?.map((n) => n.title)).toEqual(['Other 2', 'Shared']);
    });
  });
});
