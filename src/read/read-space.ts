import { BUILTIN_PLUGIN_NAMES, isBuiltinPluginName } from '../plugins/builtin-names';
import { type LoadedPlugin, loadPlugins } from '../plugins/loader';
import { normalizePluginName, type ParseOptions, type ParseResult } from '../plugins/util';
import type { BaseNode, ReadSpaceResult, SpaceContext, SpaceNode } from '../types';
import { resolveGraphEdges } from './resolve-graph-edges';

const MAX_PARSE_CONCURRENCY = 4;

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

async function runParseBatch(
  plugins: LoadedPlugin[],
  context: SpaceContext,
  options?: ParseOptions,
): Promise<Array<{ name: string; result: ParseResult }>> {
  const results: Array<{ name: string; result: ParseResult } | null> = new Array(plugins.length).fill(null);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const i = nextIndex++;
      if (i >= plugins.length) return;
      const { plugin, pluginConfig } = plugins[i]!;
      const result = await plugin.parse!({ ...context, pluginConfig }, options);
      if (result !== null) {
        results[i] = { name: plugin.name, result };
      }
    }
  };

  const concurrency = Math.min(MAX_PARSE_CONCURRENCY, plugins.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results.filter((entry): entry is { name: string; result: ParseResult } => entry !== null);
}

function mergeParseResults(matched: Array<{ name: string; result: ParseResult }>): {
  source: string;
  result: ParseResult;
} {
  if (matched.length === 1) {
    return { source: matched[0]!.name, result: matched[0]!.result };
  }

  const active = matched.filter((m) => hasParsedContent(m.result));
  const sourceNames = (active.length > 0 ? active : matched).map((m) => m.name);
  const excludedPages = matched.flatMap((m) => m.result.excludedPages ?? []);
  const fieldSources = Object.assign({}, ...matched.map((m) => m.result.fieldSources ?? {}));
  const diagnostics = Object.assign({}, ...matched.map((m) => m.result.diagnostics));

  return {
    source: sourceNames.join(', '),
    result: {
      nodes: matched.flatMap((m) => m.result.nodes),
      parseIssues: matched.flatMap((m) => m.result.parseIssues),
      ...(excludedPages.length > 0 ? { excludedPages } : {}),
      ...(Object.keys(fieldSources).length > 0 ? { fieldSources } : {}),
      diagnostics,
      ...(matched.every((m) => m.result.partial) ? { partial: true } : {}),
    },
  };
}

async function dispatchParse(
  context: SpaceContext,
  options?: ParseOptions,
): Promise<{ source: string; result: ParseResult }> {
  const pluginMap: Record<string, Record<string, unknown>> = context.space?.plugins ?? {};
  const loaded = await loadPlugins(pluginMap, context.configDir);
  const configuredNames = new Set(Object.keys(pluginMap).map(normalizePluginName));

  const parsePlugins = loaded.filter((entry) => entry.plugin.parse);
  const configured = parsePlugins.filter((entry) => configuredNames.has(entry.plugin.name));
  const defaultMarkdown = parsePlugins.find((entry) => entry.plugin.name === BUILTIN_PLUGIN_NAMES.markdown);
  const hasCustomConfigured = configured.some((entry) => !isBuiltinPluginName(entry.plugin.name));

  // Configured parse plugins run in parallel and merge. Markdown is included automatically
  // when no third-party parse plugin is configured, and acts as fallback if configured ones return null.
  const primary =
    !hasCustomConfigured && defaultMarkdown && !configuredNames.has(defaultMarkdown.plugin.name)
      ? [defaultMarkdown, ...configured]
      : configured;

  let matched = await runParseBatch(primary, context, options);
  if (matched.length === 0 && defaultMarkdown && !primary.includes(defaultMarkdown)) {
    matched = await runParseBatch([defaultMarkdown], context, options);
  }

  if (matched.length === 0) {
    throw new Error(`No plugin handled space at: ${context.space.path}`);
  }

  return mergeParseResults(matched);
}

export async function readSpace<TNode extends SpaceNode = SpaceNode>(
  context: SpaceContext,
): Promise<ReadSpaceResult<TNode>> {
  const { source, result } = await dispatchParse(context);
  return toReadSpaceResult(source, result, context.schema.metadata) as ReadSpaceResult<TNode>;
}

/**
 * Update a previous `ReadSpaceResult` for a set of changed files (paths relative to the space root, as in
 * `SourceLocation.file`). Drops nodes, parse issues and excluded pages from those files, asks the parse plugin
 * for only those files, merges the result, and resolves graph edges over the whole space.
 *
 * When a plugin ignores `files` (returns `partial !== true`), its result is treated as a full read.
 */
export async function refreshReadResult<TNode extends SpaceNode = SpaceNode>(
  context: SpaceContext,
  previous: ReadSpaceResult<TNode>,
  changedFiles: string[],
): Promise<ReadSpaceResult<TNode>> {
  const normalized = [...new Set(changedFiles.map(normalizeFile))];
  if (normalized.length === 0) return previous;

  const { source, result } = await dispatchParse(context, { files: normalized });
  if (!result.partial) {
    return toReadSpaceResult(source, result, context.schema.metadata) as ReadSpaceResult<TNode>;
  }

  const changedSet = new Set(normalized);
  const keptNodes: BaseNode[] = previous.nodes.filter(
    (n) => !n.source || !changedSet.has(normalizeFile(n.source.file)),
  );
  const keptIds = new Set<string>(keptNodes.map((n) => n.id));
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
  ) as ReadSpaceResult<TNode>;
}
