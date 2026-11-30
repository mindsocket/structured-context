import { beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSpaceDirectory } from '../../../src/plugins/markdown/read-space';
import type { ParseResult } from '../../../src/plugins/util';
import { resolveGraphEdges } from '../../../src/read/resolve-graph-edges';
import { bundledSchemasDir, loadMetadata } from '../../../src/schema/schema';
import type { SpaceNode } from '../../../src/types';
import { makePluginContext } from '../../helpers/context';

const metadata = loadMetadata(join(bundledSchemasDir, 'strategy_general.json'));

const VALID_DIR = join(import.meta.dir, '../../fixtures/general/valid-ost');
const INVALID_DIR = join(import.meta.dir, '../../fixtures/general/invalid-ost');

describe('readSpaceDirectory', () => {
  describe('valid-ost directory', () => {
    let result: ParseResult;

    beforeAll(async () => {
      result = await readSpaceDirectory(makePluginContext(VALID_DIR));
    });

    it('returns 13 OST nodes (5 original + vision_page + 2 embedded + solution_page + anchor_vision + 2 embedded + links_opportunity)', () => {
      expect(result.nodes).toHaveLength(13);
    });

    it('injects title from filename for file-based nodes', () => {
      const vision = result.nodes.find((n) => n.id === 'Personal Vision.md');
      expect(vision?.schemaData.title).toBe('Personal Vision');
    });

    it('preserves body content on file-based nodes', () => {
      const vision = result.nodes.find((n) => n.id === 'Personal Vision.md');
      expect(vision?.content).toBe('Vision body content here.');
      expect(vision?.schemaData.content).toBe('Vision body content here.');
    });

    it('leaves content undefined when file has no body text', () => {
      const learn = result.nodes.find((n) => n.id === 'Learn TypeScript.md');
      expect(learn?.content).toBeUndefined();
      expect(learn?.schemaData.content).toBeUndefined();
    });

    it('attaches source location to file-based nodes', () => {
      const vision = result.nodes.find((n) => n.id === 'Personal Vision.md');
      expect(vision?.source).toEqual({ file: 'Personal Vision.md', line: 1 });
    });

    it('reports no-frontmatter.md as a warning with type no-type', () => {
      const issue = result.parseIssues.find((i) => i.source.file === 'no-frontmatter.md');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('warning');
      expect(issue?.type).toBe('no-type');
      expect(issue?.message).toBe('No front-matter or type specified');
    });

    it('reports meeting-notes.md as a warning with type no-type', () => {
      const issue = result.parseIssues.find((i) => i.source.file === 'meeting-notes.md');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('warning');
      expect(issue?.type).toBe('no-type');
    });

    it('skipped files do not appear in nodes', () => {
      expect(result.nodes.every((n) => n.id !== 'no-frontmatter.md')).toBe(true);
    });

    it('nonSpace files do not appear in nodes', () => {
      expect(result.nodes.every((n) => n.id !== 'meeting-notes.md')).toBe(true);
    });

    it('preserves numeric frontmatter fields on Technical Skills', () => {
      const ts = result.nodes.find((n) => n.id === 'Technical Skills.md');
      expect(ts?.schemaData.impact).toBe(4);
      expect(ts?.schemaData.feasibility).toBe(3);
      expect(ts?.schemaData.resources).toBe(2);
      expect(ts?.schemaData.priority).toBe('p3');
    });

    it('Community OST.md (ost_on_a_page) is excluded from nodes', () => {
      expect(result.nodes.every((n) => n.id !== 'Community OST.md')).toBe(true);
    });

    it('Community OST.md does not appear in parseIssues', () => {
      expect(result.parseIssues.some((i) => i.source.file === 'Community OST.md')).toBe(false);
    });
  });

  describe('embedded nodes in typed pages', () => {
    let resolvedNodes: SpaceNode[];

    beforeAll(async () => {
      const result = await readSpaceDirectory(makePluginContext(VALID_DIR));
      ({ nodes: resolvedNodes } = resolveGraphEdges(result.nodes, metadata));
    });

    it('includes vision_page.md as its own node with preamble body content', () => {
      const node = resolvedNodes.find((n) => n.id === 'vision_page.md');
      expect(node).toBeDefined();
      expect(node?.schemaData.type).toBe('vision');
      expect(node?.schemaData.title).toBe('vision_page');
      expect(node?.content).toBe('The vision body content.');
      expect(node?.schemaData.content).toBe('The vision body content.');
    });

    it('extracts embedded mission with plain title and body content', () => {
      const node = resolvedNodes.find((n) => n.title === 'Embedded Mission');
      expect(node).toBeDefined();
      expect(node?.schemaData.type).toBe('mission');
      expect(node?.schemaData.title).toBe('Embedded Mission');
      expect(node?.content).toBe('The mission body content.');
      expect(node?.schemaData.content).toBe('The mission body content.');
    });

    it('embedded mission parent points to the containing page', () => {
      const node = resolvedNodes.find((n) => n.title === 'Embedded Mission');
      expect(node?.schemaData.parent).toBe('[[vision_page]]');
      expect(node?.resolvedParents[0]?.id as string).toBe('vision_page.md');
    });

    it('stores navigation targets for embedded mission', () => {
      const node = resolvedNodes.find((n) => n.title === 'Embedded Mission');
      expect(node?.linkTargets).toContain('vision_page#^embmission');
      expect(node?.linkTargets).toContain('vision_page#[type mission] Embedded Mission embmission');
    });

    it('extracts nested embedded goal with plain title and body content', () => {
      const node = resolvedNodes.find((n) => n.title === 'Embedded Goal');
      expect(node).toBeDefined();
      expect(node?.schemaData.type).toBe('goal');
      expect(node?.content).toBe('The goal body content.');
      expect(node?.schemaData.content).toBe('The goal body content.');
    });

    it('embedded goal parent is stored as an implied section target and resolved to title', () => {
      const node = resolvedNodes.find((n) => n.title === 'Embedded Goal');
      expect(node?.schemaData.parent).toBe('[[vision_page#[type mission] Embedded Mission embmission]]');
      expect(node?.resolvedParents[0]?.id as string).toBe('vision_page.md#Embedded Mission');
    });

    it('solution_page.md keeps source parent link and resolves to embedded goal title', () => {
      const node = resolvedNodes.find((n) => n.id === 'solution_page.md');
      expect(node?.schemaData.parent).toBe('[[vision_page#^embgoal]]');
      expect(node?.resolvedParents[0]?.id as string).toBe('vision_page.md#Embedded Goal');
    });

    it('attaches containing file and line/column source location to embedded nodes', () => {
      const mission = resolvedNodes.find((n) => n.title === 'Embedded Mission');
      const goal = resolvedNodes.find((n) => n.title === 'Embedded Goal');
      expect(mission?.source).toEqual({ file: 'vision_page.md', line: 9, column: 1 });
      expect(goal?.source).toEqual({ file: 'vision_page.md', line: 14, column: 1 });
    });
  });

  describe('anchor-implied type inference', () => {
    let resolvedNodes: SpaceNode[];

    beforeAll(async () => {
      const result = await readSpaceDirectory(makePluginContext(VALID_DIR));
      ({ nodes: resolvedNodes } = resolveGraphEdges(result.nodes, metadata));
    });

    it('infers type "mission" from ^mission anchor', () => {
      const node = resolvedNodes.find((n) => n.title === 'Our Mission');
      expect(node?.schemaData.type).toBe('mission');
      expect(node?.schemaData.title).toBe('Our Mission');
    });

    it('infers type "goal" from ^goal1 anchor', () => {
      const node = resolvedNodes.find((n) => n.title === 'Another Goal');
      expect(node?.schemaData.type).toBe('goal');
      expect(node?.schemaData.title).toBe('Another Goal');
    });

    it('stores both section and anchor navigation targets when heading has a block anchor', () => {
      const mission = resolvedNodes.find((n) => n.title === 'Our Mission');
      const goal = resolvedNodes.find((n) => n.title === 'Another Goal');
      expect(mission?.linkTargets).toContain('anchor_vision#^mission');
      expect(mission?.linkTargets).toContain('anchor_vision#Our Mission mission');
      expect(goal?.linkTargets).toContain('anchor_vision#^goal1');
      expect(goal?.linkTargets).toContain('anchor_vision#Another Goal goal1');
    });

    it('does not include untyped preamble heading as a node', () => {
      expect(resolvedNodes.map((n) => n.title)).not.toContain('Preamble (ignored)');
    });

    it('resolves section/anchor parent links to canonical parent titles without mutating source links', () => {
      const goal = resolvedNodes.find((n) => n.title === 'Embedded Goal');
      const solutionPage = resolvedNodes.find((n) => n.id === 'solution_page.md');
      expect(goal?.schemaData.parent).toBe('[[vision_page#[type mission] Embedded Mission embmission]]');
      expect(goal?.resolvedParents[0]?.id as string).toBe('vision_page.md#Embedded Mission');
      expect(solutionPage?.schemaData.parent).toBe('[[vision_page#^embgoal]]');
      expect(solutionPage?.resolvedParents[0]?.id as string).toBe('vision_page.md#Embedded Goal');
    });
  });

  describe('invalid-ost directory', () => {
    it('returns all 3 nodes regardless of schema validity', async () => {
      const result = await readSpaceDirectory(makePluginContext(INVALID_DIR));
      expect(result.nodes).toHaveLength(3);
    });
  });

  describe('YAML parse errors', () => {
    it('reports bad-yaml.md as an error parse issue instead of crashing', async () => {
      const result = await readSpaceDirectory(makePluginContext(INVALID_DIR));
      const issue = result.parseIssues.find((i) => i.source.file === 'bad-yaml.md');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('error');
      expect(issue?.type).toBe('parse');
      expect(issue?.message).toBeTruthy();
      expect(issue?.source.line).toBe(2);
      expect(issue?.source.column).toBe(8);
    });

    it('continues parsing other files after a YAML error', async () => {
      const result = await readSpaceDirectory(makePluginContext(INVALID_DIR));
      expect(result.nodes).toHaveLength(3);
    });
  });
});

describe('horizontal rules', () => {
  it('treats horizontal rules as content and keeps parsing headings below them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sctx-hr-'));
    try {
      writeFileSync(
        join(dir, 'Goal.md'),
        '---\ntype: goal\nstatus: active\n---\nBody\n\n---\n\n## Notes\n\n## A [type:: opportunity]\n\n## B [type:: opportunity]\n',
      );
      const { nodes, parseIssues } = await readSpaceDirectory(makePluginContext(dir));
      expect(parseIssues).toEqual([]);
      const goal = nodes.find((n) => n.id === 'Goal.md');
      expect(goal?.content).toContain('---');
      expect(goal?.content).toContain('## Notes');
      expect(nodes.filter((n) => n.type === 'opportunity').map((n) => n.title)).toEqual(['A', 'B']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
