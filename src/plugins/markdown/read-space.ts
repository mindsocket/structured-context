import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import fg from 'fast-glob';
import matter from 'gray-matter';
import type { BaseNode } from '../../api';
import { extractSchemaTypeNames } from '../../schema/schema';
import type { NodeId, ParseIssue } from '../../types';
import type { ParseResult, PluginContext } from '../util';
import type { MarkdownPluginConfig } from '.';
import { extractLinksFromAstNode, extractLinksFromFrontmatter, getEdgeFieldNames } from './extract-content-links';
import { extractEmbeddedNodes, ON_A_PAGE_TYPES } from './parse-embedded';
import { parseMarkdown } from './parse-markdown';
import {
  applyFieldMap,
  coerceNumericFields,
  defaultPageTitle,
  extractYamlFieldSources,
  inferTypeFromPath,
  MATTER_OPTIONS,
  pathLinkTargets,
} from './util';

type ReadSpaceDirectoryOptions = {
  includeOnAPageFiles?: boolean;
  /** When set, parse only these space-relative files and mark the result as partial. */
  files?: string[];
};

export function readSpaceOnAPage(context: PluginContext): ParseResult {
  const {
    space,
    resolvedSchemaPath,
    schema: { metadata },
  } = context;
  const filePath = resolve(space.path);
  const raw = readFileSync(filePath, 'utf-8');
  const { data: frontmatter, content: body } = matter(raw, MATTER_OPTIONS);

  const pageType = frontmatter.type as string | undefined;
  if (pageType !== undefined && !ON_A_PAGE_TYPES.includes(pageType)) {
    throw new Error(
      `Expected a space_on_a_page file but got type "${pageType}" in ${filePath}. ` +
        `Use a directory path to validate a space containing typed node files.`,
    );
  }

  const hierarchyLevels = metadata.hierarchy?.levels;
  if (!hierarchyLevels || hierarchyLevels.length === 0) {
    throw new Error(
      `Schema at ${resolvedSchemaPath} must define "$metadata.hierarchy.levels" to read a space_on_a_page file.`,
    );
  }

  const fmMatch = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  const lineOffset = fmMatch ? (fmMatch[0].match(/\n/g) || []).length : 0;
  const fileName = basename(filePath);

  const mdCfg = context.pluginConfig as MarkdownPluginConfig;
  const { nodes, preambleNodeCount } = extractEmbeddedNodes(body, {
    page: { id: fileName, targets: pathLinkTargets(fileName) },
    pageType: 'space_on_a_page',
    metadata,
    file: fileName,
    lineOffset,
    embedded: mdCfg.embedded,
  });

  coerceNumericFields(nodes, context);
  return { nodes, parseIssues: [], diagnostics: { kind: 'page', preambleNodeCount } };
}

