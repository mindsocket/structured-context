import { beforeAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { readSpaceDirectory, readSpaceOnAPage } from '../../src/plugins/markdown/read-space';
import { resolveGraphEdges } from '../../src/read/resolve-graph-edges';
import { bundledSchemasDir, createValidator, loadMetadata } from '../../src/schema/schema';
import type { BaseNode, NodeId, SpaceNode, UnresolvedRef } from '../../src/types';
import { validateGraph } from '../../src/validate/validate-graph';
import { makePluginContext } from '../helpers/context';
import { makeLevel, withHierarchy } from '../test-helpers';

const DEFAULT_SCHEMA_PATH = join(bundledSchemasDir, 'strategy_general.json');
const VALID_DIR = join(import.meta.dir, '../fixtures/general/valid-ost');
const INVALID_DIR = join(import.meta.dir, '../fixtures/general/invalid-ost');
const VALID_PAGE = join(import.meta.dir, '../fixtures/general/on-a-page-valid.md');

const validateNode = createValidator(DEFAULT_SCHEMA_PATH);
const metadata = loadMetadata(DEFAULT_SCHEMA_PATH);

describe('Schema validation', () => {
  describe('valid-ost nodes (readSpaceDirectory)', () => {
    let nodes: SpaceNode[];
    let unresolvedRefs: UnresolvedRef[];

    beforeAll(async () => {
      const result = await readSpaceDirectory(makePluginContext(VALID_DIR));
      ({ nodes, unresolvedRefs } = resolveGraphEdges(result.nodes, metadata));
    });

    it('all 13 nodes pass schema validation', () => {
      expect(nodes).toHaveLength(13);
      for (const node of nodes) {
        expect(validateNode(node.schemaData)).toBe(true);
      }
    });

    it('has zero ref errors', () => {
      const issues = validateGraph(nodes, metadata, unresolvedRefs);
      expect(issues.filter((i) => i.kind === 'broken-link')).toHaveLength(0);
    });
  });

  describe('on-a-page-valid.md nodes (readSpaceOnAPage)', () => {
    let nodes: SpaceNode[];

    beforeAll(() => {
      ({ nodes } = resolveGraphEdges(
        readSpaceOnAPage(
          makePluginContext(VALID_PAGE, undefined, { embedded: { '*': { lists: true, yamlBlocks: true } } }),
        ).nodes,
        metadata,
      ));
    });

    it('all nodes pass schema validation', () => {
      expect(nodes.length).toBeGreaterThan(0);
      for (const node of nodes) {
        expect(validateNode(node.schemaData)).toBe(true);
      }
    });
  });

  describe('invalid-ost nodes (readSpaceDirectory)', () => {
    let nodes: SpaceNode[];
    let unresolvedRefs: UnresolvedRef[];

    beforeAll(async () => {
      const result = await readSpaceDirectory(makePluginContext(INVALID_DIR));
      ({ nodes, unresolvedRefs } = resolveGraphEdges(result.nodes, metadata));
    });

    it('missing-status.md fails schema validation (no status field)', () => {
      const node = nodes.find((n) => n.id === 'missing-status.md');
      expect(node).toBeDefined();
      expect(validateNode(node?.schemaData)).toBe(false);
    });

    it('vision-with-parent.md fails schema validation (vision forbids parent)', () => {
      const node = nodes.find((n) => n.id === 'vision-with-parent.md');
      expect(node).toBeDefined();
      expect(validateNode(node?.schemaData)).toBe(false);
    });

    it('dangling-parent.md passes schema validation (ref is a separate check)', () => {
      const node = nodes.find((n) => n.id === 'dangling-parent.md');
      expect(node).toBeDefined();
      expect(validateNode(node?.schemaData)).toBe(true);
    });

    it('detects dangling parent ref error for Nonexistent Node', () => {
      const issues = validateGraph(nodes, metadata, unresolvedRefs);
      expect(issues.some((e) => e.kind === 'broken-link' && e.ref === '[[Nonexistent Node]]')).toBe(true);
    });
  });

  describe('link-target parent resolution', () => {
    it('resolves anchor/section wikilinks to canonical parent titles', () => {
      const baseNodes: BaseNode[] = [
        {
          id: 'anchor_vision.md' as NodeId,
          title: 'anchor_vision',
          schemaData: { title: 'anchor_vision', type: 'vision', status: 'active' },
          linkTargets: ['anchor_vision'],
          type: 'vision',
        },
        {
          id: 'Our Mission' as NodeId,
          title: 'Our Mission',
          schemaData: {
            title: 'Our Mission',
            type: 'mission',
            status: 'identified',
            parent: '[[anchor_vision]]',
          },
          linkTargets: ['anchor_vision#Our Mission mission', 'anchor_vision#^mission'],
          type: 'mission',
        },
        {
          id: 'Another Goal' as NodeId,
          title: 'Another Goal',
          schemaData: {
            title: 'Another Goal',
            type: 'goal',
            status: 'identified',
            parent: '[[anchor_vision#^mission]]',
          },
          linkTargets: ['anchor_vision#Another Goal goal1', 'anchor_vision#^goal1'],
          type: 'goal',
        },
        {
          id: 'solution_page.md' as NodeId,
          title: 'solution_page',
          schemaData: {
            title: 'solution_page',
            type: 'solution',
            status: 'identified',
            parent: '[[anchor_vision#^goal1]]',
          },
          linkTargets: ['solution_page'],
          type: 'solution',
        },
      ];

      const { nodes: nodes1, unresolvedRefs: refs1 } = resolveGraphEdges(baseNodes, {
        ...withHierarchy([makeLevel('vision'), makeLevel('mission'), makeLevel('goal'), makeLevel('solution')]),
      });

      expect(nodes1.find((n) => n.id === 'Another Goal')?.schemaData.parent).toBe('[[anchor_vision#^mission]]');
      expect(nodes1.find((n) => n.id === 'Another Goal')?.resolvedParents[0]?.id as string).toBe('Our Mission');
      expect(nodes1.find((n) => n.id === 'solution_page.md')?.schemaData.parent).toBe('[[anchor_vision#^goal1]]');
      expect(nodes1.find((n) => n.id === 'solution_page.md')?.resolvedParents[0]?.id as string).toBe('Another Goal');

      const issues1 = validateGraph(nodes1, metadata, refs1);
      expect(issues1.filter((i) => i.kind === 'broken-link')).toHaveLength(0);
    });

    it('keeps unresolved parent links untouched when no link target matches', () => {
      const baseNodes: BaseNode[] = [
        {
          id: 'anchor_vision.md' as NodeId,
          title: 'anchor_vision',
          schemaData: { title: 'anchor_vision', type: 'vision', status: 'active' },
          linkTargets: ['anchor_vision'],
          type: 'vision',
        },
        {
          id: 'some-solution.md' as NodeId,
          title: 'some-solution',
          schemaData: {
            title: 'some-solution',
            type: 'solution',
            status: 'identified',
            parent: '[[anchor_vision#^noanchor]]',
          },
          linkTargets: ['some-solution'],
          type: 'solution',
        },
      ];

      const { nodes: nodes2, unresolvedRefs: refs2 } = resolveGraphEdges(baseNodes, {
        ...withHierarchy([makeLevel('vision'), makeLevel('mission'), makeLevel('goal'), makeLevel('solution')]),
      });

      const issues2 = validateGraph(nodes2, metadata, refs2);
      expect(issues2.filter((i) => i.kind === 'broken-link')).toHaveLength(1);
      expect(issues2.find((i) => i.kind === 'broken-link')?.ref).toBe('[[anchor_vision#^noanchor]]');
    });

    it('does not resolve bare embedded-node title links when no page exists', () => {
      const baseNodes: BaseNode[] = [
        {
          id: 'vision_page.md' as NodeId,
          title: 'vision_page',
          schemaData: { title: 'vision_page', type: 'vision', status: 'active' },
          linkTargets: ['vision_page'],
          type: 'vision',
        },
        {
          id: 'Embedded Goal' as NodeId,
          title: 'Embedded Goal',
          schemaData: {
            title: 'Embedded Goal',
            type: 'goal',
            status: 'identified',
            parent: '[[vision_page]]',
          },
          linkTargets: ['vision_page#Embedded Goal'],
          type: 'goal',
        },
        {
          id: 'solution_page.md' as NodeId,
          title: 'solution_page',
          schemaData: {
            title: 'solution_page',
            type: 'solution',
            status: 'identified',
            parent: '[[Embedded Goal]]',
          },
          linkTargets: ['solution_page'],
          type: 'solution',
        },
      ];

      const { nodes: nodes3, unresolvedRefs: refs3 } = resolveGraphEdges(baseNodes, {
        ...withHierarchy([makeLevel('vision'), makeLevel('mission'), makeLevel('goal'), makeLevel('solution')]),
      });

      expect(nodes3.find((n) => n.id === 'solution_page.md')?.resolvedParents).toHaveLength(0);
      const issues3 = validateGraph(nodes3, metadata, refs3);
      expect(issues3.filter((i) => i.kind === 'broken-link')).toHaveLength(1);
      expect(issues3.find((i) => i.kind === 'broken-link')?.ref).toBe('[[Embedded Goal]]');
    });
  });

  describe('schema shape assertions (inline data)', () => {
    it('accepts a valid vision node', () => {
      expect(validateNode({ title: 'My Vision', type: 'vision', status: 'active' })).toBe(true);
    });

    it('rejects vision with a parent field', () => {
      expect(
        validateNode({
          title: 'V',
          type: 'vision',
          status: 'active',
          parent: '[[Y]]',
        }),
      ).toBe(false);
    });

    it('rejects an unknown status enum value', () => {
      expect(validateNode({ title: 'G', type: 'goal', status: 'unknown-value' })).toBe(false);
    });

    it('rejects priority p5 (not in enum)', () => {
      expect(
        validateNode({
          title: 'G',
          type: 'goal',
          status: 'active',
          priority: 'p5',
        }),
      ).toBe(false);
    });

    it('rejects impact score greater than 5', () => {
      expect(
        validateNode({
          title: 'O',
          type: 'opportunity',
          status: 'active',
          impact: 6,
        }),
      ).toBe(false);
    });

    it('rejects parent that is not a wikilink', () => {
      expect(
        validateNode({
          title: 'M',
          type: 'mission',
          status: 'active',
          parent: 'Not A Wikilink',
        }),
      ).toBe(false);
    });

    it('accepts mission with filename#section wikilink as parent', () => {
      expect(
        validateNode({
          title: 'M',
          type: 'mission',
          status: 'active',
          parent: '[[vision_page#Our Mission]]',
        }),
      ).toBe(true);
    });

    it('accepts goal with anchor-based wikilink as parent', () => {
      expect(
        validateNode({
          title: 'G',
          type: 'goal',
          status: 'active',
          parent: '[[vision_page#^mission]]',
        }),
      ).toBe(true);
    });
  });

  describe('duplicate id detection', () => {
    it('gives same-named files in different directories distinct ids, so they are not duplicates', async () => {
      const { nodes } = resolveGraphEdges(
        (await readSpaceDirectory(makePluginContext(join(import.meta.dir, '../fixtures/general/duplicate-titles'))))
          .nodes,
        metadata,
      );
      const solutions = nodes.filter((n) => n.title === 'Same Title');
      expect(solutions).toHaveLength(2);
      expect(new Set(solutions.map((n) => n.id)).size).toBe(2);
    });

    it('gives duplicate headings on one page distinct ids', () => {
      const { nodes } = resolveGraphEdges(
        readSpaceOnAPage(makePluginContext(join(import.meta.dir, '../fixtures/general/duplicate-embedded.md'))).nodes,
        metadata,
      );
      const headings = nodes.filter((n) => n.title === 'Duplicate Heading');
      expect(headings).toHaveLength(2);
      expect(new Set(headings.map((n) => n.id)).size).toBe(2);
    });
  });
});
