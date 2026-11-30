import { isBuiltinPluginName } from '../plugins/builtin-names';
import { loadPlugins } from '../plugins/loader';
import type { ParseOptions, ParseResult } from '../plugins/util';
import type { BaseNode, ReadSpaceResult, SpaceContext } from '../types';
import { resolveGraphEdges } from './resolve-graph-edges';

function normalizeFile(file: string): string {
  return file.replace(/\\/g, '/').replace(/^\.\//, '');
}

function toReadSpaceResult(
  source: string,
  result: ParseResult,
  metadata: SpaceContext['schema']['metadata'],
): ReadSpaceResult {
  const { nodes, unresolvedRefs, unresolvedContentLinks } = resolveGraphEdges(
    result.nodes,
    metadata,
    result.excludedPages,
  );
  return {
    nodes,
    source,
    parseIssues: result.parseIssues,
    diagnostics: result.diagnostics,
    unresolvedRefs,
    unresolvedContentLinks,
    ...(result.excludedPages ? { excludedPages: result.excludedPages } : {}),
    ...(result.fieldSources ? { fieldSources: result.fieldSources } : {}),
  };
}

function hasParsedContent(result: ParseResult): boolean {
  return result.nodes.length > 0 || result.parseIssues.length > 0 || (result.excludedPages?.length ?? 0) > 0;
}

async function dispatchParse(
  context: SpaceContext,
  options?: ParseOptions,
): Promise<{ source: string; result: ParseResult }> {
  const pluginMap: Record<string, Record<string, unknown>> = context.space?.plugins ?? {};
  const loaded = await loadPlugins(pluginMap, context.configDir);

  // Non-built-in parse plugins take precedence (first match wins).
  for (const { plugin, pluginConfig } of loaded) {
    if (!plugin.parse || isBuiltinPluginName(plugin.name)) continue;
    const result = await plugin.parse({ ...context, pluginConfig }, options);
    if (result !== null) {
      return { source: plugin.name, result };
    }
  }

  // Built-in filesystem parse plugins (e.g. markdown + json) run together and merge their results.
  const matched: Array<{ name: string; result: ParseResult }> = [];
  for (const { plugin, pluginConfig } of loaded) {
    if (!plugin.parse || !isBuiltinPluginName(plugin.name)) continue;
    const result = await plugin.parse({ ...context, pluginConfig }, options);
    if (result !== null) {
      matched.push({ name: plugin.name, result });
    }
  }

  if (matched.length === 0) {
    throw new Error(`No plugin handled space at: ${context.space.path}`);
  }
  if (matched.length === 1) {
    return { source: matched[0]!.name, result: matched[0]!.result };
  }

  const active = matched.filter((m) => hasParsedContent(m.result));
  const sourceNames = (active.length > 0 ? active : matched).map((m) => m.name);
  const excludedPages = matched.flatMap((m) => m.result.excludedPages ?? []);
  const diagnostics = Object.assign({}, ...matched.map((m) => m.result.diagnostics));

  return {
    source: sourceNames.join(', '),
    result: {
      nodes: matched.flatMap((m) => m.result.nodes),
      parseIssues: matched.flatMap((m) => m.result.parseIssues),
      ...(excludedPages.length > 0 ? { excludedPages } : {}),
      diagnostics,
      ...(matched.every((m) => m.result.partial) ? { partial: true } : {}),
    },
  };
}

export async function readSpace(context: SpaceContext): Promise<ReadSpaceResult> {
  const { source, result } = await dispatchParse(context);
  return toReadSpaceResult(source, result, context.schema.metadata);
}

/**
 * Update a previous `ReadSpaceResult` for a set of changed files (paths relative to the space root, as in
 * `SourceLocation.file`). Drops nodes, parse issues and excluded pages from those files, asks the parse plugin
 * for only those files, merges the result, and resolves graph edges over the whole space.
 *
 * When a plugin ignores `files` (returns `partial !== true`), its result is treated as a full read.
 */
export async function refreshReadResult(
  context: SpaceContext,
  previous: ReadSpaceResult,
  changedFiles: string[],
): Promise<ReadSpaceResult> {
  const normalized = [...new Set(changedFiles.map(normalizeFile))];
  if (normalized.length === 0) return previous;

  const { source, result } = await dispatchParse(context, { files: normalized });
  if (!result.partial) {
    return toReadSpaceResult(source, result, context.schema.metadata);
  }

  const changedSet = new Set(normalized);
  const keptNodes: BaseNode[] = previous.nodes.filter(
    (n) => !n.source || !changedSet.has(normalizeFile(n.source.file)),
  );
  const keptIds = new Set(keptNodes.map((n) => String(n.id)));
  const keptFieldSources: NonNullable<ParseResult['fieldSources']> = {};
  for (const [id, sources] of Object.entries(previous.fieldSources ?? {})) {
    if (keptIds.has(id)) keptFieldSources[id] = sources;
  }
  const mergedFieldSources = { ...keptFieldSources, ...(result.fieldSources ?? {}) };
  const keptParseIssues = previous.parseIssues.filter((i) => !changedSet.has(normalizeFile(i.source.file)));
  const keptExcludedPages = (previous.excludedPages ?? []).filter((p) => !changedSet.has(normalizeFile(p.source.file)));

  return toReadSpaceResult(
    source,
    {
      nodes: [...keptNodes, ...result.nodes],
      parseIssues: [...keptParseIssues, ...result.parseIssues],
      excludedPages: [...keptExcludedPages, ...(result.excludedPages ?? [])],
      ...(Object.keys(mergedFieldSources).length > 0 ? { fieldSources: mergedFieldSources } : {}),
      diagnostics: { ...previous.diagnostics, ...result.diagnostics },
    },
    context.schema.metadata,
  );
}