export async function readSpaceDirectory(
  context: PluginContext,
  options?: ReadSpaceDirectoryOptions,
): Promise<ParseResult> {
  const {
    space,
    schema: { metadata },
  } = context;
  const directory = resolve(space.path);
  const mdCfg = context.pluginConfig as MarkdownPluginConfig;

  const fieldMap = mdCfg.fieldMap;

  const templateDir = mdCfg.templateDir;
  const absoluteTemplateDir = templateDir ? resolve(templateDir) : undefined;

  const typeInferenceCfg = mdCfg.typeInference;
  const knownTypes =
    typeInferenceCfg?.mode !== 'off' || mdCfg.embedded
      ? extractSchemaTypeNames(context.schema, context.schemaRefRegistry)
      : undefined;

  if (mdCfg.embedded) {
    for (const [key, spec] of Object.entries(mdCfg.embedded)) {
      if (key !== '*' && knownTypes && !knownTypes.has(key)) {
        throw new Error(`plugins.markdown.embedded: "${key}" is not a known schema type`);
      }
      if (spec.headings && typeof spec.headings === 'object') {
        const { type: headingType, minDepth, maxDepth } = spec.headings;
        if (minDepth !== undefined && maxDepth !== undefined && minDepth > maxDepth) {
          throw new Error(
            `plugins.markdown.embedded.${key}.headings: minDepth (${minDepth}) cannot exceed maxDepth (${maxDepth})`,
          );
        }
        if (knownTypes && !knownTypes.has(headingType)) {
          throw new Error(
            `plugins.markdown.embedded.${key}.headings.type: "${headingType}" is not a known schema type`,
          );
        }
      }
    }
  }

  const edgeFields = getEdgeFieldNames(metadata);

  const isPartial = options?.files !== undefined;
  const files = isPartial
    ? [...new Set(options.files!.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '')))].filter((file) => {
        if (!file.endsWith('.md')) return false;
        const abs = resolve(directory, file);
        const rel = relative(directory, abs);
        if (rel.startsWith('..') || isAbsolute(rel)) return false;
        if (rel.split(/[\\/]/).some((segment) => segment.startsWith('.'))) return false;
        return existsSync(abs) && statSync(abs).isFile();
      })
    : await fg('**/*.md', { cwd: directory, followSymbolicLinks: true });
  const nodes: BaseNode[] = [];
  const parseIssues: ParseIssue[] = [];
  const excludedPages: NonNullable<ParseResult['excludedPages']> = [];
  const fieldSources: NonNullable<ParseResult['fieldSources']> = {};
  const exclude = (file: string) => excludedPages.push({ source: { file }, linkTargets: pathLinkTargets(file) });

  for (const file of files) {
    const absoluteFilePath = resolve(directory, file);

    if (absoluteTemplateDir && absoluteFilePath.startsWith(absoluteTemplateDir)) {
      continue;
    }

    const content = readFileSync(join(directory, file), 'utf-8');

    let parsed: ReturnType<typeof matter>;
    try {
      parsed = matter(content, MATTER_OPTIONS);
    } catch (err) {
      const yamlErr = err as { mark?: { line: number; column: number } };
      const line = yamlErr.mark ? yamlErr.mark.line + 1 : undefined;
      const column = yamlErr.mark ? yamlErr.mark.column + 1 : undefined;
      parseIssues.push({
        source: { file, ...(line !== undefined ? { line } : {}), ...(column !== undefined ? { column } : {}) },
        severity: 'error',
        type: 'parse',
        message: err instanceof Error ? err.message : String(err),
      });
      exclude(file);
      continue;
    }

    const hasFrontmatter = Boolean(parsed.data && Object.keys(parsed.data).length > 0);
    const data = hasFrontmatter ? applyFieldMap(parsed.data, fieldMap) : {};

    if (!data.type && typeInferenceCfg && knownTypes) {
      data.type = inferTypeFromPath(file, typeInferenceCfg, knownTypes, context.schema.metadata.typeAliases);
    }

    if (!data.type) {
      parseIssues.push({
        source: { file, line: 1 },
        severity: 'warning',
        type: 'no-type',
        ...(!hasFrontmatter ? { message: 'No front-matter or type specified' } : {}),
      });
      exclude(file);
      continue;
    }

    if (ON_A_PAGE_TYPES.includes(data.type as string) && !options?.includeOnAPageFiles) {
      exclude(file);
      continue;
    }

    const pageType = data.type as string;
    // A non-string title (e.g. `title: 42`) isn't a usable name or link target; schema validation reports it.
    const explicitTitle = typeof data.title === 'string' ? data.title : undefined;
    const title = explicitTitle ?? defaultPageTitle(file, mdCfg.folderIndex);
    const pathTargets = pathLinkTargets(file);
    const fmMatch = content.match(/^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    const lineOffset = fmMatch ? (fmMatch[0].match(/\n/g) || []).length : 0;
    const nodeFieldSources = hasFrontmatter && fmMatch ? extractYamlFieldSources(fmMatch[1]!, 2, fieldMap) : undefined;
    if (nodeFieldSources && Object.keys(nodeFieldSources).length > 0) {
      fieldSources[file] = nodeFieldSources;
    }
    // The page's links come from the whole body; embedded nodes take theirs from their own blocks of the same tree.
    const tree = parseMarkdown(parsed.content);

    const pageNode: BaseNode = {
      id: file as NodeId,
      title,
      schemaData: { title, ...data },
      // A title derived from a folder index is display only, never a link target.
      linkTargets: [...new Set([...(explicitTitle !== undefined ? [explicitTitle] : []), ...pathTargets])],
      type: pageType,
      source: { file, line: 1 },
      ...(data.content !== undefined ? { content: data.content as string } : {}),
      contentLinks: [...extractLinksFromFrontmatter(data, edgeFields), ...extractLinksFromAstNode(tree)],
    };

    if (!ON_A_PAGE_TYPES.includes(pageType)) {
      const {
        nodes: embedded,
        preambleContent,
        preambleFields,
      } = extractEmbeddedNodes(parsed.content, {
        page: { id: file, targets: pathTargets },
        pageType,
        metadata,
        fieldMap,
        file,
        lineOffset,
        tree,
        embedded: mdCfg.embedded,
      });
      if (preambleFields) {
        Object.assign(pageNode.schemaData, preambleFields);
      }
      if (preambleContent) {
        pageNode.schemaData.content = preambleContent;
        pageNode.content = preambleContent;
      }
      nodes.push(pageNode);
      nodes.push(...embedded);
    } else {
      nodes.push(pageNode);
    }
  }

  coerceNumericFields(nodes, context);
  return {
    nodes,
    parseIssues,
    excludedPages,
    ...(Object.keys(fieldSources).length > 0 ? { fieldSources } : {}),
    diagnostics: { kind: 'directory' },
    ...(isPartial ? { partial: true } : {}),
  };
}
