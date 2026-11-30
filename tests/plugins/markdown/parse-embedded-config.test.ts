import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractEmbeddedNodes } from '../../../src/plugins/markdown/parse-embedded';
import { readSpaceDirectory } from '../../../src/plugins/markdown/read-space';
import { bundledSchemasDir } from '../../../src/schema/schema';
import { makePluginContext } from '../../helpers/context';
import { makeLevel, withHierarchy } from '../../test-helpers';

const DOC_METADATA = withHierarchy([makeLevel('document'), makeLevel('section', { selfRef: true })]);
const KNOWLEDGE_WIKI_SCHEMA = join(bundledSchemasDir, 'knowledge_wiki.json');

describe('extractEmbeddedNodes - embedded config', () => {
  it('extracts plain headings within minDepth..maxDepth directly without grouping', () => {
    const body = `# Document Title

Intro paragraph.

## Section

- Bullet one
- Bullet two

### Subsection

Details under subsection.

#### Minor heading

Stays inside subsection content.
`;
    const { nodes, preambleContent } = extractEmbeddedNodes(body, {
      page: { id: 'guide.md', targets: ['guide'] },
      pageType: 'document',
      metadata: DOC_METADATA,
      embedded: {
        '*': {
          headings: { type: 'section', minDepth: 2, maxDepth: 3 },
          lists: false,
          tables: false,
        },
      },
    });

    expect(preambleContent).toBe('# Document Title\n\nIntro paragraph.');
    expect(nodes.map((n) => ({ title: n.title, type: n.type, parent: n.schemaData.parent }))).toEqual([
      { title: 'Section', type: 'section', parent: '[[guide]]' },
      { title: 'Subsection', type: 'section', parent: '[[guide#Section]]' },
    ]);
    // Heading titled "Section" matches the schema type name, yet lists stay in its content rather than hijacking it.
    expect(nodes[0]?.content).toBe('- Bullet one\n- Bullet two');
    expect(nodes[1]?.content).toBe(
      'Details under subsection.\n\n#### Minor heading\n\nStays inside subsection content.',
    );
  });

  it('scopes embedded specs by enclosing node type and merges specific types over "*"', () => {
    const body = `- [type:: note] Ignored on document

## Overview

### Subheading stays prose

- [type:: note] Extracted inside section
`;
    const { nodes, preambleContent } = extractEmbeddedNodes(body, {
      page: { id: 'guide.md', targets: ['guide'] },
      pageType: 'document',
      metadata: DOC_METADATA,
      embedded: {
        '*': { lists: false, tables: false },
        document: { headings: { type: 'section', minDepth: 2 } },
        section: { lists: true },
      },
    });

    expect(preambleContent).toBe('- [type:: note] Ignored on document');
    expect(nodes.map((n) => ({ title: n.title, type: n.type, parent: n.schemaData.parent }))).toEqual([
      { title: 'Overview', type: 'section', parent: '[[guide]]' },
      { title: 'Extracted inside section', type: 'note', parent: '[[guide#Overview]]' },
    ]);
    expect(nodes[0]?.content).toBe('### Subheading stays prose');
  });

  it('lets a specific type opt out of wildcard heading extraction with headings: false', () => {
    const body = `## First\n\n### Nested stays prose\n`;
    const { nodes } = extractEmbeddedNodes(body, {
      page: { id: 'guide.md', targets: ['guide'] },
      pageType: 'document',
      metadata: DOC_METADATA,
      embedded: {
        '*': { headings: { type: 'section', minDepth: 2 } },
        section: { headings: false },
      },
    });

    expect(nodes.map((n) => n.title)).toEqual(['First']);
    expect(nodes[0]?.content).toBe('### Nested stays prose');
  });

  it('keeps lists, tables, and yaml blocks as content by default (with their links)', () => {
    const body = `## Overview

- [type:: section] Looks like a typed bullet with [a link](other.md)

| Section | Notes |
| --- | --- |
| Row one | See [ref](ref.md) |

\`\`\`yaml
published_date: 2026-03-31
\`\`\`
`;
    const { nodes } = extractEmbeddedNodes(body, {
      page: { id: 'doc.md', targets: ['doc'] },
      pageType: 'document',
      metadata: DOC_METADATA,
      embedded: {
        document: { headings: { type: 'section', minDepth: 2 } },
      },
    });

    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.title).toBe('Overview');
    expect(nodes[0]?.content).toContain('- [type:: section] Looks like a typed bullet');
    expect(nodes[0]?.content).toContain('| Row one | See [ref](ref.md) |');
    expect(nodes[0]?.content).toContain('published_date: 2026-03-31');
    expect(nodes[0]?.schemaData.published_date).toBeUndefined();
    expect(nodes[0]?.contentLinks?.map((l) => l.target)).toEqual(['other.md', 'ref.md']);
  });

  it('does not read fields inside inline code spans', () => {
    const body = `## Overview

Mention \`[status:: active]\` in prose.
`;
    const { nodes } = extractEmbeddedNodes(body, {
      page: { id: 'doc.md', targets: ['doc'] },
      pageType: 'document',
      metadata: DOC_METADATA,
      embedded: { '*': { headings: { type: 'section', minDepth: 2 } } },
    });

    expect(nodes[0]?.schemaData.status).toBeUndefined();
  });

  it('merges yaml blocks into fields when yamlBlocks is opted in', () => {
    const body = `## Overview

\`\`\`yaml
published_date: 2026-03-31
\`\`\`
`;
    const { nodes } = extractEmbeddedNodes(body, {
      page: { id: 'doc.md', targets: ['doc'] },
      pageType: 'document',
      metadata: DOC_METADATA,
      embedded: { '*': { headings: { type: 'section', minDepth: 2 }, yamlBlocks: true } },
    });

    expect(nodes[0]?.schemaData.published_date).toBe('2026-03-31');
    expect(nodes[0]?.content).toBeUndefined();
  });

  it('allows explicit [type:: x] to override embedded headings type', () => {
    const body = `## Regular\n\n## Special [type:: note]\n`;
    const { nodes } = extractEmbeddedNodes(body, {
      page: { id: 'doc.md', targets: ['doc'] },
      pageType: 'document',
      metadata: DOC_METADATA,
      embedded: { document: { headings: { type: 'section', minDepth: 2 } } },
    });

    expect(nodes.map((n) => ({ title: n.title, type: n.type }))).toEqual([
      { title: 'Regular', type: 'section' },
      { title: 'Special', type: 'note' },
    ]);
  });

  it('does not inject a default status on embedded heading, list, or table nodes', () => {
    const body = `## Alpha [type:: section]

- [type:: section] Beta

| section |
| --- |
| Gamma |
`;
    const { nodes } = extractEmbeddedNodes(body, {
      page: { id: 'doc.md', targets: ['doc'] },
      pageType: 'document',
      metadata: DOC_METADATA,
      embedded: { '*': { lists: true, tables: true } },
    });
    expect(nodes.map((n) => n.title)).toEqual(['Alpha', 'Beta', 'Gamma']);
    for (const node of nodes) {
      expect(node.schemaData.status).toBeUndefined();
    }
  });

  it('rejects minDepth > maxDepth', () => {
    expect(() =>
      extractEmbeddedNodes('## A\n', {
        page: { id: 'doc.md', targets: ['doc'] },
        pageType: 'document',
        metadata: DOC_METADATA,
        embedded: { document: { headings: { type: 'section', minDepth: 4, maxDepth: 2 } } },
      }),
    ).toThrow(/minDepth/);
  });

  it('rejects unknown or aliased enclosing/target types in readSpaceDirectory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sctx-emb-'));
    try {
      writeFileSync(join(dir, 'a.md'), '# Hello\n');
      const badTarget = makePluginContext(dir, KNOWLEDGE_WIKI_SCHEMA, {
        typeInference: { folderMap: { '.': 'note' } },
        embedded: { note: { headings: { type: 'nonexistent', minDepth: 2 } } },
      });
      await expect(readSpaceDirectory(badTarget)).rejects.toThrow(/nonexistent/);

      const aliasKey = makePluginContext(dir, KNOWLEDGE_WIKI_SCHEMA, {
        typeInference: { folderMap: { '.': 'note' } },
        embedded: { study: { lists: false } },
      });
      await expect(readSpaceDirectory(aliasKey)).rejects.toThrow(/study/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
